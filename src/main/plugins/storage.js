// 按 pluginId 强隔离的持久化 KV 存储与系统级加密凭据存储（Electron safeStorage）。
// 普通数据落盘 userData/plugin-data/<pluginId>/storage.json；
// 敏感凭据（Cookie / Token）落盘 secrets.enc.json，Windows 走 DPAPI、macOS 走 Keychain。
import { app, safeStorage } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PluginError, isValidPluginId } from '../../../packages/dreamisle-plugin-sdk/src/index.js';

const MAX_STORAGE_KEYS = 500;
const MAX_STORAGE_BYTES = 2 * 1024 * 1024;
const MAX_SECRET_KEYS = 64;
const MAX_SECRET_LEN = 32 * 1024;
const MAX_PLUGIN_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PLUGIN_FILES_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_PLUGIN_FILES_COUNT = 200;

function getPluginDataRoot() {
  return path.join(app.getPath('userData'), 'plugin-data');
}

function getPluginDataDir(pluginId) {
  if (!isValidPluginId(pluginId)) throw new Error(`Invalid pluginId: ${pluginId}`);
  return path.join(getPluginDataRoot(), pluginId);
}

async function readJsonSafe(filePath, fallback) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

let warnedWeakBackend = false;
let warnedPlaintextFallback = false;

async function isSafeStorageAvailable() {
  if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
    return Boolean(await safeStorage.isAsyncEncryptionAvailable());
  }
  return typeof safeStorage.isEncryptionAvailable === 'function'
    ? Boolean(safeStorage.isEncryptionAvailable())
    : false;
}

function warnIfWeakLinuxBackend() {
  if (warnedWeakBackend || process.platform !== 'linux') return;
  if (typeof safeStorage.getSelectedStorageBackend !== 'function') return;
  try {
    const backend = safeStorage.getSelectedStorageBackend();
    if (backend === 'basic_text') {
      warnedWeakBackend = true;
      console.warn(
        '[Dreamisle][plugins] Linux safeStorage fell back to weak "basic_text" backend. ' +
          'Install and unlock gnome-keyring or kwallet for OS-level credential encryption.'
      );
    }
  } catch {}
}

async function encryptSecretValue(plainText) {
  warnIfWeakLinuxBackend();
  if (typeof safeStorage.encryptStringAsync === 'function') {
    return await safeStorage.encryptStringAsync(plainText);
  }
  return safeStorage.encryptString(plainText);
}

async function decryptSecretValue(buf) {
  if (typeof safeStorage.decryptStringAsync === 'function') {
    const res = await safeStorage.decryptStringAsync(buf);
    if (typeof res === 'string') return { result: res, shouldReEncrypt: false };
    return {
      result: typeof res?.result === 'string' ? res.result : null,
      shouldReEncrypt: Boolean(res?.shouldReEncrypt),
    };
  }
  return { result: safeStorage.decryptString(buf), shouldReEncrypt: false };
}

async function writeJsonAtomic(filePath, obj, { mode } = {}) {
  const dirMode = mode === 0o600 ? 0o700 : undefined;
  await fs.mkdir(path.dirname(filePath), {
    recursive: true,
    ...(dirMode ? { mode: dirMode } : {}),
  });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(obj, null, 2), {
    encoding: 'utf8',
    ...(mode ? { mode } : {}),
  });
  if (mode && process.platform !== 'win32') {
    await fs.chmod(tempPath, mode).catch(() => {});
  }
  await fs.rename(tempPath, filePath);
}

