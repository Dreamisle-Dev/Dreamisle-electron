import { app, dialog, type BrowserWindow, type MessageBoxOptions } from 'electron';
import path from 'path';
import { setLang as i18nSetLang, t } from '../shared/i18n.js';
import { normalizeEq } from '../shared/equalizer.js';
import { normalizeTaskbarLyricsStyle } from '../shared/taskbar-style.js';
import {
  DEFAULT_LYRICS_STYLE,
  clampPercent,
  normalizeLyricsStyle,
} from '../shared/lyrics-style.js';
import type {
  DesktopLyricsLines,
  EqualizerSettings,
  Language,
  LyricsStyle,
  SortMode,
  TaskbarLyricsStyle,
  ThemeMode,
} from '../shared/types.js';
import { openStoreWithRecovery, type StoreRecoveryResult } from './store-recovery.js';
import { JsonStore } from './json-store.js';
import { isAllowedSongIdSync, parsePluginTrackUri, sanitizeSongUrl } from './security.js';

export type StoredActiveQueue =
  | { type: 'library' }
  | { type: 'custom' }
  | { type: 'playlist'; id: string }
  | { type: 'online-playlist'; pluginId: string; id: string; title?: string }
  | { type: 'folder'; path: string }
  | { type: 'album'; key: string };

export interface QueueSongEntry {
  path: string;
  title: string;
  artist: string;
  url: string;
  source?: 'plugin';
  pluginId?: string;
  trackId?: string;
  album?: string;
  duration?: number;
  trackNo?: number;
  bitrate?: number;
  sampleRate?: number;
  bitsPerSample?: number;
  codec?: string;
  artworkUrl?: string;
  pluginMeta?: Record<string, unknown>;
}

export interface StoredPlayQueue {
  songs: QueueSongEntry[];
  activeQueue: StoredActiveQueue | null;
  sortMode: SortMode | null;
}

export interface StoreProxy {
  get(key: string): unknown;
  get<T>(key: string, defaultValue: T): T;
  has(key: string): boolean;
  set(keyOrObject: string | Record<string, unknown>, value?: unknown): void;
  delete(key: string): void;
  flushSync(): void;
}

// 配置文件默认落盘位置：userData 下的 config.json（与原 electron-store 保持一致）。
// 惰性初始化：避免在 app.requestSingleInstanceLock() 之前就读盘，让二次唤起实例零磁盘开销退出。
let storeRecoveryState: StoreRecoveryResult<JsonStore> | null = null;
let exitHookBound = false;

function ensureStoreRecovery(): StoreRecoveryResult<JsonStore> {
  if (storeRecoveryState) return storeRecoveryState;
  const configPath = path.join(app.getPath('userData'), 'config.json');
  try {
    storeRecoveryState = openStoreWithRecovery({
      configPath,
      createStore: (options) => new JsonStore({ configPath, ...(options || {}) }),
    });
    if (!exitHookBound) {
      exitHookBound = true;
      process.on('exit', () => {
        storeRecoveryState?.store?.flushSync();
      });
    }
    return storeRecoveryState;
  } catch (error: unknown) {
    // 连重建都失败（目录不可写之类）就没法继续了：音乐库、歌单、设置全依赖配置文件。
    // 但也不能像以前那样无声无息地死掉——至少在退出前说清楚为什么。
    // 此时 store 不可用，语言只能按系统区域判断。
    const zh = app.getLocale().startsWith('zh');
    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox(
      zh ? '音梦屿无法启动' : 'Dreamisle cannot start',
      zh
        ? `无法读写配置文件：\n${configPath}\n\n${message}`
        : `Cannot read or write the settings file:\n${configPath}\n\n${message}`
    );
    app.exit(1);
    throw error; // app.exit 会立即结束进程，这行只是让「此后无 store」这件事显式化
  }
}

export const store: StoreProxy = {
  get(key: string, defaultValue?: unknown): any {
    return ensureStoreRecovery().store.get(key, defaultValue);
  },
  has(key: string): boolean {
    return ensureStoreRecovery().store.has(key);
  },
  set(keyOrObject: string | Record<string, unknown>, value?: unknown): void {
    return ensureStoreRecovery().store.set(keyOrObject, value);
  },
  delete(key: string): void {
    return ensureStoreRecovery().store.delete(key);
  },
  flushSync(): void {
    storeRecoveryState?.store?.flushSync();
  },
};

