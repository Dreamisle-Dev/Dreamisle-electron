// 按 pluginId 强隔离的持久化 KV 存储与系统级加密凭据存储（Electron safeStorage）。
// 普通数据落盘 userData/plugin-data/<pluginId>/storage.json；
// 敏感凭据（Cookie / Token）落盘 secrets.enc.json，Windows 走 DPAPI、macOS 走 Keychain。
import { app, safeStorage } from 'electron';
import crypto from 'node:crypto';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  PluginError,
  isValidPluginId,
  type PluginFileEntry,
} from '../../../packages/dreamisle-plugin-sdk/dist/index.js';

const MAX_STORAGE_KEYS = 500;
const MAX_STORAGE_BYTES = 2 * 1024 * 1024;
const MAX_SECRET_KEYS = 64;
const MAX_SECRET_LEN = 32 * 1024;
const MAX_PLUGIN_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PLUGIN_FILES_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_PLUGIN_FILES_COUNT = 200;
const CONFIG_SECRET_PREFIX = '__cfg__:';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WIN_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

interface SecretRecord {
  enc: boolean;
  data: string;
}

export interface PluginStorage {
  get(key: unknown): Promise<unknown>;
  set(key: unknown, value: unknown): Promise<void>;
  delete(key: unknown): Promise<void>;
  clear(): Promise<void>;
  getSecret(key: unknown): Promise<string | null>;
  setSecret(key: unknown, value: unknown): Promise<void>;
  deleteSecret(key: unknown): Promise<void>;
  getConfigSecret(fieldKey: unknown): Promise<string | null>;
  setConfigSecret(fieldKey: unknown, value: unknown): Promise<void>;
  deleteConfigSecret(fieldKey: unknown): Promise<void>;
  readFileText(relPath: unknown): Promise<string | null>;
  writeFileText(relPath: unknown, content: unknown): Promise<void>;
  readFileBytes(relPath: unknown): Promise<Buffer | null>;
  writeFileBytes(relPath: unknown, buffer: Buffer | Uint8Array | string | null | undefined): Promise<void>;
  deleteFile(relPath: unknown): Promise<boolean>;
  listFiles(relDir?: unknown): Promise<PluginFileEntry[]>;
}

function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

function toNullProtoObject<T = unknown>(raw: unknown): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (!FORBIDDEN_KEYS.has(k)) {
        out[k] = v as T;
      }
    }
  }
  return out;
}

function isEscapingRel(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function getPluginDataRoot(): string {
  return path.join(app.getPath('userData'), 'plugin-data');
}

function getPluginDataDir(pluginId: string): string {
  if (!isValidPluginId(pluginId)) throw new Error(`Invalid pluginId: ${pluginId}`);
  return path.join(getPluginDataRoot(), pluginId);
}

async function readJsonSafe<T>(filePath: string, fallback: T): Promise<Record<string, unknown> | T> {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : fallback;
  } catch {
    return fallback;
  }
}

let warnedWeakBackend = false;
let warnedPlaintextFallback = false;

async function isSafeStorageAvailable(): Promise<boolean> {
  if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
    return Boolean(await safeStorage.isAsyncEncryptionAvailable());
  }
  return typeof safeStorage.isEncryptionAvailable === 'function'
    ? Boolean(safeStorage.isEncryptionAvailable())
    : false;
}

