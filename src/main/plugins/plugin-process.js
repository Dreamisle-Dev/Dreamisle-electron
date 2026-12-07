// 单插件独立进程控制器：为每个已启用插件独占派生一个 Electron utilityProcess，
// 管理握手、双向 JSON-RPC、超时、AbortSignal 取消、受限 HTTP/存储/密文代理、崩溃隔离与日志缓冲。
import { utilityProcess } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PluginError,
  deserializePluginError,
  serializePluginError,
} from '../../../packages/dreamisle-plugin-sdk/src/index.js';
import { readResponseBufferWithLimit, scopedFetch } from './scoped-fetch.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT_PATH = path.join(__dirname, 'plugin-worker.js');

const INIT_TIMEOUT_MS = 10000;
const SHUTDOWN_TIMEOUT_MS = 2000;
const MAX_HTTP_RESPONSE_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_HTTP_REQUEST_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_HTTP_HEADERS_COUNT = 64;
const MAX_HTTP_HEADER_KEY_LEN = 128;
const MAX_HTTP_HEADER_VAL_LEN = 8192;
const MAX_LOG_ENTRIES = 100;

const ALLOWED_WORKER_ENV_KEYS = Object.freeze([
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
]);

function buildScrubbedWorkerEnv() {
  const env = {};
  for (const key of ALLOWED_WORKER_ENV_KEYS) {
    if (Object.hasOwn(process.env, key) && process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function sanitizeHttpRequestHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    return undefined;
  }
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (count >= MAX_HTTP_HEADERS_COUNT) break;
    if (typeof k !== 'string' || v === undefined || v === null) continue;
    const key = k.trim();
    if (!key || key.length > MAX_HTTP_HEADER_KEY_LEN || /[\r\n]/.test(key)) continue;
    const val = String(v);
    if (val.length > MAX_HTTP_HEADER_VAL_LEN || /[\r\n]/.test(val)) continue;
    out[key] = val;
    count++;
  }
  return count > 0 ? out : undefined;
}

// 反向 host-rpc 权限表：未在 manifest.permissions 中显式声明对应权限一律拒绝
const HOST_RPC_PERMISSION = Object.freeze({
  'secrets.get': 'secrets',
  'secrets.set': 'secrets',
  'secrets.delete': 'secrets',
  'player.getState': 'playerRead',
  'player.getLyricState': 'playerRead',
  'player.getCoverPng': 'playerRead',
  'queue.get': 'playerRead',
  'player.play': 'playerControl',
  'player.pause': 'playerControl',
  'player.toggle': 'playerControl',
  'player.next': 'playerControl',
  'player.prev': 'playerControl',
  'player.seek': 'playerControl',
  'player.setVolume': 'playerControl',
  'player.setPlayMode': 'playerControl',
  'queue.playTracks': 'queueWrite',
  'queue.playTrack': 'queueWrite',
  'queue.insertNext': 'queueWrite',
  'queue.append': 'queueWrite',
  'queue.remove': 'queueWrite',
  'queue.clear': 'queueWrite',
  'library.getSongs': 'libraryRead',
  'library.getStats': 'libraryRead',
  'playlists.list': 'playlistsRead',
  'playlists.create': 'playlistsWrite',
  'playlists.rename': 'playlistsWrite',
  'playlists.delete': 'playlistsWrite',
  'playlists.addSong': 'playlistsWrite',
  'playlists.removeSong': 'playlistsWrite',
  'ui.toast': 'ui',
  'ui.showDetail': 'ui',
  'ui.setContextMenuItems': 'ui',
  'ui.setDrawerSections': 'ui',
  'ui.setCommands': 'ui',
  'ui.setEqPresets': 'ui',
  'files.readText': 'files',
  'files.writeText': 'files',
  'files.readBytes': 'files',
  'files.writeBytes': 'files',
  'files.delete': 'files',
  'files.list': 'files',
});