export function flushStoreSync(): void {
  store.flushSync();
}

// 配置被重置过就得让用户知道备份在哪——静默重置等于把他的歌单和统计偷偷丢掉。
// 在主窗口建好之后调用（弹窗挂在窗口上，且此时语言已经初始化）。
export function notifyStoreRecovery(parentWindow: BrowserWindow | null | undefined): void {
  const recovery = ensureStoreRecovery();
  if (!recovery.recovered) return;
  recovery.recovered = false;
  const options: MessageBoxOptions = {
    type: 'warning',
    title: t('store.corruptTitle'),
    message: t('store.corruptTitle'),
    detail: recovery.backupPath
      ? t('store.corruptDetail', { path: recovery.backupPath })
      : t('store.corruptDetailNoBackup'),
    buttons: [t('common.close')],
    noLink: true,
  };
  const pending =
    parentWindow && !parentWindow.isDestroyed()
      ? dialog.showMessageBox(parentWindow, options)
      : dialog.showMessageBox(options);
  pending.catch(() => {});
}

export { DEFAULT_LYRICS_STYLE, clampPercent };

// 语言状态：默认跟随系统，用户可在设置中切换
let currentLanguage: Language | null = null;

export function getMusicFolders(): string[] {
  const raw = store.get('musicFolders');
  return Array.isArray(raw)
    ? raw.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : [];
}

export function getLanguage(): Language {
  if (!currentLanguage) {
    const stored = store.get('settings.language');
    currentLanguage =
      stored === 'zh-CN' || stored === 'en'
        ? stored
        : app.getLocale().startsWith('zh')
          ? 'zh-CN'
          : 'en';
    i18nSetLang(currentLanguage);
  }
  return currentLanguage;
}

export function applyLanguage(lang: Language): void {
  currentLanguage = lang;
  i18nSetLang(lang);
  store.set('settings.language', lang);
}

// 主题模式：'system' | 'light' | 'dark'。取值非法一律回落到跟随系统。
export function getThemeMode(): ThemeMode {
  const stored = store.get('settings.themeMode');
  return stored === 'light' || stored === 'dark' ? stored : 'system';
}

export function setThemeMode(mode: unknown): ThemeMode {
  const next: ThemeMode = mode === 'light' || mode === 'dark' ? mode : 'system';
  store.set('settings.themeMode', next);
  return next;
}

// 性能模式：关闭背景模糊、光场/唱片/频谱动画等持续合成开销，默认关闭。
export function getPerformanceMode(): boolean {
  return store.get('settings.performanceMode') === true;
}

export function setPerformanceMode(enabled: unknown): boolean {
  store.set('settings.performanceMode', !!enabled);
  return !!enabled;
}

// 黑胶中心孔：默认显示，关闭后隐藏主唱片圆心孔洞。
export function getVinylHole(): boolean {
  return store.get('settings.vinylHole') !== false;
}

export function setVinylHole(enabled: unknown): boolean {
  const next = enabled !== false;
  store.set('settings.vinylHole', next);
  return next;
}

export function getLyricsStyle(): LyricsStyle {
  return normalizeLyricsStyle(store.get('settings.lyricsStyle'));
}

export function setLyricsStyleSetting(raw: unknown): LyricsStyle {
  const next = normalizeLyricsStyle(raw);
  store.set('settings.lyricsStyle', next);
  return next;
}

export function getLyricsTranslation(): boolean {
  return store.get('settings.lyricsTranslation') !== false; // 默认开启
}

// 桌面歌词鼠标穿透：默认开启，点击会穿过悬浮窗；关闭后才能拖动调整位置
export function getDesktopLyricsClickThrough(): boolean {
  return store.get('settings.desktopLyricsClickThrough') !== false;
}

export function setDesktopLyricsClickThrough(enabled: unknown): boolean {
  store.set('settings.desktopLyricsClickThrough', !!enabled);
  return !!enabled;
}