function warnIfWeakLinuxBackend(): void {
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

async function encryptSecretValue(plainText: string): Promise<Buffer> {
  warnIfWeakLinuxBackend();
  if (typeof safeStorage.encryptStringAsync === 'function') {
    return await safeStorage.encryptStringAsync(plainText);
  }
  return safeStorage.encryptString(plainText);
}

async function decryptSecretValue(
  buf: Buffer
): Promise<{ result: string | null; shouldReEncrypt: boolean }> {
  if (typeof safeStorage.decryptStringAsync === 'function') {
    const res: Electron.DecryptStringAsyncReturnValue | string =
      await safeStorage.decryptStringAsync(buf);
    if (typeof res === 'string') return { result: res, shouldReEncrypt: false };
    return {
      result: typeof res?.result === 'string' ? res.result : null,
      shouldReEncrypt: Boolean(res?.shouldReEncrypt),
    };
  }
  return { result: safeStorage.decryptString(buf), shouldReEncrypt: false };
}

async function writeJsonAtomic(
  filePath: string,
  obj: unknown,
  { mode }: { mode?: number } = {}
): Promise<void> {
  const dirMode = mode === 0o600 ? 0o700 : undefined;
  await fs.mkdir(path.dirname(filePath), {
    recursive: true,
    ...(dirMode ? { mode: dirMode } : {}),
  });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tempPath, JSON.stringify(obj, null, 2), {
      encoding: 'utf8',
      ...(mode ? { mode } : {}),
    });
    if (mode && process.platform !== 'win32') {
      await fs.chmod(tempPath, mode).catch(() => {});
    }
    await fs.rename(tempPath, filePath);
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

export function createPluginStorage(pluginId: string): PluginStorage {
  const dir = getPluginDataDir(pluginId);
  const storageFile = path.join(dir, 'storage.json');
  const secretsFile = path.join(dir, 'secrets.enc.json');
  const filesRoot = path.join(dir, 'files');

  let kvCache: Record<string, unknown> | null = null;
  let kvLoadPromise: Promise<Record<string, unknown>> | null = null;
  let kvWriteChain: Promise<void> = Promise.resolve();
  let secretsCache: Record<string, SecretRecord> | null = null;
  let secretsLoadPromise: Promise<Record<string, SecretRecord>> | null = null;
  let secretsWriteChain: Promise<void> = Promise.resolve();
  let fileMutationChain: Promise<unknown> = Promise.resolve();

  function runFileMutation<T>(fn: () => Promise<T>): Promise<T> {
    const p = fileMutationChain.then(fn);
    fileMutationChain = p.catch(() => {});
    return p;
  }

  function assertSafeRelPath(rawRel: unknown, { allowEmpty = false } = {}): string {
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
      if (
        !seg ||
        seg === '.' ||
        seg === '..' ||
        /[ .]$/.test(seg) ||
        WIN_RESERVED_NAME_RE.test(seg)
      ) {
        throw new PluginError('PERMISSION_DENIED', 'Unsafe plugin file path');
      }
    }
    return segments.join('/');
  }

  async function resolveJailedPath(
    rawRel: unknown,
    { allowEmpty = false, ensureRoot = false } = {}
  ): Promise<{ realRoot: string; target: string; safeRel: string }> {
    const safeRel = assertSafeRelPath(rawRel, { allowEmpty });
    if (ensureRoot) await fs.mkdir(filesRoot, { recursive: true });
    let realRoot: string;
    try {
      realRoot = await fs.realpath(filesRoot);
    } catch {
      realRoot = path.resolve(filesRoot);
    }
    const target = safeRel ? path.resolve(realRoot, safeRel) : realRoot;
    const relFromRoot = path.relative(realRoot, target);
    if (isEscapingRel(relFromRoot)) {
      throw new PluginError('PERMISSION_DENIED', 'Resolved path escapes plugin files directory');
    }
    // 校验已存在的最近祖先目录，防止符号链接越狱
    let probe = target;
    while (probe !== realRoot) {
      try {
        const realProbe = await fs.realpath(probe);
        const check = path.relative(realRoot, realProbe);
        if (isEscapingRel(check)) {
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

  async function measureFilesUsage(
    rootDir: string
  ): Promise<{ totalBytes: number; totalCount: number }> {
    let totalBytes = 0;
    let totalCount = 0;
    async function walk(cur: string): Promise<void> {
      let entries: Dirent[];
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

  async function ensureKv(): Promise<Record<string, unknown>> {
    if (kvCache) return kvCache;
    if (!kvLoadPromise) {
      kvLoadPromise = readJsonSafe(storageFile, null)
        .then((raw) => {
          if (!kvCache) kvCache = toNullProtoObject<unknown>(raw);
          return kvCache;
        })
        .finally(() => {
          kvLoadPromise = null;
        });
    }
    return kvLoadPromise;
  }

  async function persistKv(): Promise<void> {
    const snapshot = Object.assign(
      Object.create(null) as Record<string, unknown>,
      kvCache || {}
    );
    const serialized = JSON.stringify(snapshot);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_STORAGE_BYTES) {
      throw new Error('Plugin storage size limit exceeded (2MB)');
    }
    const p = kvWriteChain.then(() => writeJsonAtomic(storageFile, snapshot));
    kvWriteChain = p.catch(() => {});
    return p;
  }

  async function ensureSecrets(): Promise<Record<string, SecretRecord>> {
    if (secretsCache) return secretsCache;
    if (!secretsLoadPromise) {
      secretsLoadPromise = readJsonSafe(secretsFile, null)
        .then((raw) => {
          if (!secretsCache) secretsCache = toNullProtoObject<SecretRecord>(raw);
          return secretsCache;
        })
        .finally(() => {
          secretsLoadPromise = null;
        });
    }
    return secretsLoadPromise;
  }

  async function persistSecrets(): Promise<void> {
    const snapshot = Object.assign(
      Object.create(null) as Record<string, SecretRecord>,
      secretsCache || {}
    );
    const p = secretsWriteChain.then(() => writeJsonAtomic(secretsFile, snapshot, { mode: 0o600 }));
    secretsWriteChain = p.catch(() => {});
    return p;
  }

  async function readSecretEntry(
    map: Record<string, SecretRecord>,
    internalKey: string
  ): Promise<string | null> {
    if (!Object.hasOwn(map, internalKey)) return null;
    const entry = map[internalKey];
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
            map[internalKey] = { enc: true, data: rotated.toString('base64') };
            void persistSecrets().catch(() => {});
          } catch {}
        }
        return result;
      }
      if (typeof entry.data === 'string') {
        if (await isSafeStorageAvailable()) {
          try {
            const encrypted = await encryptSecretValue(entry.data);
            map[internalKey] = { enc: true, data: encrypted.toString('base64') };
            void persistSecrets().catch(() => {});
          } catch {}
        }
        return entry.data;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function writeSecretEntry(
    map: Record<string, SecretRecord>,
    internalKey: string,
    value: string
  ): Promise<void> {
    const prevHad = Object.hasOwn(map, internalKey);
    const prevVal = prevHad ? map[internalKey] : undefined;
    if (await isSafeStorageAvailable()) {
      const encrypted = await encryptSecretValue(value);
      map[internalKey] = {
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
      map[internalKey] = { enc: false, data: value };
    }
    try {
      await persistSecrets();
    } catch (err) {
      if (prevHad && prevVal !== undefined) map[internalKey] = prevVal;
      else delete map[internalKey];
      throw err;
    }
  }

  async function removeSecretEntry(
    map: Record<string, SecretRecord>,
    internalKey: string
  ): Promise<void> {
    if (!Object.hasOwn(map, internalKey)) return;
    const prevVal = map[internalKey];
    delete map[internalKey];
    try {
      await persistSecrets();
    } catch (err) {
      map[internalKey] = prevVal;
      throw err;
    }
  }

  return {
    async get(key) {
      if (typeof key !== 'string' || !key || key.length > 256 || isForbiddenKey(key)) {
        return undefined;
      }
      const kv = await ensureKv();
      return Object.hasOwn(kv, key) ? kv[key] : undefined;
    },
    async set(key, value) {
      if (typeof key !== 'string' || !key || key.length > 256 || isForbiddenKey(key)) {
        throw new Error('Invalid storage key');
      }
      const kv = await ensureKv();
      const hadKey = Object.hasOwn(kv, key);
      if (!hadKey && Object.keys(kv).length >= MAX_STORAGE_KEYS) {
        throw new Error('Plugin storage key limit exceeded');
      }
      const candidate = Object.assign(Object.create(null) as Record<string, unknown>, kv);
      candidate[key] = value;
      const serialized = JSON.stringify(candidate);
      if (serialized === undefined) {
        throw new Error('Storage value is not JSON-serializable');
      }
      if (Buffer.byteLength(serialized, 'utf8') > MAX_STORAGE_BYTES) {
        throw new Error('Plugin storage size limit exceeded (2MB)');
      }
      const prevValue = hadKey ? kv[key] : undefined;
      kv[key] = value;
      try {
        await persistKv();
      } catch (err) {
        if (hadKey) kv[key] = prevValue;
        else delete kv[key];
        throw err;
      }
    },
    async delete(key) {
      if (typeof key !== 'string' || !key || isForbiddenKey(key)) return;
      const kv = await ensureKv();
      if (Object.hasOwn(kv, key)) {
        const prevValue = kv[key];
        delete kv[key];
        try {
          await persistKv();
        } catch (err) {
          kv[key] = prevValue;
          throw err;
        }
      }
    },
    async clear() {
      if (kvLoadPromise) await kvLoadPromise;
      const prev = kvCache;
      kvCache = Object.create(null) as Record<string, unknown>;
      try {
        await persistKv();
      } catch (err) {
        kvCache = prev;
        throw err;
      }
    },

    async getSecret(key) {
      if (typeof key !== 'string' || !key || key.length > 128 || isForbiddenKey(key)) return null;
      if (key.startsWith(CONFIG_SECRET_PREFIX)) {
        throw new PluginError('PERMISSION_DENIED', 'Access to host config secrets is denied');
      }
      const map = await ensureSecrets();
      return readSecretEntry(map, key);
    },
    async setSecret(key, value) {
      if (typeof key !== 'string' || !key || key.length > 128 || isForbiddenKey(key)) {
        throw new Error('Invalid secret key');
      }
      if (key.startsWith(CONFIG_SECRET_PREFIX)) {
        throw new PluginError('PERMISSION_DENIED', 'Access to host config secrets is denied');
      }
      if (typeof value !== 'string' || value.length > MAX_SECRET_LEN) {
        throw new Error('Invalid secret value');
      }
      const map = await ensureSecrets();
      const pluginSecretCount = Object.keys(map).filter(
        (k) => !k.startsWith(CONFIG_SECRET_PREFIX)
      ).length;
      if (!Object.hasOwn(map, key) && pluginSecretCount >= MAX_SECRET_KEYS) {
        throw new Error('Plugin secret key limit exceeded');
      }
      await writeSecretEntry(map, key, value);
    },
    async deleteSecret(key) {
      if (typeof key !== 'string' || !key || isForbiddenKey(key)) return;
      if (key.startsWith(CONFIG_SECRET_PREFIX)) {
        throw new PluginError('PERMISSION_DENIED', 'Access to host config secrets is denied');
      }
      const map = await ensureSecrets();
      await removeSecretEntry(map, key);
    },

    async getConfigSecret(fieldKey) {
      if (
        typeof fieldKey !== 'string' ||
        !fieldKey ||
        fieldKey.length > 120 ||
        isForbiddenKey(fieldKey)
      ) {
        return null;
      }
      const map = await ensureSecrets();
      return readSecretEntry(map, `${CONFIG_SECRET_PREFIX}${fieldKey}`);
    },
    async setConfigSecret(fieldKey, value) {
      if (
        typeof fieldKey !== 'string' ||
        !fieldKey ||
        fieldKey.length > 120 ||
        isForbiddenKey(fieldKey)
      ) {
        throw new Error('Invalid config secret key');
      }
      if (typeof value !== 'string' || value.length > MAX_SECRET_LEN) {
        throw new Error('Invalid config secret value');
      }
      const map = await ensureSecrets();
      await writeSecretEntry(map, `${CONFIG_SECRET_PREFIX}${fieldKey}`, value);
    },
    async deleteConfigSecret(fieldKey) {
      if (typeof fieldKey !== 'string' || !fieldKey || isForbiddenKey(fieldKey)) return;
      const map = await ensureSecrets();
      await removeSecretEntry(map, `${CONFIG_SECRET_PREFIX}${fieldKey}`);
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
      } catch (err: unknown) {
        if (err instanceof PluginError) throw err;
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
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
      } catch (err: unknown) {
        if (err instanceof PluginError) throw err;
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
        throw err;
      }
    },
    async writeFileBytes(relPath, buffer) {
      const buf = Buffer.isBuffer(buffer)
        ? buffer
        : buffer instanceof Uint8Array
          ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
          : Buffer.from(buffer || '');
      if (buf.byteLength > MAX_PLUGIN_FILE_BYTES) {
        throw new PluginError('INTERNAL_ERROR', 'Plugin file exceeds 10MB limit');
      }
      return runFileMutation(async () => {
        const { realRoot, target } = await resolveJailedPath(relPath, { ensureRoot: true });
        let existingSize = 0;
        let exists = false;
        try {
          const st = await fs.stat(target);
          if (st.isFile()) {
            exists = true;
            existingSize = st.size;
          } else if (st.isDirectory()) {
            throw new PluginError('INVALID_CONFIG', 'Target path is a directory');
          }
        } catch (err) {
          if (err instanceof PluginError) throw err;
        }
        const usage = await measureFilesUsage(realRoot);
        if (!exists && usage.totalCount >= MAX_PLUGIN_FILES_COUNT) {
          throw new PluginError('INTERNAL_ERROR', 'Plugin file count limit exceeded (200)');
        }
        if (usage.totalBytes - existingSize + buf.byteLength > MAX_PLUGIN_FILES_TOTAL_BYTES) {
          throw new PluginError('INTERNAL_ERROR', 'Plugin files quota exceeded (50MB)');
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        const tmp = path.join(
          dir,
          `.file-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`
        );
        try {
          await fs.writeFile(tmp, buf);
          await fs.rename(tmp, target);
        } catch (err) {
          await fs.unlink(tmp).catch(() => {});
          throw err;
        }
      });
    },
    async deleteFile(relPath) {
      return runFileMutation(async () => {
        const { target } = await resolveJailedPath(relPath);
        try {
          await fs.unlink(target);
          return true;
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
          throw err;
        }
      });
    },
    async listFiles(relDir = '') {
      const { realRoot, target } = await resolveJailedPath(relDir || '', { allowEmpty: true });
      let entries: Dirent[];
      try {
        entries = await fs.readdir(target, { withFileTypes: true });
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return [];
        throw err;
      }
      const out: PluginFileEntry[] = [];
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

export async function deletePluginData(pluginId: string): Promise<void> {
  if (!isValidPluginId(pluginId)) return;
  const dir = getPluginDataDir(pluginId);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}
