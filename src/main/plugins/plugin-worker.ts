// 独立插件宿主子进程（运行在 Electron utilityProcess 中，每个已启用插件独占一个进程）。
// 负责加载插件 ESM 入口、注入受控 PluginContext（网络/存储/密文均经主进程代理校验）、
// 通过 process.parentPort 做 JSON-RPC 2.0 调度与 AbortSignal 取消传播。
import type { ParentPort } from 'electron';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  API_VERSION,
  PluginError,
  serializePluginError,
  validateAlbum,
  validateAuthAccount,
  validateBrowseSection,
  validateConfigSchema,
  validateCoverSource,
  validateLyricsPayload,
  validatePlaylist,
  validateStreamSource,
  validateTrack,
  type AudioQuality,
  type DreamislePlugin,
  type HttpResponse,
  type PageResult,
  type PluginContext,
  type PluginErrorCode,
  type QrLoginPollResult,
  type SerializedPluginError,
} from '../../../packages/dreamisle-plugin-sdk/dist/index.js';

interface HostHttpResponsePayload {
  status: number;
  ok: boolean;
  headers?: Record<string, string>;
  setCookies?: string[];
  bodyBase64?: string;
}

interface PendingHostRpc {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

interface InvokeHostOptions {
  signal?: AbortSignal | null;
  timeoutMs?: number;
}

interface RuntimePluginContext extends PluginContext {
  player: PluginContext['player'] & {
    getLyricState(): Promise<unknown>;
    getCoverPng(): Promise<unknown>;
  };
}

interface RuntimePlugin extends Omit<DreamislePlugin, 'activate' | 'lifecycle'> {
  activate?(ctx: RuntimePluginContext): void | Promise<void>;
  lifecycle?: DreamislePlugin['lifecycle'] & {
    onLyricLine?(event: unknown): void | Promise<void>;
    onCoverChange?(event: unknown): void | Promise<void>;
  };
}

type IncomingWorkerMessage =
  | {
      type: 'host-rpc-res';
      id: string;
      result?: unknown;
      error?: Partial<SerializedPluginError>;
    }
  | {
      type: 'init';
      pluginId: string;
      entryPath: string;
      locale?: string;
      config?: Record<string, unknown>;
    }
  | {
      type: 'config-changed';
      config?: Record<string, unknown>;
    }
  | {
      type: 'locale-changed';
      locale?: string;
    }
  | {
      type: 'cancel';
      id: string;
    }
  | {
      type: 'rpc';
      id: string;
      method: string;
      params?: Record<string, unknown>;
    };

type ConfigListener = (next: Record<string, unknown>) => void;

const QR_POLL_STATUSES: readonly QrLoginPollResult['status'][] = [
  'pending',
  'scanned',
  'confirmed',
  'expired',
];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SDK_SRC_DIR = path.resolve(__dirname, '../../../packages/dreamisle-plugin-sdk/dist');

// 注册 ESM 解析钩子：让安装在 userData/plugins/<id>/ 且未自带 node_modules 的第三方插件
// 可以直接 `import { definePlugin, PluginError } from 'dreamisle-plugin-sdk'`。
const sdkBaseUrl = pathToFileURL(SDK_SRC_DIR + path.sep).href;
const loaderHookCode = `
const SDK_MAP = {
  'dreamisle-plugin-sdk': ${JSON.stringify(new URL('index.js', sdkBaseUrl).href)},
  'dreamisle-plugin-sdk/uri': ${JSON.stringify(new URL('uri.js', sdkBaseUrl).href)},
  'dreamisle-plugin-sdk/validate': ${JSON.stringify(new URL('validate.js', sdkBaseUrl).href)},
  'dreamisle-plugin-sdk/errors': ${JSON.stringify(new URL('errors.js', sdkBaseUrl).href)},
};
export async function resolve(specifier, context, nextResolve) {
  if (Object.hasOwn(SDK_MAP, specifier)) {
    return { url: SDK_MAP[specifier], shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
if (typeof module.register === 'function') {
  module.register(`data:text/javascript;base64,${Buffer.from(loaderHookCode).toString('base64')}`);
}

function isSafeStaticSvgQrDataUrl(dataUrl: unknown): boolean {
  if (typeof dataUrl !== 'string' || dataUrl.length > 64 * 1024) return false;
  const m = /^data:image\/svg\+xml;base64,([a-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!m) return false;
  let svg = '';
  try {
    svg = Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8').trim();
  } catch {
    return false;
  }
  if (!svg || !/^<svg[\s>]/i.test(svg) || !/<\/svg>\s*$/i.test(svg)) return false;
  // 严格禁止任何脚本、事件属性、外链、动画、foreignObject、实体展开
  if (
    /<\s*(?:script|foreignobject|iframe|object|embed|animate|set|use|image|style)\b|<!(?:doctype|entity)|\bon[a-z]+\s*=|javascript:|(?:xlink:)?href\s*=|url\s*\(/i.test(
      svg
    )
  ) {
    return false;
  }
  return true;
}

function isSafeQrDataUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 * 1024) return false;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(trimmed)) {
    return true;
  }
  return isSafeStaticSvgQrDataUrl(trimmed);
}

function getErrorMessage(err: unknown, fallback: string): string {
  const msg = (err as { message?: unknown } | null | undefined)?.message;
  return typeof msg === 'string' && msg ? msg : fallback;
}

const rawPort: ParentPort | undefined = (process as NodeJS.Process & { parentPort?: ParentPort })
  .parentPort;
if (!rawPort) {
  process.exit(1);
}
const port: ParentPort = rawPort;

let plugin: RuntimePlugin | null = null;
let pluginId = '';
let currentLocale = 'zh-CN';
let currentConfig: Record<string, unknown> = {};
const configListeners = new Set<ConfigListener>();

// 反向 RPC（worker -> main）：用于 http.fetch / storage / secrets
let hostReqSeq = 0;
const hostPending = new Map<string, PendingHostRpc>();
// 正向 RPC（main -> worker）在途取消表
const activeControllers = new Map<string, AbortController>();

function post(msg: unknown): void {
  port.postMessage(msg);
}

function postSafeError(type: string, err: unknown, extra: Record<string, unknown> = {}): void {
  try {
    post({ type, ...extra, error: serializePluginError(err) });
  } catch {
    try {
      post({
        type,
        ...extra,
        error: {
          isPluginError: true,
          code: 'INTERNAL_ERROR',
          message: String(
            (err as { message?: unknown } | null | undefined)?.message || 'Unknown plugin error'
          ),
        },
      });
    } catch {}
  }
}

function invokeHost<T = unknown>(
  method: string,
  params: unknown,
  { signal = null, timeoutMs = 60000 }: InvokeHostOptions = {}
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new PluginError('TIMEOUT', 'Request aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const id = `h-${++hostReqSeq}`;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cleanupAbort: (() => void) | null = null;

    const settle = (err: unknown, result?: unknown): void => {
      if (settled) return;
      settled = true;
      hostPending.delete(id);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (cleanupAbort) {
        cleanupAbort();
        cleanupAbort = null;
      }
      if (err) reject(err);
      else resolve(result as T);
    };

    if (signal) {
      const onAbort = (): void => {
        try {
          post({ type: 'host-cancel', id });
        } catch {}
        settle(new PluginError('TIMEOUT', 'Request aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          post({ type: 'host-cancel', id });
        } catch {}
        settle(new PluginError('TIMEOUT', `Host RPC ${method} timed out`));
      }, timeoutMs);
    }

    hostPending.set(id, {
      resolve: (val) => settle(null, val),
      reject: (err) => settle(err),
    });

    try {
      post({ type: 'host-rpc', id, method, params });
    } catch (err: unknown) {
      settle(new PluginError('INTERNAL_ERROR', getErrorMessage(err, 'Failed to send host RPC')));
    }
  });
}

function sendLog(level: string, msg: unknown, meta?: unknown): void {
  let serializedMeta: string | undefined;
  if (meta !== undefined) {
    if (typeof meta === 'object' && meta !== null) {
      try {
        serializedMeta = JSON.stringify(meta);
      } catch {
        serializedMeta = String(meta);
      }
    } else {
      serializedMeta = String(meta);
    }
  }
  try {
    post({
      type: 'log',
      level,
      message: typeof msg === 'string' ? msg : String(msg),
      meta: serializedMeta,
    });
  } catch {}
}

function buildContext(): RuntimePluginContext {
  return {
    get pluginId() {
      return pluginId;
    },
    get apiVersion() {
      return API_VERSION;
    },
    get locale() {
      return currentLocale;
    },
    http: {
      async fetch(url, init = {}): Promise<HttpResponse> {
        const signal = init?.signal || null;
        if (signal?.aborted) {
          throw new PluginError('TIMEOUT', 'Request aborted');
        }
        let bodyPayload: { kind: 'text' | 'bytes'; data: string } | undefined;
        if (typeof init?.body === 'string') {
          bodyPayload = { kind: 'text', data: init.body };
        } else if (ArrayBuffer.isView(init?.body)) {
          bodyPayload = {
            kind: 'bytes',
            data: Buffer.from(
              init.body.buffer,
              init.body.byteOffset,
              init.body.byteLength
            ).toString('base64'),
          };
        } else if (init?.body instanceof ArrayBuffer) {
          bodyPayload = {
            kind: 'bytes',
            data: Buffer.from(init.body).toString('base64'),
          };
        }
        const reqTimeoutMs = Math.min(
          30000,
          Math.max(
            1000,
            typeof init?.timeoutMs === 'number' && Number.isFinite(init.timeoutMs)
              ? init.timeoutMs
              : 12000
          )
        );
        const res = await invokeHost<HostHttpResponsePayload>(
          'http.fetch',
          {
            url: String(url),
            method: typeof init?.method === 'string' ? init.method : 'GET',
            headers: init?.headers && typeof init.headers === 'object' ? init.headers : undefined,
            body: bodyPayload,
            timeoutMs: reqTimeoutMs,
          },
          { signal, timeoutMs: reqTimeoutMs + 15000 }
        );
        const rawBytes = Buffer.from(res.bodyBase64 || '', 'base64');
        return {
          status: res.status,
          ok: res.ok,
          headers: res.headers || {},
          setCookies: Array.isArray(res.setCookies) ? res.setCookies : [],
          async text() {
            return rawBytes.toString('utf8');
          },
          async json<T = unknown>() {
            return JSON.parse(rawBytes.toString('utf8')) as T;
          },
          async arrayBuffer() {
            return rawBytes.buffer.slice(
              rawBytes.byteOffset,
              rawBytes.byteOffset + rawBytes.byteLength
            );
          },
        };
      },
    },
    storage: {
      get: <T = unknown>(key: string) => invokeHost<T | undefined>('storage.get', { key }),
      set: (key, value) => invokeHost<void>('storage.set', { key, value }),
      delete: (key) => invokeHost<void>('storage.delete', { key }),
      clear: () => invokeHost<void>('storage.clear', {}),
    },
    secrets: {
      get: (key) => invokeHost<string | null>('secrets.get', { key }),
      set: (key, value) => invokeHost<void>('secrets.set', { key, value }),
      delete: (key) => invokeHost<void>('secrets.delete', { key }),
    },
    config: {
      async getAll() {
        return { ...currentConfig };
      },
      async get<T = unknown>(key: string) {
        return Object.hasOwn(currentConfig, key) ? (currentConfig[key] as T) : undefined;
      },
      onChange(listener) {
        if (typeof listener !== 'function') return () => {};
        configListeners.add(listener);
        return () => configListeners.delete(listener);
      },
    },
    logger: {
      debug: (msg, meta) => sendLog('debug', msg, meta),
      info: (msg, meta) => sendLog('info', msg, meta),
      warn: (msg, meta) => sendLog('warn', msg, meta),
      error: (msg, meta) => sendLog('error', msg, meta),
    },
    player: {
      getState: () => invokeHost('player.getState', {}),
      getLyricState: () => invokeHost('player.getLyricState', {}),
      getCoverPng: () => invokeHost('player.getCoverPng', {}),
      play: () => invokeHost<void>('player.play', {}),
      pause: () => invokeHost<void>('player.pause', {}),
      toggle: () => invokeHost<void>('player.toggle', {}),
      next: () => invokeHost<void>('player.next', {}),
      prev: () => invokeHost<void>('player.prev', {}),
      seek: (seconds) => invokeHost<void>('player.seek', { seconds }),
      setVolume: (volume) => invokeHost<void>('player.setVolume', { volume }),
      setPlayMode: (mode) => invokeHost<void>('player.setPlayMode', { mode }),
    },
    queue: {
      get: () => invokeHost('queue.get', {}),
      playTracks: (tracks, opts = {}) =>
        invokeHost<void>('queue.playTracks', {
          tracks: Array.isArray(tracks) ? tracks : [],
          startIndex: opts?.startIndex,
          queueId: opts?.queueId,
          queueTitle: opts?.queueTitle,
        }),
      playTrack: (track) => invokeHost<void>('queue.playTrack', { track }),
      insertNext: (track) => invokeHost<string>('queue.insertNext', { track }),
      append: (tracks) =>
        invokeHost<number>('queue.append', { tracks: Array.isArray(tracks) ? tracks : [] }),
      remove: (indexOrUri) => invokeHost<boolean>('queue.remove', { target: indexOrUri }),
      clear: () => invokeHost<void>('queue.clear', {}),
    },
    library: {
      getSongs: () => invokeHost('library.getSongs', {}),
      getStats: () => invokeHost('library.getStats', {}),
    },
    playlists: {
      list: () => invokeHost('playlists.list', {}),
      create: (name) => invokeHost('playlists.create', { name }),
      rename: (id, name) => invokeHost('playlists.rename', { id, name }),
      delete: (id) => invokeHost<boolean>('playlists.delete', { id }),
      addSong: (playlistId, track) => invokeHost('playlists.addSong', { playlistId, track }),
      removeSong: (playlistId, uri) =>
        invokeHost<boolean>('playlists.removeSong', { playlistId, uri }),
    },
    ui: {
      toast: (message) => invokeHost<void>('ui.toast', { message: String(message ?? '') }),
      showDetail: (panel) => invokeHost<void>('ui.showDetail', panel),
      setContextMenuItems: (items) =>
        invokeHost<void>('ui.setContextMenuItems', { items: Array.isArray(items) ? items : [] }),
      setDrawerSections: (sections) =>
        invokeHost<void>('ui.setDrawerSections', {
          sections: Array.isArray(sections) ? sections : [],
        }),
      setCommands: (commands) =>
        invokeHost<void>('ui.setCommands', { commands: Array.isArray(commands) ? commands : [] }),
      setEqPresets: (presets) =>
        invokeHost<void>('ui.setEqPresets', { presets: Array.isArray(presets) ? presets : [] }),
    },
    files: {
      readText: (relPath) => invokeHost<string | null>('files.readText', { relPath: String(relPath ?? '') }),
      writeText: (relPath, content) =>
        invokeHost<void>('files.writeText', {
          relPath: String(relPath ?? ''),
          content: String(content ?? ''),
        }),
      async readBytes(relPath) {
        const res = await invokeHost('files.readBytes', { relPath: String(relPath ?? '') });
        if (typeof res !== 'string') return null;
        return new Uint8Array(Buffer.from(res, 'base64'));
      },
      writeBytes(relPath, data) {
        let base64 = '';
        if (data instanceof Uint8Array || ArrayBuffer.isView(data)) {
          base64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
        } else if (data instanceof ArrayBuffer) {
          base64 = Buffer.from(data).toString('base64');
        } else if (typeof data === 'string') {
          base64 = Buffer.from(data, 'utf8').toString('base64');
        } else {
          throw new PluginError('INVALID_CONFIG', 'writeBytes expects Uint8Array or ArrayBuffer');
        }
        return invokeHost<void>('files.writeBytes', { relPath: String(relPath ?? ''), base64 });
      },
      delete: (relPath) => invokeHost<boolean>('files.delete', { relPath: String(relPath ?? '') }),
      list: (relDir = '') => invokeHost('files.list', { relDir: String(relDir ?? '') }),
    },
  };
}

function ensureMethod(
  obj: unknown,
  name: string,
  groupName: string
): (...args: unknown[]) => unknown {
  const rec = obj as Record<string, unknown> | null | undefined;
  if (!rec || typeof rec[name] !== 'function') {
    throw new PluginError('UNSUPPORTED', `Plugin does not implement ${groupName}.${name}`);
  }
  return (rec[name] as (...args: unknown[]) => unknown).bind(rec);
}

function normalizePage<T>(
  res: unknown,
  itemValidator: (item: unknown) => T | null
): PageResult<T> {
  const obj = res as { items?: unknown; hasMore?: unknown; total?: unknown } | null | undefined;
  const rawItems = Array.isArray(obj?.items) ? obj.items : [];
  const items = rawItems.map(itemValidator).filter((item): item is T => Boolean(item));
  return {
    items,
    hasMore: obj?.hasMore === true,
    total:
      typeof obj?.total === 'number' && Number.isInteger(obj.total) && obj.total >= 0
        ? obj.total
        : undefined,
  };
}

async function dispatchRpc(
  method: string,
  params: Record<string, unknown> | undefined,
  signal: AbortSignal
): Promise<unknown> {
  if (!plugin) throw new PluginError('INTERNAL_ERROR', 'Plugin not activated');

  switch (method) {
    case 'source.searchTracks': {
      const fn = ensureMethod(plugin.source, 'searchTracks', 'source');
      const res = await fn(String(params?.query || ''), {
        page: Math.max(1, Number(params?.page) || 1),
        pageSize: Math.min(100, Math.max(1, Number(params?.pageSize) || 30)),
        signal,
      });
      return normalizePage(res, validateTrack);
    }
    case 'source.searchAlbums': {
      const fn = ensureMethod(plugin.source, 'searchAlbums', 'source');
      const res = await fn(String(params?.query || ''), {
        page: Math.max(1, Number(params?.page) || 1),
        pageSize: Math.min(100, Math.max(1, Number(params?.pageSize) || 30)),
        signal,
      });
      return normalizePage(res, validateAlbum);
    }
    case 'source.searchPlaylists': {
      const fn = ensureMethod(plugin.source, 'searchPlaylists', 'source');
      const res = await fn(String(params?.query || ''), {
        page: Math.max(1, Number(params?.page) || 1),
        pageSize: Math.min(100, Math.max(1, Number(params?.pageSize) || 30)),
        signal,
      });
      return normalizePage(res, validatePlaylist);
    }
    case 'source.getAlbumTracks': {
      const fn = ensureMethod(plugin.source, 'getAlbumTracks', 'source');
      const res = (await fn(String(params?.albumId || ''), { signal })) as
        | { album?: unknown; tracks?: unknown }
        | null
        | undefined;
      return {
        album: validateAlbum(res?.album),
        tracks: (Array.isArray(res?.tracks) ? res.tracks : []).map(validateTrack).filter(Boolean),
      };
    }
    case 'source.getPlaylistTracks': {
      const fn = ensureMethod(plugin.source, 'getPlaylistTracks', 'source');
      const res = (await fn(String(params?.playlistId || ''), {
        page: Math.max(1, Number(params?.page) || 1),
        pageSize: Math.min(200, Math.max(1, Number(params?.pageSize) || 50)),
        signal,
      })) as { playlist?: unknown; tracks?: unknown } | null | undefined;
      return {
        playlist: validatePlaylist(res?.playlist),
        tracks: normalizePage(res?.tracks, validateTrack),
      };
    }
    case 'source.getHomeSections': {
      if (!plugin.source?.getHomeSections) return [];
      const res = await plugin.source.getHomeSections({ signal });
      return (Array.isArray(res) ? res : []).map(validateBrowseSection).filter(Boolean);
    }
    case 'source.getUserPlaylists': {
      if (!plugin.source?.getUserPlaylists) return [];
      const res = await plugin.source.getUserPlaylists({ signal });
      return (Array.isArray(res) ? res : []).map(validatePlaylist).filter(Boolean);
    }
    case 'source.getUserAlbums': {
      if (!plugin.source?.getUserAlbums) return [];
      const res: unknown = await plugin.source.getUserAlbums({ signal });
      const items = (res as { items?: unknown } | null | undefined)?.items;
      const raw = Array.isArray(res) ? res : Array.isArray(items) ? items : [];
      return raw.map(validateAlbum).filter(Boolean);
    }
    case 'source.resolveStream': {
      const fn = ensureMethod(plugin.source, 'resolveStream', 'source');
      const raw = await fn(params?.track, {
        quality: (params?.quality as AudioQuality | undefined) || 'lossless',
        signal,
      });
      const stream = validateStreamSource(raw);
      if (!stream) throw new PluginError('NOT_FOUND', 'Plugin returned invalid StreamSource');
      return stream;
    }
    case 'source.getCover': {
      if (!plugin.source?.getCover) return null;
      const raw = await plugin.source.getCover(params?.track as never, { signal });
      return validateCoverSource(raw);
    }
    case 'source.matchCover': {
      if (!plugin.source?.matchCover) return null;
      const raw = await plugin.source.matchCover(params?.query as never, { signal });
      return validateCoverSource(raw);
    }
    case 'source.resolveFallbackStream': {
      if (!plugin.source?.resolveFallbackStream) return null;
      const raw = await plugin.source.resolveFallbackStream(params?.track as never, {
        failedPluginId: String(params?.failedPluginId || ''),
        errorCode: String(params?.errorCode || 'INTERNAL_ERROR'),
        quality: (params?.quality as AudioQuality | undefined) || 'lossless',
        signal,
      });
      return raw ? validateStreamSource(raw) : null;
    }
    case 'lyrics.getLyrics': {
      if (!plugin.lyrics?.getLyrics) return null;
      const raw = await plugin.lyrics.getLyrics(params?.track as never, { signal });
      return validateLyricsPayload(raw);
    }
    case 'lyrics.matchLyrics': {
      if (!plugin.lyrics?.matchLyrics) return null;
      const raw = await plugin.lyrics.matchLyrics(params?.query as never, { signal });
      return validateLyricsPayload(raw);
    }
    case 'lyrics.transformLyrics': {
      if (!plugin.lyrics?.transformLyrics) return null;
      const raw = await plugin.lyrics.transformLyrics(params?.payload as never, {
        track: params?.track as never,
        signal,
      });
      return raw ? validateLyricsPayload(raw) : null;
    }
    case 'auth.describe': {
      if (!plugin.auth) return { supported: false };
      const formFields = plugin.auth.form?.fields
        ? validateConfigSchema(plugin.auth.form.fields).value
        : [];
      return {
        supported: true,
        hasQr: Boolean(plugin.auth.qr?.start && plugin.auth.qr?.poll),
        hasForm: Boolean(plugin.auth.form?.submit && formFields.length > 0),
        formFields,
      };
    }
    case 'auth.getAccount': {
      const fn = ensureMethod(plugin.auth, 'getAccount', 'auth');
      return validateAuthAccount(await fn());
    }
    case 'auth.logout': {
      const fn = ensureMethod(plugin.auth, 'logout', 'auth');
      await fn();
      return { ok: true };
    }
    case 'auth.qrStart': {
      const fn = ensureMethod(plugin.auth?.qr, 'start', 'auth.qr');
      const res = (await fn()) as Record<string, unknown> | null | undefined;
      const key = typeof res?.key === 'string' ? res.key.trim() : String(res?.key ?? '').trim();
      if (!key || key.length > 512) {
        throw new PluginError('INTERNAL_ERROR', 'QR login start returned empty or invalid key');
      }
      const rawQrDataUrl = typeof res?.qrDataUrl === 'string' ? res.qrDataUrl.trim() : '';
      const qrDataUrl = isSafeQrDataUrl(rawQrDataUrl) ? rawQrDataUrl : undefined;
      const qrText =
        typeof res?.qrText === 'string' && res.qrText.trim()
          ? res.qrText.trim().slice(0, 4096)
          : undefined;
      return {
        key,
        qrText,
        qrDataUrl,
        expiresInSec:
          typeof res?.expiresInSec === 'number' &&
          Number.isFinite(res.expiresInSec) &&
          res.expiresInSec > 0
            ? res.expiresInSec
            : 180,
        tip: typeof res?.tip === 'string' ? res.tip.slice(0, 200) : undefined,
      };
    }
    case 'auth.qrPoll': {
      const fn = ensureMethod(plugin.auth?.qr, 'poll', 'auth.qr');
      const res = (await fn(String(params?.key || ''))) as
        | Record<string, unknown>
        | null
        | undefined;
      const rawStatus = res?.status;
      const status: QrLoginPollResult['status'] =
        typeof rawStatus === 'string' &&
        (QR_POLL_STATUSES as readonly string[]).includes(rawStatus)
          ? (rawStatus as QrLoginPollResult['status'])
          : 'pending';
      return {
        status,
        message: typeof res?.message === 'string' ? res.message.slice(0, 200) : undefined,
        account: res?.account ? validateAuthAccount(res.account) : undefined,
      };
    }
    case 'auth.formSubmit': {
      const fn = ensureMethod(plugin.auth?.form, 'submit', 'auth.form');
      return validateAuthAccount(await fn(params?.values || {}));
    }
    case 'lifecycle.onTrackChange': {
      if (typeof plugin.lifecycle?.onTrackChange === 'function') {
        await plugin.lifecycle.onTrackChange(params as never);
      }
      return { ok: true };
    }
    case 'lifecycle.onPlaybackState': {
      if (typeof plugin.lifecycle?.onPlaybackState === 'function') {
        await plugin.lifecycle.onPlaybackState(params as never);
      }
      return { ok: true };
    }
    case 'lifecycle.onTrackComplete': {
      if (typeof plugin.lifecycle?.onTrackComplete === 'function') {
        await plugin.lifecycle.onTrackComplete(params as never);
      }
      return { ok: true };
    }
    case 'lifecycle.onTrackError': {
      if (typeof plugin.lifecycle?.onTrackError === 'function') {
        await plugin.lifecycle.onTrackError(params as never);
      }
      return { ok: true };
    }
    case 'lifecycle.onLyricLine': {
      if (typeof plugin.lifecycle?.onLyricLine === 'function') {
        await plugin.lifecycle.onLyricLine(params);
      }
      return { ok: true };
    }
    case 'lifecycle.onCoverChange': {
      if (typeof plugin.lifecycle?.onCoverChange === 'function') {
        await plugin.lifecycle.onCoverChange(params);
      }
      return { ok: true };
    }
    case 'ui.onContextMenuAction': {
      const fn = ensureMethod(plugin.ui, 'onContextMenuAction', 'ui');
      await fn({ actionId: String(params?.actionId || ''), track: params?.track });
      return { ok: true };
    }
    case 'ui.onDrawerItemClick': {
      const fn = ensureMethod(plugin.ui, 'onDrawerItemClick', 'ui');
      await fn({
        sectionId: String(params?.sectionId || ''),
        itemId: String(params?.itemId || ''),
      });
      return { ok: true };
    }
    case 'ui.onCommand': {
      const fn = ensureMethod(plugin.ui, 'onCommand', 'ui');
      await fn({ commandId: String(params?.commandId || '') });
      return { ok: true };
    }
    case 'ui.onDetailAction': {
      const fn = ensureMethod(plugin.ui, 'onDetailAction', 'ui');
      await fn({
        actionId: String(params?.actionId || ''),
        payload: typeof params?.payload === 'string' ? params.payload : undefined,
      });
      return { ok: true };
    }
    case 'shutdown': {
      if (typeof plugin.deactivate === 'function') {
        await plugin.deactivate();
      }
      return { ok: true };
    }
    default:
      throw new PluginError('UNSUPPORTED', `Unknown RPC method: ${method}`);
  }
}

port.on('message', async (event) => {
  const raw: unknown = event?.data ?? event;
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as IncomingWorkerMessage;

  if (msg.type === 'host-rpc-res') {
    const pending = hostPending.get(msg.id);
    if (!pending) return;
    hostPending.delete(msg.id);
    if (msg.error) {
      pending.reject(
        new PluginError(
          (msg.error.code as PluginErrorCode | undefined) || 'INTERNAL_ERROR',
          msg.error.message || 'Host RPC failed'
        )
      );
    } else {
      pending.resolve(msg.result);
    }
    return;
  }

  if (msg.type === 'init') {
    try {
      pluginId = msg.pluginId;
      currentLocale = msg.locale || 'zh-CN';
      currentConfig = msg.config && typeof msg.config === 'object' ? { ...msg.config } : {};

      const mod = (await import(pathToFileURL(msg.entryPath).href)) as {
        default?: unknown;
      };
      const def = mod?.default || mod;
      if (!def || typeof def !== 'object') {
        throw new PluginError('INTERNAL_ERROR', 'Plugin entry must export default plugin object');
      }
      plugin = def as RuntimePlugin;

      const ctx = buildContext();
      if (typeof plugin.activate === 'function') {
        await plugin.activate(ctx);
      }
      const authMeta = plugin.auth
        ? await dispatchRpc('auth.describe', {}, new AbortController().signal)
        : { supported: false };
      post({ type: 'ready', authMeta });
    } catch (err: unknown) {
      postSafeError('init-error', err);
    }
    return;
  }

  if (msg.type === 'config-changed') {
    currentConfig = msg.config && typeof msg.config === 'object' ? { ...msg.config } : {};
    for (const listener of configListeners) {
      try {
        listener({ ...currentConfig });
      } catch (err: unknown) {
        const errMsg = (err as { message?: unknown } | null | undefined)?.message;
        sendLog('error', `config.onChange listener error: ${errMsg || err}`);
      }
    }
    return;
  }

  if (msg.type === 'locale-changed') {
    currentLocale = msg.locale || 'zh-CN';
    return;
  }

  if (msg.type === 'cancel') {
    const ac = activeControllers.get(msg.id);
    if (ac) {
      ac.abort();
      activeControllers.delete(msg.id);
    }
    return;
  }

  if (msg.type === 'rpc') {
    const ac = new AbortController();
    activeControllers.set(msg.id, ac);
    try {
      const result = await dispatchRpc(msg.method, msg.params, ac.signal);
      try {
        post({ type: 'rpc-res', id: msg.id, result });
      } catch (cloneErr: unknown) {
        postSafeError(
          'rpc-res',
          new PluginError(
            'INTERNAL_ERROR',
            getErrorMessage(cloneErr, 'RPC result is not serializable')
          ),
          { id: msg.id }
        );
      }
      if (msg.method === 'shutdown') {
        setTimeout(() => process.exit(0), 20);
      }
    } catch (err: unknown) {
      postSafeError('rpc-res', err, { id: msg.id });
    } finally {
      activeControllers.delete(msg.id);
    }
  }
});

process.on('uncaughtException', (err: Error) => {
  sendLog('error', `Uncaught exception: ${err?.stack || err?.message || err}`);
  setTimeout(() => process.exit(1), 30);
});

process.on('unhandledRejection', (reason: unknown) => {
  const r = reason as { stack?: unknown; message?: unknown } | null | undefined;
  sendLog('error', `Unhandled rejection: ${r?.stack || r?.message || reason}`);
});