// 桌面歌词显示行数：1 = 单行，2 = 当前行 + 下一行；默认单行
export function getDesktopLyricsLines(): DesktopLyricsLines {
  return store.get('settings.desktopLyricsLines') === 2 ? 2 : 1;
}

export function setDesktopLyricsLines(lines: unknown): DesktopLyricsLines {
  const next: DesktopLyricsLines = lines === 2 ? 2 : 1;
  store.set('settings.desktopLyricsLines', next);
  return next;
}

// 任务栏歌词：默认关闭，开启后主进程会在任务栏里嵌入歌词条窗口
export function getTaskbarLyricsSetting(): boolean {
  return store.get('settings.taskbarLyrics') === true;
}

export function setTaskbarLyricsSetting(enabled: unknown): boolean {
  store.set('settings.taskbarLyrics', !!enabled);
  return !!enabled;
}

// 播放队列快照：跨重启恢复当前播放队列。配置可能被手改，
// 读取和写入都归一化，只保留可播放的字段并限制长度。
const MAX_PLAY_QUEUE_LENGTH = 1000;
const MAX_PLUGIN_META_BYTES = 16 * 1024;
const MAX_PLUGIN_META_DEPTH = 6;
const MAX_PLUGIN_META_KEYS = 64;
const MAX_PLUGIN_META_ARRAY_LEN = 100;
const MAX_PLUGIN_META_STRING_LEN = 2048;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_SORT_MODES = new Set<SortMode>([
  'title',
  'artist',
  'random',
  'custom',
  'album',
  'playlist-order',
]);