export class PluginProcess {
  constructor({ manifest, entryPath, storage, getConfig, getLocale, onStatusChange, onHostRpc }) {
    this.manifest = manifest;
    this.entryPath = entryPath;
    this.storage = storage;
    this.getConfig = getConfig;
    this.getLocale = getLocale;
    this.onStatusChange = onStatusChange;
    this.onHostRpc = onHostRpc;

    this.child = null;
    this.status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'crashed'
    this.lastError = null;
    this.authMeta = { supported: false };
    this.logs = [];

    this.reqSeq = 0;
    this.pending = new Map();
    this.activeHostFetches = new Map();
    this.pendingConfig = null;
    this.startPromise = null;
    this.stopPromise = null;
    this.childExitPromise = null;
    this.stopping = false;
  }

  rejectAllPending(reason) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      if (entry.cleanupAbort) entry.cleanupAbort();
      entry.reject(new PluginError('INTERNAL_ERROR', reason || 'Plugin stopped'));
      this.pending.delete(id);
    }
    for (const [id, ac] of this.activeHostFetches) {
      this.activeHostFetches.delete(id);
      try {
        ac.abort();
      } catch {}
    }
  }

  pushLog(level, message, meta) {
    this.logs.push({
      ts: Date.now(),
      level: ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info',
      message: String(message || '').slice(0, 1000),
      meta: meta !== undefined ? String(meta).slice(0, 500) : undefined,
    });
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
    }
  }

  setStatus(nextStatus, errorMsg = null) {
    this.status = nextStatus;
    this.lastError = errorMsg;
    if (this.onStatusChange) this.onStatusChange(this.manifest.id, nextStatus, errorMsg);
  }

  async start() {
    if (this.status === 'running' && this.child) return;
    if (this.startPromise) return this.startPromise;

    this.stopping = false;
    this.setStatus('starting', null);

    this.startPromise = new Promise((resolve, reject) => {
      let settled = false;
      let initTimer = null;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (initTimer) {
          clearTimeout(initTimer);
          initTimer = null;
        }
        this.startPromise = null;
        if (err) reject(err);
        else resolve();
      };

      let child;
      try {
        child = utilityProcess.fork(WORKER_SCRIPT_PATH, [], {
          serviceName: `dreamisle-plugin-${this.manifest.id}`,
          stdio: 'pipe',
          env: buildScrubbedWorkerEnv(),
        });
      } catch (err) {
        this.setStatus('crashed', err.message);
        // fork 同步失败时 Promise 的赋值还没完成；推迟到微任务再 finish，
        // 否则 finish 里清掉的 startPromise 会被外层赋值重新写回一个已拒绝的 Promise。
        queueMicrotask(() => finish(err));
        return;
      }

      this.child = child;
      this.pendingConfig = null;
      this.childExitPromise = new Promise((res) => {
        child.once('exit', () => res());
      });
      // Electron utilityProcess 在触发 'spawn' 前调用 kill() 可能返回 false；
      // 若在派生完成前已被停止或替换，必须在 spawn 瞬间补杀，杜绝孤儿进程残留。
      child.once('spawn', () => {
        if (this.stopping || this.child !== child) {
          try {
            child.kill();
          } catch {}
        }
      });
      initTimer = setTimeout(() => {
        const err = new PluginError('TIMEOUT', 'Plugin activation timed out');
        this.pushLog('error', err.message);
        this.killNow('crashed', err.message);
        finish(err);
      }, INIT_TIMEOUT_MS);

      // 持续消费 stdout，避免插件向 stdout 输出超过 64KB 管道缓冲区时触发子进程死锁
      child.stdout?.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim();
        if (text) this.pushLog('debug', text);
      });

      child.stderr?.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim();
        if (text) this.pushLog('error', text);
      });

      child.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (this.child !== child) return;

        if (msg.type === 'ready') {
          if (this.stopping) {
            this.killNow('stopped', null);
            finish(new PluginError('INTERNAL_ERROR', 'Plugin stopped during activation'));
            return;
          }
          this.authMeta = msg.authMeta || { supported: false };
          this.setStatus('running', null);
          if (this.pendingConfig !== null) {
            const cfgToPush = this.pendingConfig;
            this.pendingConfig = null;
            try {
              child.postMessage({ type: 'config-changed', config: cfgToPush });
            } catch {}
          }
          this.pushLog('info', `Plugin v${this.manifest.version} activated (PID ${child.pid})`);
          finish(null);
          return;
        }

        if (msg.type === 'init-error') {
          const err = deserializePluginError(msg.error);
          this.pushLog('error', `Activation failed: ${err.message}`);
          this.killNow('crashed', err.message);
          finish(err);
          return;
        }

        if (msg.type === 'log') {
          this.pushLog(msg.level, msg.message, msg.meta);
          return;
        }

        if (msg.type === 'host-cancel') {
          const ac = this.activeHostFetches.get(msg.id);
          if (ac) {
            this.activeHostFetches.delete(msg.id);
            try {
              ac.abort();
            } catch {}
          }
          return;
        }

        if (msg.type === 'host-rpc') {
          this.handleHostRpc(child, msg);
          return;
        }

        if (msg.type === 'rpc-res') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (entry.cleanupAbort) entry.cleanupAbort();
          if (msg.error) entry.reject(deserializePluginError(msg.error));
          else entry.resolve(msg.result);
        }
      });

      child.on('exit', (code) => {
        if (this.child === child) this.child = null;
        const wasStopping = this.stopping;
        const exitMsg = wasStopping
          ? null
          : this.lastError || `Plugin process exited unexpectedly (code ${code})`;

        this.rejectAllPending(exitMsg || 'Plugin stopped');

        if (!settled) {
          this.setStatus(wasStopping ? 'stopped' : 'crashed', exitMsg);
          finish(new PluginError('INTERNAL_ERROR', exitMsg || 'Plugin stopped'));
        } else if (!wasStopping && this.status !== 'crashed') {
          this.pushLog('error', exitMsg);
          this.setStatus('crashed', exitMsg);
        } else if (wasStopping) {
          this.setStatus('stopped', null);
        }
      });

      try {
        child.postMessage({
          type: 'init',
          pluginId: this.manifest.id,
          entryPath: this.entryPath,
          manifest: this.manifest,
          locale: this.getLocale(),
          config: this.getConfig(),
        });
      } catch (err) {
        const message = err?.message || 'Failed to initialize plugin process';
        this.killNow('crashed', message);
        queueMicrotask(() => finish(err instanceof Error ? err : new Error(message)));
      }
    });

    return this.startPromise;
  }

  async handleHostRpc(child, msg) {
    const reply = (payload) => {
      if (this.child === child) {
        try {
          child.postMessage({ type: 'host-rpc-res', id: msg.id, ...payload });
        } catch (postErr) {
          try {
            child.postMessage({
              type: 'host-rpc-res',
              id: msg.id,
              error: {
                isPluginError: true,
                code: 'INTERNAL_ERROR',
                message: String(postErr?.message || 'Failed to serialize host RPC response'),
              },
            });
          } catch {}
        }
      }
    };

    try {
      if (this.stopping) {
        throw new PluginError('INTERNAL_ERROR', 'Plugin is stopping');
      }
      const { method, params } = msg;
      const requiredPerm = HOST_RPC_PERMISSION[method];
      if (requiredPerm && this.manifest.permissions?.[requiredPerm] !== true) {
        throw new PluginError(
          'PERMISSION_DENIED',
          `Plugin "${this.manifest.id}" did not declare "${requiredPerm}" permission`
        );
      }

      if (
        (method === 'secrets.get' || method === 'secrets.set' || method === 'secrets.delete') &&
        typeof params?.key === 'string' &&
        params.key.startsWith('__cfg__:')
      ) {
        throw new PluginError('PERMISSION_DENIED', 'Access to host config secrets is denied');
      }

      if (method === 'http.fetch') {
        const result = await this.executeScopedHttpFetch(params, msg.id);
        reply({ result });
      } else if (method === 'storage.get') {
        reply({ result: await this.storage.get(params?.key) });
      } else if (method === 'storage.set') {
        await this.storage.set(params?.key, params?.value);
        reply({ result: true });
      } else if (method === 'storage.delete') {
        await this.storage.delete(params?.key);
        reply({ result: true });
      } else if (method === 'storage.clear') {
        await this.storage.clear();
        reply({ result: true });
      } else if (method === 'secrets.get') {
        reply({ result: await this.storage.getSecret(params?.key) });
      } else if (method === 'secrets.set') {
        await this.storage.setSecret(params?.key, params?.value);
        reply({ result: true });
      } else if (method === 'secrets.delete') {
        await this.storage.deleteSecret(params?.key);
        reply({ result: true });
      } else if (method === 'files.readText') {
        reply({ result: await this.storage.readFileText(params?.relPath) });
      } else if (method === 'files.writeText') {
        await this.storage.writeFileText(params?.relPath, params?.content);
        reply({ result: true });
      } else if (method === 'files.readBytes') {
        const buf = await this.storage.readFileBytes(params?.relPath);
        reply({ result: buf ? buf.toString('base64') : null });
      } else if (method === 'files.writeBytes') {
        const raw =
          typeof params?.base64 === 'string'
            ? Buffer.from(params.base64, 'base64')
            : Buffer.alloc(0);
        await this.storage.writeFileBytes(params?.relPath, raw);
        reply({ result: true });
      } else if (method === 'files.delete') {
        reply({ result: await this.storage.deleteFile(params?.relPath) });
      } else if (method === 'files.list') {
        reply({ result: await this.storage.listFiles(params?.relDir) });
      } else if (requiredPerm && typeof this.onHostRpc === 'function') {
        const result = await this.onHostRpc(this.manifest.id, method, params || {});
        reply({ result });
      } else {
        throw new PluginError('UNSUPPORTED', `Unknown host RPC: ${method}`);
      }
    } catch (err) {
      reply({ error: serializePluginError(err) });
    }
  }

  async executeScopedHttpFetch(params, rpcId = null) {
    const timeoutMs = Math.min(30000, Math.max(1000, Number(params?.timeoutMs) || 12000));
    const startedAt = Date.now();
    let body;
    if (params?.body?.kind === 'text') {
      if (typeof params.body.data !== 'string') {
        throw new PluginError('INVALID_CONFIG', 'Invalid HTTP text body');
      }
      if (Buffer.byteLength(params.body.data, 'utf8') > MAX_HTTP_REQUEST_BYTES) {
        throw new PluginError('INVALID_CONFIG', 'HTTP request body exceeded 10MB limit');
      }
      body = params.body.data;
    } else if (params?.body?.kind === 'bytes') {
      if (typeof params.body.data !== 'string') {
        throw new PluginError('INVALID_CONFIG', 'Invalid HTTP binary body');
      }
      const maxBase64Len = Math.ceil((MAX_HTTP_REQUEST_BYTES * 4) / 3) + 4;
      if (params.body.data.length > maxBase64Len) {
        throw new PluginError('INVALID_CONFIG', 'HTTP request body exceeded 10MB limit');
      }
      body = Buffer.from(params.body.data, 'base64');
      if (body.byteLength > MAX_HTTP_REQUEST_BYTES) {
        throw new PluginError('INVALID_CONFIG', 'HTTP request body exceeded 10MB limit');
      }
    }

    const sanitizedHeaders = sanitizeHttpRequestHeaders(params?.headers);
    const ac = new AbortController();
    if (rpcId !== null && rpcId !== undefined) {
      this.activeHostFetches.set(rpcId, ac);
    }

    try {
      const res = await scopedFetch(params?.url, this.manifest.permissions, {
        method: typeof params?.method === 'string' ? params.method.toUpperCase() : 'GET',
        headers: sanitizedHeaders,
        body,
        timeoutMs,
        signal: ac.signal,
      });

      const remainingTimeoutMs = Math.max(1000, timeoutMs - (Date.now() - startedAt));
      const bodyBuf = await readResponseBufferWithLimit(
        res,
        MAX_HTTP_RESPONSE_BYTES,
        'HTTP response exceeded 10MB limit',
        {
          timeoutMs: remainingTimeoutMs,
          idleTimeoutMs: Math.min(10000, remainingTimeoutMs),
          signal: ac.signal,
        }
      );

      const headers = {};
      res.headers.forEach((value, key) => {
        headers[key] = value;
      });
      const setCookies =
        typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];

      return {
        status: res.status,
        ok: res.ok,
        headers,
        setCookies,
        bodyBase64: bodyBuf.toString('base64'),
      };
    } finally {
      if (rpcId !== null && rpcId !== undefined && this.activeHostFetches.get(rpcId) === ac) {
        this.activeHostFetches.delete(rpcId);
      }
    }
  }

  async invoke(method, params = {}, { timeoutMs = 10000, signal = null } = {}) {
    if (this.status !== 'running' || !this.child) {
      throw new PluginError('INTERNAL_ERROR', `Plugin "${this.manifest.id}" is not running`);
    }
    if (signal?.aborted) {
      throw new PluginError('TIMEOUT', 'Request aborted');
    }

    const id = `r-${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (cleanupAbort) cleanupAbort();
        try {
          this.child?.postMessage({ type: 'cancel', id });
        } catch {}
        reject(new PluginError('TIMEOUT', `RPC ${method} timed out (${timeoutMs}ms)`));
      }, timeoutMs);

      let cleanupAbort = null;
      if (signal) {
        const onAbort = () => {
          this.pending.delete(id);
          clearTimeout(timer);
          try {
            this.child?.postMessage({ type: 'cancel', id });
          } catch {}
          reject(new PluginError('TIMEOUT', `RPC ${method} aborted`));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, { resolve, reject, timer, cleanupAbort });
      try {
        this.child.postMessage({ type: 'rpc', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (cleanupAbort) cleanupAbort();
        reject(new PluginError('INTERNAL_ERROR', err?.message || 'Failed to send RPC'));
      }
    });
  }

  pushConfig(config) {
    if (this.status === 'running' && this.child) {
      this.pendingConfig = null;
      try {
        this.child.postMessage({ type: 'config-changed', config });
      } catch {}
    } else if (this.status === 'starting') {
      this.pendingConfig = config;
    }
  }

  pushLocale(locale) {
    if (this.status === 'running' && this.child) {
      try {
        this.child.postMessage({ type: 'locale-changed', locale });
      } catch {}
    }
  }

  killNow(nextStatus = 'stopped', errorMsg = null) {
    const child = this.child;
    this.child = null;
    this.pendingConfig = null;
    this.rejectAllPending(errorMsg || 'Plugin stopped');
    this.setStatus(nextStatus, errorMsg);
    if (child) {
      try {
        child.kill();
      } catch {}
    }
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.pendingConfig = null;

    this.stopPromise = (async () => {
      const child = this.child;
      const exitPromise = this.childExitPromise;
      if (!child) {
        this.rejectAllPending('Plugin stopped');
        this.setStatus('stopped', null);
        return;
      }

      // 仅在已完成初始化并处于 running 状态时才尝试优雅 shutdown；
      // 若仍在 starting 中途被停止，直接终止子进程避免挂起或遗留孤儿进程。
      if (this.status === 'running') {
        try {
          await this.invoke('shutdown', {}, { timeoutMs: SHUTDOWN_TIMEOUT_MS });
        } catch {}
      }

      if (this.child === child) {
        this.child = null;
      }
      try {
        child.kill();
      } catch {}

      // 等待子进程真正退出（最多 1s），若在 shutdown 期间已退出则会立即 resolve
      if (exitPromise) {
        let timer = null;
        await Promise.race([
          exitPromise,
          new Promise((resolve) => {
            timer = setTimeout(resolve, 1000);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }

      this.rejectAllPending('Plugin stopped');
      this.setStatus('stopped', null);
    })().finally(() => {
      this.stopPromise = null;
    });

    return this.stopPromise;
  }
}