export function createPluginStorage(pluginId) {
  const dir = getPluginDataDir(pluginId);
  const storageFile = path.join(dir, 'storage.json');
  const secretsFile = path.join(dir, 'secrets.enc.json');
  const filesRoot = path.join(dir, 'files');

  let kvCache = null;
  let kvWriteChain = Promise.resolve();
  let secretsCache = null;
  let secretsWriteChain = Promise.resolve();

  function assertSafeRelPath(rawRel, { allowEmpty = false } = {}) {
    if (typeof rawRel !== 'string') {
      throw new PluginError('PERMISSION_DENIED', 'Invalid file path');
    }
    const normalized = rawRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalized) {
      if (allowEmpty) return '';
      throw new PluginError('PERMISSION_DENIED', 'File path cannot be empty');
    }
    if (normalized.includes('\0') || /^[a-zA-Z]:/.test(normalized) || normalized.length > 512) {
      throw new PluginError('PERMISSION_DENIED', 'Unsafe plugin file path');
    }
    const segments = normalized.split('/');
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') {
        throw new PluginError('PERMISSION_DENIED', 'Path traversal is not allowed');
      }
    }
    return segments.join('/');
  }

  async function resolveJailedPath(rawRel, { allowEmpty = false, ensureRoot = false } = {}) {
    const safeRel = assertSafeRelPath(rawRel, { allowEmpty });
    if (ensureRoot) await fs.mkdir(filesRoot, { recursive: true });
    let realRoot;
    try {
      realRoot = await fs.realpath(filesRoot);
    } catch {
      realRoot = path.resolve(filesRoot);
    }
    const target = safeRel ? path.resolve(realRoot, safeRel) : realRoot;
    const relFromRoot = path.relative(realRoot, target);
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      throw new PluginError('PERMISSION_DENIED', 'Resolved path escapes plugin files directory');
    }
    // 校验已存在的最近祖先目录，防止符号链接越狱
    let probe = target;
    while (probe !== realRoot) {
      try {
        const realProbe = await fs.realpath(probe);
        const check = path.relative(realRoot, realProbe);
        if (check.startsWith('..') || path.isAbsolute(check)) {
          throw new PluginError('PERMISSION_DENIED', 'Symlink escapes plugin files directory');
        }
        break;
      } catch (err) {
        if (err instanceof PluginError) throw err;
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
    return { realRoot, target, safeRel };
  }

  async function measureFilesUsage(rootDir) {
    let totalBytes = 0;
    let totalCount = 0;
    async function walk(cur) {
      let entries;
      try {
        entries = await fs.readdir(cur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(cur, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          totalCount++;
          try {
            const st = await fs.stat(full);
            totalBytes += st.size;
          } catch {}
        }
      }
    }
    await walk(rootDir);
    return { totalBytes, totalCount };
  }

  async function ensureKv() {
    if (!kvCache) kvCache = await readJsonSafe(storageFile, {});
    return kvCache;
  }

  async function persistKv() {
    const snapshot = { ...(kvCache || {}) };
    const serialized = JSON.stringify(snapshot);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_STORAGE_BYTES) {
      throw new Error('Plugin storage size limit exceeded (2MB)');
    }
    kvWriteChain = kvWriteChain.then(() => writeJsonAtomic(storageFile, snapshot)).catch(() => {});
    return kvWriteChain;
  }

  async function ensureSecrets() {
    if (!secretsCache) secretsCache = await readJsonSafe(secretsFile, {});
    return secretsCache;
  }

  async function persistSecrets() {
    const snapshot = { ...(secretsCache || {}) };
    secretsWriteChain = secretsWriteChain
      .then(() => writeJsonAtomic(secretsFile, snapshot, { mode: 0o600 }))
      .catch(() => {});
    return secretsWriteChain;
  }

  return {
    async get(key) {
      if (typeof key !== 'string' || !key || key.length > 256) return undefined;
      const kv = await ensureKv();
      return Object.hasOwn(kv, key) ? kv[key] : undefined;
    },
    async set(key, value) {
      if (typeof key !== 'string' || !key || key.length > 256) {
        throw new Error('Invalid storage key');
      }
      const kv = await ensureKv();
      if (!Object.hasOwn(kv, key) && Object.keys(kv).length >= MAX_STORAGE_KEYS) {
        throw new Error('Plugin storage key limit exceeded');
      }
      kv[key] = value;
      await persistKv();
    },
    async delete(key) {
      if (typeof key !== 'string' || !key) return;
      const kv = await ensureKv();
      if (Object.hasOwn(kv, key)) {
        delete kv[key];
        await persistKv();
      }
    },
    async clear() {
      kvCache = {};
      await persistKv();
    },

    async getSecret(key) {
      if (typeof key !== 'string' || !key || key.length > 128) return null;
      const map = await ensureSecrets();
      if (!Object.hasOwn(map, key)) return null;
      const entry = map[key];
      if (!entry || typeof entry !== 'object') return null;
      try {
        if (entry.enc === true) {
          if (!(await isSafeStorageAvailable())) return null;
          const { result, shouldReEncrypt } = await decryptSecretValue(
            Buffer.from(entry.data, 'base64')
          );
          if (typeof result === 'string' && shouldReEncrypt) {
            try {
              const rotated = await encryptSecretValue(result);
              map[key] = { enc: true, data: rotated.toString('base64') };
              void persistSecrets();
            } catch {}
          }
          return result;
        }
        return typeof entry.data === 'string' ? entry.data : null;
      } catch {
        return null;
      }
    },
    async setSecret(key, value) {
      if (typeof key !== 'string' || !key || key.length > 128) {
        throw new Error('Invalid secret key');
      }
      if (typeof value !== 'string' || value.length > MAX_SECRET_LEN) {
        throw new Error('Invalid secret value');
      }
      const map = await ensureSecrets();
      if (!Object.hasOwn(map, key) && Object.keys(map).length >= MAX_SECRET_KEYS) {
        throw new Error('Plugin secret key limit exceeded');
      }
      if (await isSafeStorageAvailable()) {
        const encrypted = await encryptSecretValue(value);
        map[key] = {
          enc: true,
          data: encrypted.toString('base64'),
        };
      } else {
        if (!warnedPlaintextFallback) {
          warnedPlaintextFallback = true;
          console.warn(
            '[Dreamisle][plugins] OS safeStorage encryption is unavailable; ' +
              'plugin secrets are stored with mode 0600 without OS encryption. ' +
              'On Linux, please install and unlock gnome-keyring or kwallet.'
          );
        }
        map[key] = { enc: false, data: value };
      }
      await persistSecrets();
    },
    async deleteSecret(key) {
      if (typeof key !== 'string' || !key) return;
      const map = await ensureSecrets();
      if (Object.hasOwn(map, key)) {
        delete map[key];
        await persistSecrets();
      }
    },

    async readFileText(relPath) {
      const { target } = await resolveJailedPath(relPath);
      try {
        const st = await fs.stat(target);
        if (!st.isFile()) return null;
        if (st.size > MAX_PLUGIN_FILE_BYTES) {
          throw new PluginError('INTERNAL_ERROR', 'File exceeds 10MB limit');
        }
        return await fs.readFile(target, 'utf8');
      } catch (err) {
        if (err instanceof PluginError) throw err;
        if (err?.code === 'ENOENT') return null;
        throw err;
      }
    },
    async writeFileText(relPath, content) {
      if (typeof content !== 'string') {
        throw new PluginError('INVALID_CONFIG', 'File text content must be a string');
      }
      const buf = Buffer.from(content, 'utf8');
      await this.writeFileBytes(relPath, buf);
    },
    async readFileBytes(relPath) {
      const { target } = await resolveJailedPath(relPath);
      try {
        const st = await fs.stat(target);
        if (!st.isFile()) return null;
        if (st.size > MAX_PLUGIN_FILE_BYTES) {
          throw new PluginError('INTERNAL_ERROR', 'File exceeds 10MB limit');
        }
        return await fs.readFile(target);
      } catch (err) {
        if (err instanceof PluginError) throw err;
        if (err?.code === 'ENOENT') return null;
        throw err;
      }
    },
    async writeFileBytes(relPath, buffer) {
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
      if (buf.byteLength > MAX_PLUGIN_FILE_BYTES) {
        throw new PluginError('INTERNAL_ERROR', 'Plugin file exceeds 10MB limit');
      }
      const { realRoot, target } = await resolveJailedPath(relPath, { ensureRoot: true });
      let existingSize = 0;
      let exists = false;
      try {
        const st = await fs.stat(target);
        if (st.isFile()) {
          exists = true;
          existingSize = st.size;
        }
      } catch {}
      const usage = await measureFilesUsage(realRoot);
      if (!exists && usage.totalCount >= MAX_PLUGIN_FILES_COUNT) {
        throw new PluginError('INTERNAL_ERROR', 'Plugin file count limit exceeded (200)');
      }
      if (usage.totalBytes - existingSize + buf.byteLength > MAX_PLUGIN_FILES_TOTAL_BYTES) {
        throw new PluginError('INTERNAL_ERROR', 'Plugin files quota exceeded (50MB)');
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, buf);
      await fs.rename(tmp, target);
    },
    async deleteFile(relPath) {
      const { target } = await resolveJailedPath(relPath);
      try {
        await fs.unlink(target);
        return true;
      } catch (err) {
        if (err?.code === 'ENOENT') return false;
        throw err;
      }
    },
    async listFiles(relDir = '') {
      const { realRoot, target } = await resolveJailedPath(relDir || '', { allowEmpty: true });
      let entries;
      try {
        entries = await fs.readdir(target, { withFileTypes: true });
      } catch (err) {
        if (err?.code === 'ENOENT') return [];
        throw err;
      }
      const out = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(target, entry.name);
        try {
          const st = await fs.stat(full);
          out.push({
            name: entry.name,
            path: path.relative(realRoot, full).replace(/\\/g, '/'),
            isDir: entry.isDirectory(),
            size: entry.isFile() ? st.size : 0,
            mtimeMs: Math.round(st.mtimeMs),
          });
        } catch {}
      }
      return out;
    },
  };
}

export async function deletePluginData(pluginId) {
  if (!isValidPluginId(pluginId)) return;
  const dir = getPluginDataDir(pluginId);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}