function cloneSanitizedJson(value: unknown, depth: number, seen: Set<object>): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'string') return (value as string).slice(0, MAX_PLUGIN_META_STRING_LEN);
  if (type !== 'object') return undefined;
  const obj = value as object;
  if (depth >= MAX_PLUGIN_META_DEPTH || seen.has(obj)) return undefined;
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      const len = Math.min(obj.length, MAX_PLUGIN_META_ARRAY_LEN);
      for (let i = 0; i < len; i++) {
        const item = cloneSanitizedJson(obj[i], depth + 1, seen);
        out.push(item === undefined ? null : item);
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (count >= MAX_PLUGIN_META_KEYS) break;
      if (!k || FORBIDDEN_KEYS.has(k)) continue;
      const cleaned = cloneSanitizedJson(v, depth + 1, seen);
      if (cleaned !== undefined) {
        out[k] = cleaned;
        count++;
      }
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

export function sanitizePluginMeta(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cleaned = cloneSanitizedJson(raw, 0, new Set());
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return null;
  try {
    const serialized = JSON.stringify(cleaned);
    if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_PLUGIN_META_BYTES) {
      return null;
    }
    return cleaned as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeQueueEntry(song: unknown, folders = getMusicFolders()): QueueSongEntry | null {
  if (!song || typeof song !== 'object') return null;
  const src = song as Record<string, unknown>;
  if (typeof src.path !== 'string' || !src.path) return null;
  if (!isAllowedSongIdSync(src.path, folders)) return null;
  const entry: QueueSongEntry = {
    path: src.path,
    title: typeof src.title === 'string' ? src.title.slice(0, 512) : '',
    artist: typeof src.artist === 'string' ? src.artist.slice(0, 512) : '',
    url: sanitizeSongUrl(src.path),
  };
  const parsedPlugin = parsePluginTrackUri(src.path);
  if (parsedPlugin) {
    entry.source = 'plugin';
    entry.pluginId = parsedPlugin.pluginId;
    entry.trackId = parsedPlugin.trackId;
    if (typeof src.album === 'string') entry.album = src.album.slice(0, 512);
    if (typeof src.duration === 'number' && Number.isFinite(src.duration) && src.duration >= 0) {
      entry.duration = src.duration;
    }
    if (typeof src.trackNo === 'number' && Number.isInteger(src.trackNo) && src.trackNo > 0) {
      entry.trackNo = src.trackNo;
    }
    if (typeof src.bitrate === 'number' && Number.isFinite(src.bitrate) && src.bitrate > 0) {
      entry.bitrate = src.bitrate;
    }
    if (
      typeof src.sampleRate === 'number' &&
      Number.isFinite(src.sampleRate) &&
      src.sampleRate > 0
    ) {
      entry.sampleRate = src.sampleRate;
    }
    if (
      typeof src.bitsPerSample === 'number' &&
      Number.isFinite(src.bitsPerSample) &&
      src.bitsPerSample > 0
    ) {
      entry.bitsPerSample = src.bitsPerSample;
    }
    if (typeof src.codec === 'string' && src.codec) entry.codec = src.codec.slice(0, 64);
    if (typeof src.artworkUrl === 'string' && /^https?:\/\//i.test(src.artworkUrl)) {
      entry.artworkUrl = src.artworkUrl.slice(0, 2048);
    }
    const safeMeta = sanitizePluginMeta(src.pluginMeta);
    if (safeMeta) entry.pluginMeta = safeMeta;
  }
  return entry;
}

function normalizeActiveQueue(raw: unknown): StoredActiveQueue | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  if (src.type === 'library' || src.type === 'custom') {
    return { type: src.type };
  }
  if (
    src.type === 'playlist' &&
    typeof src.id === 'string' &&
    src.id.length > 0 &&
    src.id.length <= 256
  ) {
    return { type: 'playlist', id: src.id };
  }
  if (
    src.type === 'online-playlist' &&
    typeof src.pluginId === 'string' &&
    src.pluginId.length > 0 &&
    src.pluginId.length <= 128 &&
    typeof src.id === 'string' &&
    src.id.length > 0 &&
    src.id.length <= 256
  ) {
    return {
      type: 'online-playlist',
      pluginId: src.pluginId,
      id: src.id,
      ...(typeof src.title === 'string' && src.title ? { title: src.title.slice(0, 200) } : {}),
    };
  }
  if (
    src.type === 'folder' &&
    typeof src.path === 'string' &&
    src.path.length > 0 &&
    src.path.length <= 4096
  ) {
    return { type: 'folder', path: src.path };
  }
  if (
    src.type === 'album' &&
    typeof src.key === 'string' &&
    src.key.length > 0 &&
    src.key.length <= 512
  ) {
    return { type: 'album', key: src.key };
  }
  return null;
}

function normalizeQueueMeta(raw: unknown): {
  activeQueue: StoredActiveQueue | null;
  sortMode: SortMode | null;
} {
  if (!raw || typeof raw !== 'object') return { activeQueue: null, sortMode: null };
  const src = raw as Record<string, unknown>;
  return {
    activeQueue: normalizeActiveQueue(src.activeQueue),
    sortMode:
      typeof src.sortMode === 'string' && VALID_SORT_MODES.has(src.sortMode as SortMode)
        ? (src.sortMode as SortMode)
        : null,
  };
}

export function getPlayQueue(): StoredPlayQueue {
  const raw = store.get('playQueue');
  const folders = getMusicFolders();
  const songs = Array.isArray(raw)
    ? raw
        .map((song) => normalizeQueueEntry(song, folders))
        .filter((entry): entry is QueueSongEntry => entry !== null)
        .slice(0, MAX_PLAY_QUEUE_LENGTH)
    : [];
  const meta = normalizeQueueMeta(store.get('playQueueMeta'));
  return { songs, activeQueue: meta.activeQueue, sortMode: meta.sortMode };
}

export function setPlayQueue(queue: unknown): void {
  const isObj = Boolean(queue && !Array.isArray(queue) && typeof queue === 'object');
  const rawList = isObj ? (queue as Record<string, unknown>).songs : queue;
  const list = Array.isArray(rawList) ? rawList : [];
  const folders = getMusicFolders();
  const entries = list
    .map((song) => normalizeQueueEntry(song, folders))
    .filter((entry): entry is QueueSongEntry => entry !== null)
    .slice(0, MAX_PLAY_QUEUE_LENGTH);
  store.set({
    playQueue: entries,
    playQueueMeta: isObj ? normalizeQueueMeta(queue) : undefined,
  });
}

// 菜单栏歌词：macOS 专属，默认关闭；开启后在托盘图标旁显示当前歌词行。
export function getMenubarLyricsSetting(): boolean {
  return store.get('settings.menubarLyrics') === true;
}

export function setMenubarLyricsSetting(enabled: unknown): boolean {
  store.set('settings.menubarLyrics', !!enabled);
  return !!enabled;
}

// 任务栏歌词外观：{ fontFamily, fontWeight, textColor }。读写两侧都归一化，
// 防止配置文件被手改后把非法字重/颜色灌进渲染进程。
export function getTaskbarLyricsStyle(): TaskbarLyricsStyle {
  return normalizeTaskbarLyricsStyle(store.get('settings.taskbarLyricsStyle'));
}

export function setTaskbarLyricsStyle(raw: unknown): TaskbarLyricsStyle {
  const next = normalizeTaskbarLyricsStyle(raw);
  store.set('settings.taskbarLyricsStyle', next);
  return next;
}

export function setLyricsTranslation(visible: unknown): void {
  store.set('settings.lyricsTranslation', !!visible);
}

// 均衡器配置：{ enabled, gains: number[10] }。
// 读写两侧都过一遍 normalizeEq —— store 是 JSON 文件，可能被手改坏，
// 界面上宁可少一个频段的设置，也不能把 NaN 灌进 BiquadFilter。
export function getEqualizer(): EqualizerSettings {
  return normalizeEq(store.get('settings.equalizer'));
}

export function setEqualizer(raw: unknown): EqualizerSettings {
  const next = normalizeEq(raw);
  store.set('settings.equalizer', next);
  return next;
}

// 旧版单文件夹配置迁移为文件夹列表
export function migrateLegacyMusicFolder(): void {
  if (!store.has('musicFolder')) return;
  const legacy = store.get('musicFolder');
  if (typeof legacy === 'string' && legacy.length > 0 && !store.has('musicFolders')) {
    store.set('musicFolders', [legacy]);
  }
  store.delete('musicFolder');
}

// ── 插件生态状态与配置（启停状态、各插件自身声明的非敏感配置） ──

function isValidPluginIdKey(pluginId: unknown): pluginId is string {
  return typeof pluginId === 'string' && pluginId.length > 0 && !FORBIDDEN_KEYS.has(pluginId);
}

export function getPluginEnabledIds(): string[] {
  const raw = store.get('plugins.enabled');
  return Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
}

export function setPluginEnabledId(pluginId: unknown, enabled: unknown): string[] {
  if (!isValidPluginIdKey(pluginId)) return getPluginEnabledIds();
  const set = new Set(getPluginEnabledIds());
  if (enabled) set.add(pluginId);
  else set.delete(pluginId);
  const next = [...set];
  store.set('plugins.enabled', next);
  return next;
}

export function getPluginStoredConfig(pluginId: unknown): Record<string, unknown> {
  if (!isValidPluginIdKey(pluginId)) return {};
  const all = store.get('plugins.configs');
  if (!all || typeof all !== 'object' || Array.isArray(all) || !Object.hasOwn(all, pluginId)) {
    return {};
  }
  const cfg = (all as Record<string, unknown>)[pluginId];
  return cfg && typeof cfg === 'object' && !Array.isArray(cfg)
    ? { ...(cfg as Record<string, unknown>) }
    : {};
}

export function setPluginStoredConfig(
  pluginId: unknown,
  configObj: unknown
): Record<string, unknown> {
  if (!isValidPluginIdKey(pluginId)) return {};
  const rawAll = store.get('plugins.configs');
  const all: Record<string, Record<string, unknown>> =
    rawAll && typeof rawAll === 'object' && !Array.isArray(rawAll)
      ? { ...(rawAll as Record<string, Record<string, unknown>>) }
      : {};
  all[pluginId] =
    configObj && typeof configObj === 'object' && !Array.isArray(configObj)
      ? { ...(configObj as Record<string, unknown>) }
      : {};
  store.set('plugins.configs', all);
  return all[pluginId];
}

export function clearPluginStoredState(pluginId: unknown): void {
  if (!isValidPluginIdKey(pluginId)) return;
  setPluginEnabledId(pluginId, false);
  const rawAll = store.get('plugins.configs');
  if (
    rawAll &&
    typeof rawAll === 'object' &&
    !Array.isArray(rawAll) &&
    Object.hasOwn(rawAll, pluginId)
  ) {
    const next = { ...(rawAll as Record<string, unknown>) };
    delete next[pluginId];
    store.set('plugins.configs', next);
  }
}
