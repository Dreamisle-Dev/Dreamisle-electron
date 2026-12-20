// 插件管理器（主进程单例）：扫描已安装插件、为每个已启用插件维护独立 utilityProcess、
// 统一管理曲目快照、流解析缓存、封面下载、在线歌词及本地无歌词兜底缓存、以及播放生命周期派发。
import { app, nativeImage, type NativeImage } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  PLAY_MODES,
  PluginError,
  formatMediaUrl,
  formatTrackUri,
  parseTrackUri,
  serializePluginError,
  validateCommand,
  validateContextMenuItem,
  validateDetailPanel,
  validateDrawerSection,
  validateEqPreset,
  validateLyricsPayload,
  validateTrack,
  type AudioQuality,
  type AuthAccount,
  type BrowseSection,
  type ContextMenuItem,
  type CoverSource,
  type DrawerSection,
  type HostPlaylist,
  type HostTrackSummary,
  type LifecycleTrackInfo,
  type LyricsPayload,
  type PageResult,
  type PluginAlbum,
  type PluginCapability,
  type PluginCommand,
  type PluginEqPreset,
  type PluginErrorCode,
  type PluginManifest,
  type PluginPermissions,
  type PluginPlaylist,
  type PluginTrack,
  type QrLoginPollResult,
  type QrLoginStartResult,
  type StreamSource,
} from '../../../packages/dreamisle-plugin-sdk/dist/index.js';
import { getMainWindow } from '../window.js';
import { isAllowedSongIdSync } from '../security.js';
import { emptyStats } from '../../shared/stats.js';
import type { DesktopLyricsPayload, LyricWordItem, RawCoverResult } from '../../shared/types.js';
import type { SongMetaInput } from '../music-library.js';
import {
  addSongToPlaylist,
  createPlaylist,
  deletePlaylist,
  loadPlaylists,
  notifyRendererPlaylistsChanged,
  removeSongFromPlaylist,
  renamePlaylist,
  type StoredPlaylist,
} from '../playlists.js';
import {
  clearPluginStoredState,
  getLanguage,
  getMusicFolders,
  getPluginEnabledIds,
  getPluginStoredConfig,
  setPluginEnabledId,
  setPluginStoredConfig,
  store,
} from '../store.js';
import { assertUrlAllowed } from './permissions.js';
import { readResponseBufferWithLimit, scopedFetch } from './scoped-fetch.js';
import { createPluginStorage, type PluginStorage } from './storage.js';
import {
  installPluginFromFolder,
  readValidatedPluginDir,
  scanInstalledPlugins,
  stagePluginFromZip,
  uninstallPluginFiles,
  type ScannedPluginEntry,
} from './installer.js';
import { PluginProcess } from './plugin-process.js';

const MAX_TRACK_SNAPSHOTS = 2000;
const MAX_STREAM_CACHE = 200;
const DEFAULT_STREAM_TTL_MS = 15 * 60 * 1000;
const STREAM_REFRESH_MARGIN_MS = 60 * 1000;
const MAX_COVER_DOWNLOAD_BYTES = 15 * 1024 * 1024;
const COVER_DOWNLOAD_TIMEOUT_MS = 10000;
const MAX_COVER_DOWNLOAD_CONCURRENCY = 6;
const MAX_LYRICS_CACHE_FILES = 500;

export interface MediaCacheHooks {
  invalidatePlugin?: ((pluginId: string) => void) | null;
  dispose?: (() => Promise<unknown> | void) | null;
}

interface InternalMediaCacheHooks {
  invalidatePlugin: ((pluginId: string) => void) | null;
  dispose: (() => Promise<unknown> | void) | null;
}

interface PluginContributionBucket {
  contextMenu: ContextMenuItem[];
  drawerSections: DrawerSection[];
  commands: PluginCommand[];
  eqPresets: PluginEqPreset[];
}

export interface PluginContextMenuItemContribution extends ContextMenuItem {
  pluginId: string;
  pluginName: string;
}

export interface PluginDrawerSectionItemContribution extends DrawerSection {
  pluginId: string;
  pluginName: string;
}

export interface PluginCommandItemContribution extends PluginCommand {
  pluginId: string;
  pluginName: string;
}

export interface PluginEqPresetItemContribution extends PluginEqPreset {
  pluginId: string;
  pluginName: string;
  fullId: string;
}

export interface AggregatedPluginContributionsResult {
  contextMenu: PluginContextMenuItemContribution[];
  drawerSections: PluginDrawerSectionItemContribution[];
  commands: PluginCommandItemContribution[];
  eqPresets: PluginEqPresetItemContribution[];
}

interface PendingRendererExec {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface HostExecResponsePayload {
  reqId?: unknown;
  ok?: unknown;
  result?: unknown;
  error?: {
    code?: PluginErrorCode | string;
    message?: string;
  } | null;
}

export interface DreamislePluginSong {
  path: string;
  url: string;
  title: string;
  artist: string;
  album: string | null | undefined;
  trackNo: number | null | undefined;
  discNo: number | null | undefined;
  year: number | null | undefined;
  duration: number | null | undefined;
  bitrate: null;
  sampleRate: null;
  bitsPerSample: null;
  codec: null;
  source: 'plugin';
  pluginId: string;
  trackId: string;
  artworkUrl: string | null | undefined;
  pluginMeta: Record<string, string | number | boolean | null> | undefined;
}

export interface ResolvedStreamRecord {
  stream: StreamSource;
  permissions: PluginPermissions;
  expiresAt: number;
}

export interface FallbackStreamRecord {
  stream: StreamSource;
  permissions: PluginPermissions;
  pluginId: string;
}

export interface DownloadedCoverBuffer {
  buffer: Buffer;
  format: string;
}

export interface PluginUiConfigResult {
  values: Record<string, unknown>;
  secretSet: Record<string, boolean>;
}

export interface PluginRuntimeSummary {
  id: string;
  dir: string;
  invalid: boolean;
  errors: string[];
  manifest: PluginManifest | null;
  enabled: boolean;
  status: string;
  lastError: string | null;
  authMeta: Record<string, unknown>;
}

export interface PluginInstallResult {
  installed: PluginManifest;
  plugins: PluginRuntimeSummary[];
}

export interface PluginLogItem {
  ts: number;
  level: string;
  message: string;
  meta?: string;
}

export interface SongMetaQueryInput {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  duration?: number | null;
  uri?: unknown;
  [key: string]: unknown;
}

export type PluginLyricsResult = LyricsPayload & { pluginLyrics: true };

export interface PluginSourceSearchOptions {
  type?: 'tracks' | 'albums' | 'playlists';
  query?: string;
  page?: number;
  pageSize?: number;
}

export interface PluginHomeSection {
  id: string;
  title: string;
  kind: 'tracks' | 'albums' | 'playlists';
  items: DreamislePluginSong[] | PluginAlbum[] | PluginPlaylist[];
}

export interface LyricStateSnapshot {
  text: string;
  secondText: string;
  prevText: string;
  translation: string;
  nextText: string;
  next2Text: string;
  words: LyricWordItem[] | null;
  songPath: string | null;
  updatedAt: number;
}

export interface CoverPngSnapshot {
  songPath: string | null;
  pngBase64: string;
  width: number;
  height: number;
  updatedAt: number;
}

export interface LifecyclePlaybackStatePayload {
  playing?: boolean;
  currentTimeSec?: number;
  durationSec?: number;
  track?: LifecycleTrackInfo | null;
  [key: string]: unknown;
}

export interface LifecycleTrackErrorPayload {
  track?: LifecycleTrackInfo | null;
  error?: unknown;
}

type SecretConfigOp =
  | { type: 'delete'; key: string }
  | { type: 'set'; key: string; value: string };

const installedPlugins = new Map<string, ScannedPluginEntry>(); // id -> scanned entry
const pluginProcesses = new Map<string, PluginProcess>(); // id -> PluginProcess (1 utilityProcess per enabled plugin)
const pluginLifecycleOps = new Map<string, Promise<unknown>>(); // id -> 串行化启停/重启/卸载的互斥链，杜绝并发 fork 风暴
const startingWorkers = new Map<string, Promise<PluginProcess>>(); // id -> 进行中的单飞启动 Promise，并发调用直接复用同一进程
const restartingWorkers = new Map<string, Promise<PluginProcess>>(); // id -> 进行中的单飞重启 Promise，连点或并发重启合并为一次
const pluginStorages = new Map<string, PluginStorage>(); // id -> storage adapter
const pluginContributions = new Map<string, PluginContributionBucket>(); // id -> { contextMenu, drawerSections, commands, eqPresets }
const trackSnapshots = new Map<string, PluginTrack>(); // dream-track://... -> PluginTrack
const streamCache = new Map<string, ResolvedStreamRecord>(); // `${pluginId}:${trackId}:${quality}` -> { stream, expiresAt }
const coverCacheInflight = new Map<string, Promise<DownloadedCoverBuffer | null>>();

let hostExecSeq = 0;
const pendingRendererExecs = new Map<string, PendingRendererExec>(); // reqId -> { resolve, reject, timer }

let notifyTimer: ReturnType<typeof setTimeout> | null = null;
let contribNotifyTimer: ReturnType<typeof setTimeout> | null = null;
let lastNotifiedSummaryJson = '';
let disposing = false;
let mediaCacheHooks: InternalMediaCacheHooks = { invalidatePlugin: null, dispose: null };

export function registerMediaCacheHooks(hooks: MediaCacheHooks = {}): void {
  mediaCacheHooks = {
    invalidatePlugin: typeof hooks.invalidatePlugin === 'function' ? hooks.invalidatePlugin : null,
    dispose: typeof hooks.dispose === 'function' ? hooks.dispose : null,
  };
}

// 按插件 ID 串行化所有生命周期变更（start / stop / restart / install / uninstall）
function runPluginLifecycleOp<T>(pluginId: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = pluginLifecycleOps.get(pluginId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  pluginLifecycleOps.set(pluginId, next);
  next.finally(() => {
    if (pluginLifecycleOps.get(pluginId) === next) {
      pluginLifecycleOps.delete(pluginId);
    }
  });
  return next;
}

let coverDownloadActive = 0;
const coverDownloadWaiters: Array<() => void> = [];

function runWithCoverSlot<T>(fn: () => Promise<T> | T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = (): void => {
      coverDownloadActive++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          coverDownloadActive--;
          const next = coverDownloadWaiters.shift();
          if (next) next();
        });
    };
    if (coverDownloadActive < MAX_COVER_DOWNLOAD_CONCURRENCY) start();
    else coverDownloadWaiters.push(start);
  });
}

let initialized = false;
let initPluginsPromise: Promise<void> | null = null;
let scannedOnce = false;
let scanPluginsPromise: Promise<void> | null = null;
let lyricsCacheDirPromise: Promise<string | null> | null = null;
let lyricsCachePruneInFlight = false;

function getLyricsCacheDir(): Promise<string | null> {
  if (!lyricsCacheDirPromise) {
    const dir = path.join(app.getPath('userData'), 'lyrics-cache');
    lyricsCacheDirPromise = fs
      .mkdir(dir, { recursive: true })
      .then(() => dir)
      .catch(() => null);
  }
  return lyricsCacheDirPromise;
}

async function writeLyricsCacheAtomic(
  cacheDir: string,
  cacheFile: string,
  payload: unknown
): Promise<void> {
  const tmpFile = path.join(
    cacheDir,
    `.lrc-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  try {
    await fs.writeFile(tmpFile, JSON.stringify(payload), 'utf8');
    await fs.rename(tmpFile, cacheFile);
  } catch {
    await fs.unlink(tmpFile).catch(() => {});
    return;
  }
  if (!lyricsCachePruneInFlight) {
    lyricsCachePruneInFlight = true;
    void pruneLyricsCacheDir(cacheDir).finally(() => {
      lyricsCachePruneInFlight = false;
    });
  }
}

async function pruneLyricsCacheDir(cacheDir: string): Promise<void> {
  try {
    const names = (await fs.readdir(cacheDir)).filter((n) => n.endsWith('.json'));
    if (names.length <= MAX_LYRICS_CACHE_FILES) return;
    const stats = await Promise.all(
      names.map(async (name) => {
        const full = path.join(cacheDir, name);
        try {
          const st = await fs.stat(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
    );
    const valid = stats
      .filter((item): item is { full: string; mtimeMs: number } => item !== null)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const removeCount = valid.length - MAX_LYRICS_CACHE_FILES;
    if (removeCount <= 0) return;
    await Promise.allSettled(
      valid.slice(0, removeCount).map((item) => fs.unlink(item.full).catch(() => {}))
    );
  } catch {}
}

function getStorageFor(pluginId: string): PluginStorage {
  let st = pluginStorages.get(pluginId);
  if (!st) {
    st = createPluginStorage(pluginId);
    pluginStorages.set(pluginId, st);
  }
  return st;
}

function flushRendererPluginsChanged(): void {
  notifyTimer = null;
  const win = getMainWindow();
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const summaries = listPluginSummaries();
  const json = JSON.stringify(summaries);
  if (json === lastNotifiedSummaryJson) return;
  lastNotifiedSummaryJson = json;
  win.webContents.send('plugins:changed', summaries);
}

function notifyRendererPluginsChanged({ immediate = false }: { immediate?: boolean } = {}): void {
  if (immediate) {
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    flushRendererPluginsChanged();
    return;
  }
  if (notifyTimer) return;
  notifyTimer = setTimeout(flushRendererPluginsChanged, 40);
}

function getOrCreateContribBucket(pluginId: string): PluginContributionBucket {
  let bucket = pluginContributions.get(pluginId);
  if (!bucket) {
    bucket = { contextMenu: [], drawerSections: [], commands: [], eqPresets: [] };
    pluginContributions.set(pluginId, bucket);
  }
  return bucket;
}

function seedStaticContributions(
  pluginId: string,
  manifest: PluginManifest | null | undefined
): void {
  const staticContrib = manifest?.contributions;
  const caps = Array.isArray(manifest?.capabilities) ? manifest.capabilities : [];
  const hasUiPerm = manifest?.permissions?.ui === true;
  const allowUiExt = hasUiPerm && caps.includes('ui-extension');
  const allowEqPresets = hasUiPerm && caps.includes('audio-presets');
  const bucket: PluginContributionBucket = {
    contextMenu:
      allowUiExt && Array.isArray(staticContrib?.contextMenu) ? [...staticContrib.contextMenu] : [],
    drawerSections: [],
    commands:
      allowUiExt && Array.isArray(staticContrib?.commands) ? [...staticContrib.commands] : [],
    eqPresets:
      allowEqPresets && Array.isArray(staticContrib?.eqPresets) ? [...staticContrib.eqPresets] : [],
  };
  pluginContributions.set(pluginId, bucket);
}

function clearPluginContributions(pluginId: string): void {
  if (pluginContributions.delete(pluginId)) {
    notifyRendererContributionsChanged();
  }
}

export function getAggregatedContributions(): AggregatedPluginContributionsResult {
  const contextMenu: PluginContextMenuItemContribution[] = [];
  const drawerSections: PluginDrawerSectionItemContribution[] = [];
  const commands: PluginCommandItemContribution[] = [];
  const eqPresets: PluginEqPresetItemContribution[] = [];

  for (const pluginId of getPluginEnabledIds()) {
    const entry = installedPlugins.get(pluginId);
    const proc = pluginProcesses.get(pluginId);
    if (!entry || entry.invalid || !proc || proc.status !== 'running') continue;
    const bucket = pluginContributions.get(pluginId);
    if (!bucket) continue;
    const pluginName = entry.manifest?.name || pluginId;

    for (const item of bucket.contextMenu) {
      contextMenu.push({ ...item, pluginId, pluginName });
    }
    for (const sec of bucket.drawerSections) {
      drawerSections.push({ ...sec, pluginId, pluginName });
    }
    for (const cmd of bucket.commands) {
      commands.push({ ...cmd, pluginId, pluginName });
    }
    for (const preset of bucket.eqPresets) {
      eqPresets.push({
        ...preset,
        pluginId,
        pluginName,
        fullId: `plugin:${pluginId}:${preset.id}`,
      });
    }
  }

  return { contextMenu, drawerSections, commands, eqPresets };
}

function flushRendererContributionsChanged(): void {
  contribNotifyTimer = null;
  const win = getMainWindow();
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send('plugins:contributions-changed', getAggregatedContributions());
}

function notifyRendererContributionsChanged({
  immediate = false,
}: { immediate?: boolean } = {}): void {
  if (immediate) {
    if (contribNotifyTimer) {
      clearTimeout(contribNotifyTimer);
      contribNotifyTimer = null;
    }
    flushRendererContributionsChanged();
    return;
  }
  if (contribNotifyTimer) return;
  contribNotifyTimer = setTimeout(flushRendererContributionsChanged, 30);
}

function execInRenderer(
  pluginId: string,
  method: string,
  params: Record<string, unknown>,
  { timeoutMs = 5000 }: { timeoutMs?: number } = {}
): Promise<unknown> {
  const win = getMainWindow();
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
    return Promise.reject(new PluginError('UNSUPPORTED', 'Main window is not available'));
  }
  const reqId = `exec-${++hostExecSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRendererExecs.delete(reqId);
      reject(new PluginError('TIMEOUT', `Host action ${method} timed out`));
    }, timeoutMs);
    pendingRendererExecs.set(reqId, { resolve, reject, timer });
    try {
      win.webContents.send('plugins:host-exec', { reqId, pluginId, method, params });
    } catch (err: unknown) {
      pendingRendererExecs.delete(reqId);
      clearTimeout(timer);
      const message = err instanceof Error ? err.message : undefined;
      reject(new PluginError('INTERNAL_ERROR', message || 'Failed to dispatch host action'));
    }
  });
}

export function resolveHostExecResponse(payload: HostExecResponsePayload | null | undefined): void {
  if (!payload || typeof payload.reqId !== 'string') return;
  const pending = pendingRendererExecs.get(payload.reqId);
  if (!pending) return;
  pendingRendererExecs.delete(payload.reqId);
  clearTimeout(pending.timer);
  if (payload.ok) {
    pending.resolve(payload.result);
  } else {
    const err = payload.error || {};
    pending.reject(
      new PluginError(
        (err.code as PluginErrorCode | undefined) || 'INTERNAL_ERROR',
        err.message || 'Host action failed'
      )
    );
  }
}

function toHostTrackSummary(song: unknown): HostTrackSummary | null {
  if (!song || typeof song !== 'object') return null;
  const s = song as Record<string, unknown>;
  if (typeof s.path !== 'string') return null;
  const parsed = parseTrackUri(s.path);
  return {
    uri: s.path,
    source: parsed ? 'plugin' : 'local',
    ...(parsed ? { pluginId: parsed.pluginId, trackId: parsed.trackId } : {}),
    title: (s.title as string) || '',
    artist: (s.artist as string) || 'Unknown',
    album: (s.album as string | null | undefined) ?? null,
    duration: Number.isFinite(s.duration) ? (s.duration as number) : null,
    bitrate: Number.isFinite(s.bitrate) ? (s.bitrate as number) : null,
    sampleRate: Number.isFinite(s.sampleRate) ? (s.sampleRate as number) : null,
    bitsPerSample: Number.isFinite(s.bitsPerSample) ? (s.bitsPerSample as number) : null,
    codec: (s.codec as string | null | undefined) || null,
    artworkUrl: (s.artworkUrl as string | null | undefined) || null,
  };
}

function toHostPlaylist(pl: StoredPlaylist | null | undefined): HostPlaylist | null {
  if (!pl || typeof pl !== 'object') return null;
  return {
    id: pl.id,
    name: pl.name,
    createdAt: pl.createdAt,
    songs: Array.isArray(pl.songs)
      ? pl.songs
          .map(toHostTrackSummary)
          .filter((item): item is HostTrackSummary => item !== null)
      : [],
  };
}

function formatDreamisleSongFromValidatedTrack(
  pluginId: string,
  track: PluginTrack
): DreamislePluginSong {
  const uri = formatTrackUri(pluginId, track.id);
  return {
    path: uri,
    url: formatMediaUrl(pluginId, track.id),
    title: track.title,
    artist: track.artist,
    album: track.album,
    trackNo: track.trackNo,
    discNo: track.discNo,
    year: track.year,
    duration: track.duration,
    bitrate: null,
    sampleRate: null,
    bitsPerSample: null,
    codec: null,
    source: 'plugin',
    pluginId,
    trackId: track.id,
    artworkUrl: track.artworkUrl,
    pluginMeta: track.extra,
  };
}

function resolveTrackInputForPlugin(
  pluginId: string,
  input: unknown
): DreamislePluginSong | Record<string, unknown> | null {
  if (!input) return null;
  const inputObj =
    typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : null;
  const rawUri =
    typeof input === 'string'
      ? input.trim()
      : inputObj
        ? typeof inputObj.uri === 'string'
          ? inputObj.uri.trim()
          : typeof inputObj.path === 'string'
            ? inputObj.path.trim()
            : ''
        : '';

  if (rawUri) {
    const parsed = parseTrackUri(rawUri);
    if (parsed) {
      const snap = trackSnapshots.get(rawUri);
      if (snap) {
        return parsed.pluginId === pluginId
          ? toDreamisleSong(parsed.pluginId, snap)
          : formatDreamisleSongFromValidatedTrack(parsed.pluginId, snap);
      }
      if (parsed.pluginId === pluginId && inputObj && inputObj.title) {
        const converted = toDreamisleSong(parsed.pluginId, { ...inputObj, id: parsed.trackId });
        if (converted) return converted;
      }
      return {
        path: rawUri,
        url: formatMediaUrl(parsed.pluginId, parsed.trackId),
        title: parsed.trackId,
        artist: 'Unknown',
        album: null,
        duration: null,
        source: 'plugin',
        pluginId: parsed.pluginId,
        trackId: parsed.trackId,
      };
    }
    if (!isAllowedSongIdSync(rawUri, getMusicFolders())) return null;
    const cached = store.get('cachedPlaylist');
    const found = Array.isArray(cached)
      ? (cached as Array<Record<string, unknown> | null | undefined>).find(
          (s) => s && s.path === rawUri
        )
      : null;
    return found ? { ...found } : null;
  }

  if (inputObj && inputObj.id && inputObj.title) {
    return toDreamisleSong(pluginId, inputObj);
  }
  return null;
}

async function handlePluginHostRpc(
  pluginId: string,
  method: string,
  params: Record<string, unknown> = {}
): Promise<unknown> {
  const entry = installedPlugins.get(pluginId);
  const pluginName = entry?.manifest?.name || pluginId;

  switch (method) {
    case 'library.getSongs': {
      const cached = store.get('cachedPlaylist');
      return Array.isArray(cached)
        ? cached
            .map(toHostTrackSummary)
            .filter((item): item is HostTrackSummary => item !== null)
        : [];
    }
    case 'library.getStats': {
      const raw = store.get('stats');
      return raw && typeof raw === 'object' ? raw : emptyStats();
    }
    case 'playlists.list': {
      return loadPlaylists()
        .map(toHostPlaylist)
        .filter((item): item is HostPlaylist => item !== null);
    }
    case 'playlists.create': {
      const created = createPlaylist(params?.name);
      notifyRendererPlaylistsChanged();
      return toHostPlaylist(created);
    }
    case 'playlists.rename': {
      const res = renamePlaylist(params?.id, params?.name);
      if (res.ok) notifyRendererPlaylistsChanged();
      return res.ok ? toHostPlaylist(res.playlist) : null;
    }
    case 'playlists.delete': {
      const res = deletePlaylist(params?.id);
      if (res.ok) notifyRendererPlaylistsChanged();
      return res.ok;
    }
    case 'playlists.addSong': {
      const song = resolveTrackInputForPlugin(pluginId, params?.track);
      if (!song) {
        throw new PluginError('INVALID_CONFIG', 'Track is invalid or outside allowed library');
      }
      const res = addSongToPlaylist(params?.playlistId, song);
      if (res.ok && !res.duplicate) notifyRendererPlaylistsChanged();
      return { ok: res.ok, duplicate: res.duplicate };
    }
    case 'playlists.removeSong': {
      const res = removeSongFromPlaylist(params?.playlistId, params?.uri);
      if (res.ok) notifyRendererPlaylistsChanged();
      return res.ok;
    }
    case 'ui.toast': {
      const msg = typeof params?.message === 'string' ? params.message.trim().slice(0, 240) : '';
      if (!msg) return true;
      const win = getMainWindow();
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('plugins:ui-toast', { pluginId, pluginName, message: msg });
      }
      return true;
    }
    case 'ui.showDetail': {
      const panel = validateDetailPanel(params);
      if (!panel) {
        throw new PluginError('INVALID_CONFIG', 'Invalid detail panel payload');
      }
      const enrichedBlocks = panel.blocks.map((block) => {
        if (block.type !== 'tracks') return block;
        return {
          ...block,
          tracks: block.tracks
            .map((tr) => toDreamisleSong(pluginId, tr))
            .filter((s): s is DreamislePluginSong => s !== null),
        };
      });
      const win = getMainWindow();
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('plugins:ui-detail', {
          pluginId,
          pluginName,
          panel: { ...panel, blocks: enrichedBlocks },
        });
      }
      return true;
    }
    case 'ui.setContextMenuItems': {
      const bucket = getOrCreateContribBucket(pluginId);
      const rawItems = Array.isArray(params?.items) ? params.items : [];
      const seen = new Set<string>();
      const next: ContextMenuItem[] = [];
      for (const raw of rawItems) {
        if (next.length >= 24) break;
        const item = validateContextMenuItem(raw);
        if (item && !seen.has(item.id)) {
          seen.add(item.id);
          next.push(item);
        }
      }
      bucket.contextMenu = next;
      notifyRendererContributionsChanged();
      return true;
    }
    case 'ui.setDrawerSections': {
      const bucket = getOrCreateContribBucket(pluginId);
      const rawSecs = Array.isArray(params?.sections) ? params.sections : [];
      const seen = new Set<string>();
      const next: DrawerSection[] = [];
      for (const raw of rawSecs) {
        if (next.length >= 8) break;
        const sec = validateDrawerSection(raw);
        if (sec && !seen.has(sec.id)) {
          seen.add(sec.id);
          next.push(sec);
        }
      }
      bucket.drawerSections = next;
      notifyRendererContributionsChanged();
      return true;
    }
    case 'ui.setCommands': {
      const bucket = getOrCreateContribBucket(pluginId);
      const rawCmds = Array.isArray(params?.commands) ? params.commands : [];
      const seen = new Set<string>();
      const next: PluginCommand[] = [];
      for (const raw of rawCmds) {
        if (next.length >= 24) break;
        const cmd = validateCommand(raw);
        if (cmd && !seen.has(cmd.id)) {
          seen.add(cmd.id);
          next.push(cmd);
        }
      }
      bucket.commands = next;
      notifyRendererContributionsChanged();
      return true;
    }
    case 'ui.setEqPresets': {
      const bucket = getOrCreateContribBucket(pluginId);
      const rawPresets = Array.isArray(params?.presets) ? params.presets : [];
      const seen = new Set<string>();
      const next: PluginEqPreset[] = [];
      for (const raw of rawPresets) {
        if (next.length >= 32) break;
        const preset = validateEqPreset(raw);
        if (preset && !seen.has(preset.id)) {
          seen.add(preset.id);
          next.push(preset);
        }
      }
      bucket.eqPresets = next;
      notifyRendererContributionsChanged();
      return true;
    }
    case 'player.getLyricState': {
      return { ...latestLyricState };
    }
    case 'player.getCoverPng': {
      return resolveCurrentCoverPng(pluginId);
    }
    case 'player.getState':
    case 'player.play':
    case 'player.pause':
    case 'player.toggle':
    case 'player.next':
    case 'player.prev':
    case 'queue.get':
    case 'queue.clear': {
      return execInRenderer(pluginId, method, {});
    }
    case 'player.seek': {
      const seconds = Number(params?.seconds);
      if (!Number.isFinite(seconds) || seconds < 0) {
        throw new PluginError('INVALID_CONFIG', 'seek seconds must be a non-negative number');
      }
      return execInRenderer(pluginId, method, { seconds });
    }
    case 'player.setVolume': {
      const volume = Number(params?.volume);
      if (!Number.isFinite(volume)) {
        throw new PluginError('INVALID_CONFIG', 'volume must be a number in [0, 1]');
      }
      return execInRenderer(pluginId, method, { volume: Math.min(1, Math.max(0, volume)) });
    }
    case 'player.setPlayMode': {
      const mode = String(params?.mode || '');
      if (!(PLAY_MODES as readonly string[]).includes(mode)) {
        throw new PluginError(
          'INVALID_CONFIG',
          `playMode must be one of: ${PLAY_MODES.join(', ')}`
        );
      }
      return execInRenderer(pluginId, method, { mode });
    }
    case 'queue.playTracks': {
      const rawTracks = Array.isArray(params?.tracks) ? params.tracks.slice(0, 500) : [];
      const tracks = rawTracks
        .map((tr) => resolveTrackInputForPlugin(pluginId, tr))
        .filter((item): item is DreamislePluginSong | Record<string, unknown> => item !== null);
      if (tracks.length === 0) {
        throw new PluginError('INVALID_CONFIG', 'playTracks requires at least one valid track');
      }
      const startIndex = Number.isInteger(params?.startIndex)
        ? Math.max(0, Math.min(tracks.length - 1, params.startIndex as number))
        : 0;
      const queueId =
        typeof params?.queueId === 'string' && params.queueId.trim()
          ? params.queueId.trim().slice(0, 128)
          : undefined;
      const queueTitle =
        typeof params?.queueTitle === 'string' && params.queueTitle.trim()
          ? params.queueTitle.trim().slice(0, 160)
          : undefined;
      return execInRenderer(pluginId, method, { tracks, startIndex, queueId, queueTitle });
    }
    case 'queue.playTrack':
    case 'queue.insertNext': {
      const track = resolveTrackInputForPlugin(pluginId, params?.track);
      if (!track) {
        throw new PluginError('INVALID_CONFIG', 'Invalid or unauthorized track');
      }
      return execInRenderer(pluginId, method, { track });
    }
    case 'queue.append': {
      const rawTracks = Array.isArray(params?.tracks) ? params.tracks.slice(0, 500) : [];
      const tracks = rawTracks
        .map((tr) => resolveTrackInputForPlugin(pluginId, tr))
        .filter((item): item is DreamislePluginSong | Record<string, unknown> => item !== null);
      if (tracks.length === 0) return 0;
      return execInRenderer(pluginId, method, { tracks });
    }
    case 'queue.remove': {
      return execInRenderer(pluginId, method, { target: params?.target });
    }
    default:
      throw new PluginError('UNSUPPORTED', `Unknown host RPC: ${method}`);
  }
}

export function notifyRendererStreamError(songUri: string, err: unknown): void {
  const win = getMainWindow();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('plugins:stream-error', {
      songUri,
      error: serializePluginError(err),
    });
  }
}

// 在线流解析成功后回推 SDK 标准的 StreamSource 音质规格（码率单位与本地曲库一致，均为 bps）
export function notifyRendererStreamMeta(
  songUri: string,
  stream: StreamSource | Record<string, unknown> | null | undefined
): void {
  if (!songUri || !stream || typeof stream !== 'object') return;
  const rawBitrate = Number(stream.bitrate);
  const bitrate = Number.isFinite(rawBitrate) && rawBitrate > 0 ? Math.round(rawBitrate) : null;
  const rawSr = Number(stream.sampleRate);
  const sampleRate = Number.isFinite(rawSr) && rawSr > 0 ? Math.round(rawSr) : null;
  const rawBits = Number(stream.bitsPerSample);
  const bitsPerSample = Number.isFinite(rawBits) && rawBits > 0 ? Math.round(rawBits) : null;
  const codec =
    typeof stream.codec === 'string' && stream.codec.trim()
      ? stream.codec.trim().slice(0, 64)
      : null;
  if (!bitrate && !sampleRate && !bitsPerSample && !codec) return;

  const win = getMainWindow();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('plugins:stream-meta', {
      songUri,
      meta: { bitrate, sampleRate, bitsPerSample, codec },
    });
  }
}

function setTrackSnapshot(songUri: string, pluginTrack: PluginTrack): void {
  if (!songUri || !pluginTrack) return;
  trackSnapshots.delete(songUri);
  trackSnapshots.set(songUri, pluginTrack);
  if (trackSnapshots.size > MAX_TRACK_SNAPSHOTS) {
    const oldest = trackSnapshots.keys().next().value;
    if (oldest !== undefined) trackSnapshots.delete(oldest);
  }
}

export function registerSongSnapshots(songs: unknown): void {
  if (!Array.isArray(songs)) return;
  for (const rawSong of songs) {
    if (!rawSong || typeof rawSong !== 'object') continue;
    const song = rawSong as Record<string, unknown>;
    if (typeof song.path !== 'string') continue;
    const parsed = parseTrackUri(song.path);
    if (!parsed) continue;
    const track = validateTrack({
      id: song.trackId || parsed.trackId,
      title: song.title || parsed.trackId,
      artist: song.artist || 'Unknown',
      album: song.album || null,
      duration: song.duration ?? null,
      trackNo: song.trackNo ?? null,
      discNo: song.discNo ?? null,
      year: song.year ?? null,
      artworkUrl: song.artworkUrl || null,
      extra: song.pluginMeta,
    });
    if (track) setTrackSnapshot(song.path, track);
  }
}

export function toDreamisleSong(pluginId: string, rawTrack: unknown): DreamislePluginSong | null {
  const track = validateTrack(rawTrack);
  if (!track) return null;
  const uri = formatTrackUri(pluginId, track.id);
  setTrackSnapshot(uri, track);
  return {
    path: uri,
    url: formatMediaUrl(pluginId, track.id),
    title: track.title,
    artist: track.artist,
    album: track.album,
    trackNo: track.trackNo,
    discNo: track.discNo,
    year: track.year,
    duration: track.duration,
    bitrate: null,
    sampleRate: null,
    bitsPerSample: null,
    codec: null,
    source: 'plugin',
    pluginId,
    trackId: track.id,
    artworkUrl: track.artworkUrl,
    pluginMeta: track.extra,
  };
}

function resolveEffectiveConfigSync(manifest: PluginManifest): Record<string, unknown> {
  const stored = getPluginStoredConfig(manifest.id);
  const out: Record<string, unknown> = {};
  for (const field of manifest.configSchema || []) {
    if (field.secret) continue;
    if (Object.hasOwn(stored, field.key)) out[field.key] = stored[field.key];
    else if (field.default !== undefined) out[field.key] = field.default;
  }
  return out;
}

async function resolveFullConfigForWorker(
  manifest: PluginManifest
): Promise<Record<string, unknown>> {
  const base = resolveEffectiveConfigSync(manifest);
  const storage = getStorageFor(manifest.id);
  for (const field of manifest.configSchema || []) {
    if (!field.secret) continue;
    const val = await storage.getConfigSecret(field.key);
    if (val !== null) base[field.key] = val;
    else if (field.default !== undefined) base[field.key] = field.default;
  }
  return base;
}

export async function getPluginConfigForUi(pluginId: string): Promise<PluginUiConfigResult> {
  await ensurePluginsScanned();
  const entry = installedPlugins.get(pluginId);
  if (!entry?.manifest) return { values: {}, secretSet: {} };
  const values = resolveEffectiveConfigSync(entry.manifest);
  const secretSet: Record<string, boolean> = {};
  const storage = getStorageFor(pluginId);
  for (const field of entry.manifest.configSchema || []) {
    if (!field.secret) continue;
    const existing = await storage.getConfigSecret(field.key);
    secretSet[field.key] = existing !== null && existing.length > 0;
  }
  return { values, secretSet };
}

export async function savePluginConfigFromUi(
  pluginId: string,
  incoming: unknown
): Promise<PluginUiConfigResult> {
  await ensurePluginsScanned();
  const entry = installedPlugins.get(pluginId);
  if (!entry?.manifest) throw new Error('Plugin not found');

  const raw: Record<string, unknown> =
    incoming && typeof incoming === 'object' ? (incoming as Record<string, unknown>) : {};
  const nextPlain: Record<string, unknown> = { ...getPluginStoredConfig(pluginId) };
  const storage = getStorageFor(pluginId);
  const secretOps: SecretConfigOp[] = [];

  for (const field of entry.manifest.configSchema || []) {
    const hasIncoming = Object.hasOwn(raw, field.key);
    const val = hasIncoming ? raw[field.key] : undefined;

    if (field.secret) {
      if (hasIncoming) {
        if (val === null) {
          if (field.required) {
            throw new PluginError('INVALID_CONFIG', `Field "${field.label}" is required`);
          }
          secretOps.push({ type: 'delete', key: field.key });
        } else if (typeof val === 'string' && val.length > 0) {
          secretOps.push({ type: 'set', key: field.key, value: val });
        } else if (val === '' && field.required) {
          const existing = await storage.getConfigSecret(field.key);
          if ((!existing || existing.length === 0) && field.default === undefined) {
            throw new PluginError('INVALID_CONFIG', `Field "${field.label}" is required`);
          }
        }
      } else if (field.required) {
        const existing = await storage.getConfigSecret(field.key);
        if ((!existing || existing.length === 0) && field.default === undefined) {
          throw new PluginError('INVALID_CONFIG', `Field "${field.label}" is required`);
        }
      }
      continue;
    }

    if (hasIncoming) {
      if (field.type === 'boolean') {
        nextPlain[field.key] = Boolean(val);
      } else if (field.type === 'number') {
        if (val === '' || val === null || val === undefined) {
          if (field.required) {
            throw new PluginError('INVALID_CONFIG', `Field "${field.label}" is required`);
          }
          delete nextPlain[field.key];
        } else {
          const n = Number(val);
          if (!Number.isFinite(n)) {
            throw new PluginError(
              'INVALID_CONFIG',
              `Field "${field.label}" must be a valid number`
            );
          }
          if (typeof field.min === 'number' && Number.isFinite(field.min) && n < field.min) {
            throw new PluginError(
              'INVALID_CONFIG',
              `Field "${field.label}" must be >= ${field.min}`
            );
          }
          if (typeof field.max === 'number' && Number.isFinite(field.max) && n > field.max) {
            throw new PluginError(
              'INVALID_CONFIG',
              `Field "${field.label}" must be <= ${field.max}`
            );
          }
          nextPlain[field.key] = n;
        }
      } else if (field.type === 'select') {
        if (
          typeof val !== 'string' ||
          !Array.isArray(field.options) ||
          !field.options.some((o) => o.value === val)
        ) {
          throw new PluginError('INVALID_CONFIG', `Invalid option for field "${field.label}"`);
        }
        nextPlain[field.key] = val;
      } else {
        if (typeof val !== 'string') {
          throw new PluginError('INVALID_CONFIG', `Field "${field.label}" must be a string`);
        }
        if (field.required && val.trim().length === 0) {
          throw new PluginError('INVALID_CONFIG', `Field "${field.label}" is required`);
        }
        nextPlain[field.key] = val;
      }
    } else if (field.required) {
      const currentVal = Object.hasOwn(nextPlain, field.key) ? nextPlain[field.key] : field.default;
      if (field.type === 'number') {
        if (!Number.isFinite(currentVal)) {
          throw new PluginError('INVALID_CONFIG', `Field "${field.label}" is required`);
        }
      } else if (field.type !== 'boolean') {
        if (typeof currentVal !== 'string' || currentVal.trim().length === 0) {
          throw new PluginError('INVALID_CONFIG', `Field "${field.label}" is required`);
        }
      }
    }
  }

  for (const op of secretOps) {
    if (op.type === 'delete') await storage.deleteConfigSecret(op.key);
    else if (op.type === 'set') await storage.setConfigSecret(op.key, op.value);
  }
  setPluginStoredConfig(pluginId, nextPlain);

  // 配置变更可能影响音质/接口地址/代理参数，清理该插件的流缓存与本地音频预载缓存
  const prefix = `${pluginId}:`;
  for (const key of streamCache.keys()) {
    if (key.startsWith(prefix)) streamCache.delete(key);
  }
  mediaCacheHooks.invalidatePlugin?.(pluginId);

  const proc = pluginProcesses.get(pluginId);
  if (proc && (proc.status === 'running' || proc.status === 'starting')) {
    const full = await resolveFullConfigForWorker(entry.manifest);
    proc.pushConfig(full);
  }
  return getPluginConfigForUi(pluginId);
}

async function startPluginWorkerUnlocked(pluginId: string): Promise<PluginProcess> {
  if (disposing) {
    throw new PluginError('UNSUPPORTED', 'Application is shutting down');
  }
  const entry = installedPlugins.get(pluginId);
  if (!entry || entry.invalid || !entry.manifest) {
    throw new PluginError('INVALID_CONFIG', `Plugin "${pluginId}" is invalid or not installed`);
  }
  if (!getPluginEnabledIds().includes(pluginId)) {
    throw new PluginError('UNSUPPORTED', `Plugin "${pluginId}" is disabled`);
  }

  const existing = pluginProcesses.get(pluginId);
  if (existing && existing.status === 'running' && existing.child) {
    return existing;
  }
  if (existing) {
    await existing.stop().catch(() => {});
    if (pluginProcesses.get(pluginId) === existing) {
      pluginProcesses.delete(pluginId);
    }
  }

  const initialConfig = await resolveFullConfigForWorker(entry.manifest);
  // 等待配置期间若应用退出或插件被禁用/卸载，直接放弃派生
  if (disposing || !getPluginEnabledIds().includes(pluginId) || !installedPlugins.has(pluginId)) {
    throw new PluginError('UNSUPPORTED', `Plugin "${pluginId}" was disabled`);
  }

  seedStaticContributions(pluginId, entry.manifest);

  let latestConfig = initialConfig;
  const proc = new PluginProcess({
    manifest: entry.manifest,
    entryPath: entry.entryPath,
    storage: getStorageFor(pluginId),
    getConfig: () => latestConfig,
    getLocale: () => getLanguage(),
    onHostRpc: handlePluginHostRpc,
    onStatusChange: (id, status) => {
      if (status === 'running') {
        notifyRendererContributionsChanged();
      } else if (status === 'stopped' || status === 'crashed') {
        clearPluginContributions(id);
      }
      notifyRendererPluginsChanged();
    },
  });
  const origPush = proc.pushConfig.bind(proc);
  proc.pushConfig = (cfg: Record<string, unknown>) => {
    latestConfig = cfg;
    origPush(cfg);
  };

  // 双重保险：确保不会覆盖掉任何仍存活的旧进程实例
  const stale = pluginProcesses.get(pluginId);
  if (stale && stale !== proc) {
    stale.killNow('stopped', null);
  }
  pluginProcesses.set(pluginId, proc);
  await proc.start();
  return proc;
}

function startPluginWorker(pluginId: string): Promise<PluginProcess> {
  // 单飞去重：若队尾已有在途启动/重启任务，直接复用同一 Promise，绝不重复 fork
  const inflight = startingWorkers.get(pluginId);
  if (inflight) {
    return inflight;
  }
  const existing = pluginProcesses.get(pluginId);
  if (
    existing &&
    existing.status === 'running' &&
    existing.child &&
    !pluginLifecycleOps.has(pluginId)
  ) {
    return Promise.resolve(existing);
  }

  const job = runPluginLifecycleOp(pluginId, () => startPluginWorkerUnlocked(pluginId)).finally(
    () => {
      if (startingWorkers.get(pluginId) === job) {
        startingWorkers.delete(pluginId);
      }
    }
  );
  startingWorkers.set(pluginId, job);
  return job;
}

async function stopPluginWorkerUnlocked(pluginId: string): Promise<void> {
  const proc = pluginProcesses.get(pluginId);
  if (proc) {
    await proc.stop().catch(() => {});
    if (pluginProcesses.get(pluginId) === proc) {
      pluginProcesses.delete(pluginId);
    }
  }
  clearPluginContributions(pluginId);
  // 清理该插件的流缓存与本地音频预载缓存
  const prefix = `${pluginId}:`;
  for (const key of streamCache.keys()) {
    if (key.startsWith(prefix)) streamCache.delete(key);
  }
  mediaCacheHooks.invalidatePlugin?.(pluginId);
}

function stopPluginWorker(pluginId: string): Promise<void> {
  // 新排队的停止操作会使此前在途的启动/重启引用失效，确保后续再启用/重启必须排在本次停止之后
  startingWorkers.delete(pluginId);
  restartingWorkers.delete(pluginId);
  return runPluginLifecycleOp(pluginId, () => stopPluginWorkerUnlocked(pluginId));
}

// 仅扫描插件目录的 manifest（纯轻量本地 JSON 读取，不派生子进程），
// 供启动早期的 plugins:list / getConfig 等 IPC 避免拿到未扫描前的空列表。
export async function ensurePluginsScanned(): Promise<void> {
  if (scannedOnce) return;
  if (!scanPluginsPromise) {
    scanPluginsPromise = scanInstalledPlugins()
      .then((scanned) => {
        installedPlugins.clear();
        for (const item of scanned) {
          installedPlugins.set(item.id, item);
        }
        scannedOnce = true;
      })
      .finally(() => {
        scanPluginsPromise = null;
      });
  }
  await scanPluginsPromise;
}

export async function initPlugins(): Promise<void> {
  if (initialized) return;
  if (!initPluginsPromise) {
    initPluginsPromise = (async () => {
      await ensurePluginsScanned();
      // 先把扫描到的清单同步给渲染进程，再并发拉起已启用插件子进程，避免抽屉/设置页首屏闪烁空列表
      notifyRendererPluginsChanged({ immediate: true });
      const enabledSet = new Set(getPluginEnabledIds());
      await Promise.all(
        [...installedPlugins.values()]
          .filter((p) => !p.invalid && enabledSet.has(p.id))
          .map((p) => startPluginWorker(p.id).catch(() => {}))
      );
      initialized = true;
      notifyRendererPluginsChanged({ immediate: true });
    })().finally(() => {
      initPluginsPromise = null;
    });
  }
  await initPluginsPromise;
}

export async function refreshInstalledPlugins({
  startEnabled = false,
}: { startEnabled?: boolean } = {}): Promise<PluginRuntimeSummary[]> {
  const scanned = await scanInstalledPlugins();
  installedPlugins.clear();
  for (const item of scanned) {
    installedPlugins.set(item.id, item);
  }
  scannedOnce = true;

  // 清理已从磁盘移除或已失效的孤儿插件进程
  const orphanIds: string[] = [];
  for (const [id] of pluginProcesses) {
    const entry = installedPlugins.get(id);
    if (!entry || entry.invalid) {
      orphanIds.push(id);
    }
  }
  if (orphanIds.length > 0) {
    await Promise.allSettled(orphanIds.map((id) => stopPluginWorker(id)));
  }

  if (startEnabled) {
    const enabledSet = new Set(getPluginEnabledIds());
    await Promise.all(
      [...installedPlugins.values()]
        .filter((p) => !p.invalid && enabledSet.has(p.id))
        .map((p) => startPluginWorker(p.id).catch(() => {}))
    );
  }

  notifyRendererPluginsChanged({ immediate: true });
  return listPluginSummaries();
}

export async function listPluginSummariesAsync(): Promise<PluginRuntimeSummary[]> {
  await ensurePluginsScanned();
  return listPluginSummaries();
}

export function listPluginSummaries(): PluginRuntimeSummary[] {
  const enabledSet = new Set(getPluginEnabledIds());
  return [...installedPlugins.values()].map((entry) => {
    const proc = pluginProcesses.get(entry.id);
    const enabled = !entry.invalid && enabledSet.has(entry.id);
    return {
      id: entry.id,
      dir: entry.dir,
      invalid: entry.invalid,
      errors: entry.errors || [],
      manifest: entry.manifest,
      enabled,
      status: entry.invalid ? 'invalid' : proc ? proc.status : 'stopped',
      lastError: entry.invalid ? (entry.errors || []).join('；') : proc?.lastError || null,
      authMeta: (proc?.authMeta as Record<string, unknown> | undefined) || {
        supported: Boolean(entry.manifest?.capabilities?.includes('auth')),
      },
    };
  });
}

export function getPluginEntry(pluginId: string): ScannedPluginEntry | null {
  return installedPlugins.get(pluginId) || null;
}

export function getRunningProcess(pluginId: string): PluginProcess | null {
  const proc = pluginProcesses.get(pluginId);
  return proc && proc.status === 'running' ? proc : null;
}

export function isPluginEnabledAndInstalled(pluginId: string): boolean {
  const entry = installedPlugins.get(pluginId);
  if (!entry || entry.invalid) return false;
  return getPluginEnabledIds().includes(pluginId);
}

export async function setPluginEnabled(
  pluginId: string,
  enabled: boolean
): Promise<PluginRuntimeSummary[]> {
  await ensurePluginsScanned();
  const entry = installedPlugins.get(pluginId);
  if (!entry || entry.invalid) {
    throw new Error(`插件不可用：${pluginId}`);
  }
  if (enabled) {
    const job = runPluginLifecycleOp(pluginId, async () => {
      setPluginEnabledId(pluginId, true);
      return startPluginWorkerUnlocked(pluginId);
    }).finally(() => {
      if (startingWorkers.get(pluginId) === job) {
        startingWorkers.delete(pluginId);
      }
    });
    startingWorkers.set(pluginId, job);
    await job;
  } else {
    startingWorkers.delete(pluginId);
    restartingWorkers.delete(pluginId);
    await runPluginLifecycleOp(pluginId, async () => {
      setPluginEnabledId(pluginId, false);
      await stopPluginWorkerUnlocked(pluginId);
    });
  }
  notifyRendererPluginsChanged({ immediate: true });
  return listPluginSummaries();
}

export async function restartPlugin(pluginId: string): Promise<PluginRuntimeSummary[]> {
  await ensurePluginsScanned();
  const entry = installedPlugins.get(pluginId);
  if (!entry || entry.invalid) throw new Error(`插件不可用：${pluginId}`);

  // 合并并发重启请求：同一插件正在重启时直接复用在途任务，不再排队重复启停
  const inflightRestart = restartingWorkers.get(pluginId);
  if (inflightRestart) {
    await inflightRestart;
    return listPluginSummaries();
  }

  const job = runPluginLifecycleOp(pluginId, async () => {
    await stopPluginWorkerUnlocked(pluginId);
    setPluginEnabledId(pluginId, true);
    return startPluginWorkerUnlocked(pluginId);
  }).finally(() => {
    if (startingWorkers.get(pluginId) === job) {
      startingWorkers.delete(pluginId);
    }
    if (restartingWorkers.get(pluginId) === job) {
      restartingWorkers.delete(pluginId);
    }
  });
  startingWorkers.set(pluginId, job);
  restartingWorkers.set(pluginId, job);
  await job;
  notifyRendererPluginsChanged({ immediate: true });
  return listPluginSummaries();
}

async function installPluginFromValidatedSource(
  manifestId: string,
  sourceDir: string
): Promise<PluginInstallResult> {
  startingWorkers.delete(manifestId);
  restartingWorkers.delete(manifestId);

  const installed = await runPluginLifecycleOp(manifestId, async () => {
    const wasInstalled = installedPlugins.has(manifestId);
    const wasEnabled = getPluginEnabledIds().includes(manifestId);
    await stopPluginWorkerUnlocked(manifestId);
    const result = await installPluginFromFolder(sourceDir);
    await refreshInstalledPlugins({ startEnabled: false });
    // 新安装默认启用；覆盖升级严格保持原先启停状态
    if (!wasInstalled || wasEnabled) {
      setPluginEnabledId(result.id, true);
      await startPluginWorkerUnlocked(result.id).catch(() => {});
    }
    return result;
  });

  notifyRendererPluginsChanged({ immediate: true });
  return { installed: installed.manifest, plugins: listPluginSummaries() };
}

export async function installPluginFolder(folderPath: string): Promise<PluginInstallResult> {
  await ensurePluginsScanned();
  const preview = await readValidatedPluginDir(folderPath);
  if (!preview.ok) {
    throw new Error(preview.errors.join('；'));
  }
  return installPluginFromValidatedSource(preview.manifest.id, folderPath);
}

export async function installPluginZip(zipPath: string): Promise<PluginInstallResult> {
  await ensurePluginsScanned();
  const staged = await stagePluginFromZip(zipPath);
  try {
    return await installPluginFromValidatedSource(staged.manifest.id, staged.candidateDir);
  } finally {
    await staged.cleanup();
  }
}

export async function uninstallPlugin(pluginId: string): Promise<PluginRuntimeSummary[]> {
  await ensurePluginsScanned();
  startingWorkers.delete(pluginId);
  restartingWorkers.delete(pluginId);
  await runPluginLifecycleOp(pluginId, async () => {
    const existing = installedPlugins.get(pluginId);
    await stopPluginWorkerUnlocked(pluginId);
    pluginStorages.delete(pluginId);
    clearPluginStoredState(pluginId);
    await uninstallPluginFiles(pluginId, {
      clearData: true,
      actualDir: existing?.dir || null,
    });
    await refreshInstalledPlugins({ startEnabled: false });
  });
  return listPluginSummaries();
}

export function getPluginLogs(pluginId: string): PluginLogItem[] {
  const proc = pluginProcesses.get(pluginId);
  return proc ? [...proc.logs] : [];
}

export function pushLocaleToPlugins(locale: string): void {
  for (const proc of pluginProcesses.values()) {
    proc.pushLocale(locale);
  }
}

// ── 音源与元数据调度 ──

async function requireRunningPlugin(
  pluginId: string,
  capability: PluginCapability | null = null
): Promise<{
  entry: Extract<ScannedPluginEntry, { invalid: false }>;
  proc: PluginProcess;
}> {
  if (!initialized) {
    await initPlugins().catch(() => {});
  }
  const entry = installedPlugins.get(pluginId);
  if (!entry || entry.invalid) {
    throw new PluginError('NOT_FOUND', `插件 "${pluginId}" 未安装`);
  }
  if (!getPluginEnabledIds().includes(pluginId)) {
    throw new PluginError('UNSUPPORTED', `插件 "${entry.manifest.name}" 未启用`);
  }
  if (capability && !entry.manifest.capabilities.includes(capability)) {
    throw new PluginError('UNSUPPORTED', `插件 "${entry.manifest.name}" 不支持 ${capability}`);
  }
  // 若该插件正处于启动/重启中，直接复用同一单飞 Promise，不向正在停机的旧进程发 RPC，也不二次派生
  const inflightStart = startingWorkers.get(pluginId);
  if (inflightStart) {
    const proc = await inflightStart;
    return { entry, proc };
  }
  let proc = pluginProcesses.get(pluginId);
  if (proc && proc.status === 'running' && proc.child && !pluginLifecycleOps.has(pluginId)) {
    return { entry, proc };
  }
  // 已崩溃的插件不因后台封面/账号探测自动循环重启，需用户显式点击「重启」
  if (proc && proc.status === 'crashed') {
    throw new PluginError(
      'INTERNAL_ERROR',
      proc.lastError || `插件 "${entry.manifest.name}" 已崩溃`
    );
  }
  proc = await startPluginWorker(pluginId);
  return { entry, proc };
}

export async function resolvePluginStream(
  pluginId: string,
  trackId: string,
  {
    quality,
    forceRefresh = false,
  }: { quality?: AudioQuality; forceRefresh?: boolean } = {}
): Promise<ResolvedStreamRecord> {
  const targetQuality: AudioQuality = quality || 'lossless';
  const cacheKey = `${pluginId}:${trackId}:${quality || 'default'}`;
  const now = Date.now();

  if (!forceRefresh) {
    const cached = streamCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt - STREAM_REFRESH_MARGIN_MS > now) {
        streamCache.delete(cacheKey);
        streamCache.set(cacheKey, cached);
        return cached;
      }
      streamCache.delete(cacheKey);
    }
  }

  const { entry, proc } = await requireRunningPlugin(pluginId, 'music-source');
  const uri = formatTrackUri(pluginId, trackId);
  const track: PluginTrack = trackSnapshots.get(uri) || {
    id: trackId,
    title: trackId,
    artist: 'Unknown',
  };
  const stream = (await proc.invoke(
    'source.resolveStream',
    { track, quality: targetQuality },
    { timeoutMs: 12000 }
  )) as StreamSource;

  // 校验返回的音频流 URL 同样符合插件网络权限与防 SSRF 约束
  assertUrlAllowed(stream.url, entry.manifest.permissions);

  const expiresAt = stream.expiresAt || now + DEFAULT_STREAM_TTL_MS;
  const record: ResolvedStreamRecord = {
    stream,
    permissions: entry.manifest.permissions,
    expiresAt,
  };
  streamCache.delete(cacheKey);
  streamCache.set(cacheKey, record);
  if (streamCache.size > MAX_STREAM_CACHE) {
    const oldest = streamCache.keys().next().value;
    if (oldest !== undefined) streamCache.delete(oldest);
  }
  return record;
}

export function invalidatePluginStream(
  pluginId: string,
  trackId: string,
  quality?: AudioQuality | string
): void {
  streamCache.delete(`${pluginId}:${trackId}:${quality || 'default'}`);
}

async function downloadCoverWithRetry(
  url: string,
  permissions: PluginPermissions,
  headers: Record<string, string> | undefined = undefined
): Promise<DownloadedCoverBuffer | null> {
  return runWithCoverSlot(async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await scopedFetch(url, permissions, {
          headers,
          timeoutMs: COVER_DOWNLOAD_TIMEOUT_MS,
        });
        if (!res.ok) {
          try {
            res.body?.cancel?.();
          } catch {}
          if (attempt === 0 && res.status >= 500) continue;
          return null;
        }
        const buffer = await readResponseBufferWithLimit(
          res,
          MAX_COVER_DOWNLOAD_BYTES,
          'Cover image exceeded 15MB limit',
          { timeoutMs: COVER_DOWNLOAD_TIMEOUT_MS, idleTimeoutMs: COVER_DOWNLOAD_TIMEOUT_MS }
        );
        if (!buffer.byteLength) return null;
        return {
          buffer,
          format: res.headers.get('content-type') || 'image/jpeg',
        };
      } catch (err: unknown) {
        if (err instanceof PluginError && err.message.includes('exceeded')) return null;
        if (attempt === 0) continue;
        return null;
      }
    }
    return null;
  });
}

export async function fetchPluginCoverBuffer(
  songUri: string
): Promise<DownloadedCoverBuffer | null> {
  const parsed = parseTrackUri(songUri);
  if (!parsed) return null;

  const existingInflight = coverCacheInflight.get(songUri);
  if (existingInflight) return existingInflight;

  const job = (async (): Promise<DownloadedCoverBuffer | null> => {
    try {
      const { entry, proc } = await requireRunningPlugin(parsed.pluginId, 'music-source');
      const track: PluginTrack = trackSnapshots.get(songUri) || {
        id: parsed.trackId,
        title: parsed.trackId,
        artist: 'Unknown',
      };

      let coverSource: CoverSource | null = null;
      try {
        coverSource = (await proc.invoke(
          'source.getCover',
          { track },
          { timeoutMs: 8000 }
        )) as CoverSource | null;
      } catch {}
      if (!coverSource && track.artworkUrl) {
        coverSource = { url: track.artworkUrl };
      }
      if (!coverSource?.url) return null;

      return await downloadCoverWithRetry(
        coverSource.url,
        entry.manifest.permissions,
        coverSource.headers
      );
    } catch {
      return null;
    } finally {
      coverCacheInflight.delete(songUri);
    }
  })();

  coverCacheInflight.set(songUri, job);
  return job;
}

export async function fetchPluginArtworkBuffer(
  pluginId: string,
  artworkUrl: string
): Promise<DownloadedCoverBuffer | null> {
  if (typeof pluginId !== 'string' || typeof artworkUrl !== 'string' || !artworkUrl) return null;
  const inflightKey = `art|${pluginId}|${artworkUrl}`;
  const existingInflight = coverCacheInflight.get(inflightKey);
  if (existingInflight) return existingInflight;

  const job = (async (): Promise<DownloadedCoverBuffer | null> => {
    try {
      // 仅需 manifest 权限白名单，不必阻塞等待所有插件子进程启动完毕
      await ensurePluginsScanned().catch(() => {});
      const entry = installedPlugins.get(pluginId);
      if (!entry || entry.invalid || !getPluginEnabledIds().includes(pluginId)) return null;
      return await downloadCoverWithRetry(artworkUrl, entry.manifest.permissions);
    } catch {
      return null;
    } finally {
      coverCacheInflight.delete(inflightKey);
    }
  })();

  coverCacheInflight.set(inflightKey, job);
  return job;
}

export function hasEnabledMusicSourcePlugin(): boolean {
  for (const pluginId of getPluginEnabledIds()) {
    const entry = installedPlugins.get(pluginId);
    if (!entry || entry.invalid || !entry.manifest.capabilities.includes('music-source')) continue;
    if (getRunningProcess(pluginId)) return true;
  }
  return false;
}

// 本地无内嵌封面曲目兜底：向已启用的 music-source 插件询问 source.matchCover（是否启用由插件自身配置控制）
export async function matchOnlineCoverForLocalTrack(
  songMeta: SongMetaQueryInput | null | undefined
): Promise<DownloadedCoverBuffer | null> {
  if (!songMeta?.title) return null;
  if (initPluginsPromise) await initPluginsPromise.catch(() => {});
  else await ensurePluginsScanned().catch(() => {});

  const query = {
    title: songMeta.title,
    artist: songMeta.artist || '',
    album: songMeta.album || null,
    duration: songMeta.duration ?? null,
  };

  for (const pluginId of getPluginEnabledIds()) {
    const entry = installedPlugins.get(pluginId);
    if (!entry || entry.invalid || !entry.manifest.capabilities.includes('music-source')) continue;
    let proc = getRunningProcess(pluginId);
    const inflightStart = startingWorkers.get(pluginId);
    if (!proc && inflightStart) {
      proc = await inflightStart.catch(() => null);
    }
    if (!proc || proc.status !== 'running') continue;
    try {
      const coverSource = (await proc.invoke(
        'source.matchCover',
        { query },
        { timeoutMs: 6000 }
      )) as CoverSource | null;
      if (!coverSource?.url) continue;
      const downloaded = await downloadCoverWithRetry(
        coverSource.url,
        entry.manifest.permissions,
        coverSource.headers
      );
      if (downloaded?.buffer) return downloaded;
    } catch {}
  }

  return null;
}

export async function fetchPluginLyrics(songUri: string): Promise<PluginLyricsResult | null> {
  const parsed = parseTrackUri(songUri);
  if (!parsed) return null;
  try {
    const { proc } = await requireRunningPlugin(parsed.pluginId);
    const track: PluginTrack = trackSnapshots.get(songUri) || {
      id: parsed.trackId,
      title: parsed.trackId,
      artist: 'Unknown',
    };
    const payload = (await proc.invoke(
      'lyrics.getLyrics',
      { track },
      { timeoutMs: 7000 }
    )) as LyricsPayload | null;
    return payload ? { pluginLyrics: true, ...payload } : null;
  } catch {
    return null;
  }
}

// 本地无歌词曲目在线兜底：仅当存在已启用且运行中的 lyrics-provider 插件时才触发，
// 具体是否参与本地匹配由各插件自身配置控制，命中结果落盘缓存以供离线复用。
export async function matchOnlineLyricsForLocalTrack(
  songMeta: SongMetaQueryInput | null | undefined
): Promise<PluginLyricsResult | null> {
  if (!songMeta?.title) return null;
  if (initPluginsPromise) await initPluginsPromise.catch(() => {});
  else await ensurePluginsScanned().catch(() => {});

  const providers: PluginProcess[] = [];
  for (const pluginId of getPluginEnabledIds()) {
    const entry = installedPlugins.get(pluginId);
    if (!entry || entry.invalid || !entry.manifest.capabilities.includes('lyrics-provider')) {
      continue;
    }
    let proc = getRunningProcess(pluginId);
    const inflightStart = startingWorkers.get(pluginId);
    if (!proc && inflightStart) {
      proc = await inflightStart.catch(() => null);
    }
    if (proc && proc.status === 'running') providers.push(proc);
  }
  if (providers.length === 0) return null;

  const cacheKeyHash = crypto
    .createHash('sha1')
    .update(
      `${songMeta.title}|${songMeta.artist || ''}|${songMeta.album || ''}|${songMeta.duration || ''}`
    )
    .digest('hex');

  const cacheDir = await getLyricsCacheDir();
  const cacheFile = cacheDir ? path.join(cacheDir, `${cacheKeyHash}.json`) : null;
  if (cacheFile) {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
      const validated = validateLyricsPayload(parsed);
      if (validated) {
        return { pluginLyrics: true, ...validated };
      }
      await fs.unlink(cacheFile).catch(() => {});
    } catch {}
  }

  for (const proc of providers) {
    try {
      const payload = (await proc.invoke(
        'lyrics.matchLyrics',
        {
          query: {
            title: songMeta.title,
            artist: songMeta.artist || '',
            album: songMeta.album || null,
            duration: songMeta.duration ?? null,
          },
        },
        { timeoutMs: 5000 }
      )) as LyricsPayload | null;
      if (payload) {
        if (cacheDir && cacheFile) {
          void writeLyricsCacheAtomic(cacheDir, cacheFile, payload);
        }
        return { pluginLyrics: true, ...payload };
      }
    } catch {}
  }

  return null;
}

// ── 探索 / 搜索 / 歌单 / 账号 API ──

export async function searchPluginSource(
  pluginId: string,
  { type = 'tracks', query = '', page = 1, pageSize = 30 }: PluginSourceSearchOptions = {}
): Promise<PageResult<DreamislePluginSong> | PageResult<PluginAlbum> | PageResult<PluginPlaylist>> {
  const { proc } = await requireRunningPlugin(pluginId, 'music-source');
  const method =
    type === 'albums'
      ? 'source.searchAlbums'
      : type === 'playlists'
        ? 'source.searchPlaylists'
        : 'source.searchTracks';
  const res = (await proc.invoke(
    method,
    { query, page, pageSize },
    { timeoutMs: 9000 }
  )) as PageResult<unknown>;
  if (type === 'tracks') {
    return {
      ...res,
      items: (res.items || [])
        .map((t) => toDreamisleSong(pluginId, t))
        .filter((s): s is DreamislePluginSong => s !== null),
    };
  }
  return res as PageResult<PluginAlbum> | PageResult<PluginPlaylist>;
}

export async function getPluginHome(pluginId: string): Promise<PluginHomeSection[]> {
  const { proc } = await requireRunningPlugin(pluginId, 'music-source');
  const sections = (await proc.invoke('source.getHomeSections', {}, { timeoutMs: 9000 })) as
    | BrowseSection[]
    | null
    | undefined;
  return (sections || []).map((sec): PluginHomeSection => ({
    ...sec,
    items:
      sec.kind === 'tracks'
        ? (sec.items || [])
            .map((t) => toDreamisleSong(pluginId, t))
            .filter((s): s is DreamislePluginSong => s !== null)
        : ((sec.items || []) as PluginAlbum[] | PluginPlaylist[]),
  }));
}

export async function getPluginUserPlaylists(pluginId: string): Promise<PluginPlaylist[]> {
  const { proc } = await requireRunningPlugin(pluginId, 'music-source');
  return (await proc.invoke(
    'source.getUserPlaylists',
    {},
    { timeoutMs: 9000 }
  )) as PluginPlaylist[];
}

export async function getPluginUserAlbums(pluginId: string): Promise<PluginAlbum[]> {
  const { proc } = await requireRunningPlugin(pluginId, 'music-source');
  return (await proc.invoke('source.getUserAlbums', {}, { timeoutMs: 9000 })) as PluginAlbum[];
}

export async function getPluginAlbumTracks(
  pluginId: string,
  albumId: string
): Promise<{ album: PluginAlbum | null; tracks: DreamislePluginSong[] }> {
  const { proc } = await requireRunningPlugin(pluginId, 'music-source');
  const res = (await proc.invoke(
    'source.getAlbumTracks',
    { albumId },
    { timeoutMs: 9000 }
  )) as { album: PluginAlbum | null; tracks?: PluginTrack[] };
  return {
    album: res.album,
    tracks: (res.tracks || [])
      .map((t) => toDreamisleSong(pluginId, t))
      .filter((s): s is DreamislePluginSong => s !== null),
  };
}

export async function getPluginPlaylistTracks(
  pluginId: string,
  playlistId: string,
  page = 1,
  pageSize = 50
): Promise<{ playlist: PluginPlaylist | null; tracks: PageResult<DreamislePluginSong> }> {
  const { proc } = await requireRunningPlugin(pluginId, 'music-source');
  const res = (await proc.invoke(
    'source.getPlaylistTracks',
    { playlistId, page, pageSize },
    { timeoutMs: 9000 }
  )) as { playlist: PluginPlaylist | null; tracks?: PageResult<PluginTrack> };
  return {
    playlist: res.playlist,
    tracks: {
      ...(res.tracks || { hasMore: false }),
      items: (res.tracks?.items || [])
        .map((t) => toDreamisleSong(pluginId, t))
        .filter((s): s is DreamislePluginSong => s !== null),
    },
  };
}

export async function pluginAuthGetAccount(pluginId: string): Promise<AuthAccount> {
  const { proc } = await requireRunningPlugin(pluginId, 'auth');
  return (await proc.invoke('auth.getAccount', {}, { timeoutMs: 8000 })) as AuthAccount;
}

export async function pluginAuthLogout(pluginId: string): Promise<unknown> {
  const { proc } = await requireRunningPlugin(pluginId, 'auth');
  return proc.invoke('auth.logout', {}, { timeoutMs: 8000 });
}

export async function pluginAuthQrStart(pluginId: string): Promise<QrLoginStartResult> {
  const { proc } = await requireRunningPlugin(pluginId, 'auth');
  return (await proc.invoke('auth.qrStart', {}, { timeoutMs: 10000 })) as QrLoginStartResult;
}

export async function pluginAuthQrPoll(
  pluginId: string,
  key: string
): Promise<QrLoginPollResult> {
  const { proc } = await requireRunningPlugin(pluginId, 'auth');
  return (await proc.invoke('auth.qrPoll', { key }, { timeoutMs: 8000 })) as QrLoginPollResult;
}

export async function pluginAuthFormSubmit(
  pluginId: string,
  values: Record<string, unknown>
): Promise<AuthAccount> {
  const { proc } = await requireRunningPlugin(pluginId, 'auth');
  return (await proc.invoke(
    'auth.formSubmit',
    { values },
    { timeoutMs: 10000 }
  )) as AuthAccount;
}

// ── 播放生命周期钩子派发（非阻塞、单插件 3s 超时、静默容错） ──

let latestLyricState: LyricStateSnapshot = {
  text: '',
  secondText: '',
  prevText: '',
  translation: '',
  nextText: '',
  next2Text: '',
  words: null,
  songPath: null,
  updatedAt: 0,
};

let latestCoverPng: CoverPngSnapshot = {
  songPath: null,
  pngBase64: '',
  width: 0,
  height: 0,
  updatedAt: 0,
};
let latestTrackMeta: LifecycleTrackInfo | null = null;
let coverResolveSeq = 0;

const COVER_PNG_SIZE = 96;
const VALID_DREAM_THUMB_RE = /^dream-thumb:\/\/cover\/([0-9a-f]{40}\.(?:jpg|jpeg|png|webp))$/i;

function encodeNativeImageToSquarePng(
  img: NativeImage | null | undefined
): { pngBase64: string; width: number; height: number } | null {
  if (!img || img.isEmpty()) return null;
  let working = img;
  const size = working.getSize();
  if (!size || size.width <= 0 || size.height <= 0) return null;
  // 非正方形封面居中裁成正方形，避免在游戏内唱片/面板中拉伸变形
  if (size.width !== size.height) {
    const side = Math.min(size.width, size.height);
    const x = Math.floor((size.width - side) / 2);
    const y = Math.floor((size.height - side) / 2);
    working = working.crop({ x, y, width: side, height: side });
  }
  const croppedSize = working.getSize();
  if (croppedSize.width > COVER_PNG_SIZE || croppedSize.height > COVER_PNG_SIZE) {
    working = working.resize({ width: COVER_PNG_SIZE, height: COVER_PNG_SIZE, quality: 'good' });
  }
  const png = working.toPNG();
  if (!png || png.length === 0) return null;
  const outSize = working.getSize();
  return {
    pngBase64: png.toString('base64'),
    width: outSize.width,
    height: outSize.height,
  };
}

async function toCoverPngBase64(
  coverSource: RawCoverResult | { buffer?: Uint8Array | Buffer } | null | undefined
): Promise<{ pngBase64: string; width: number; height: number } | null> {
  if (!coverSource) return null;
  try {
    if (typeof coverSource === 'string') {
      const thumbMatch = VALID_DREAM_THUMB_RE.exec(coverSource.trim());
      if (thumbMatch) {
        const diskPath = path.join(app.getPath('userData'), 'cover-thumbs', thumbMatch[1]);
        const buf = await fs.readFile(diskPath);
        if (!buf || buf.length === 0) return null;
        return encodeNativeImageToSquarePng(nativeImage.createFromBuffer(buf));
      }
      if (coverSource.startsWith('data:image/')) {
        return encodeNativeImageToSquarePng(nativeImage.createFromDataURL(coverSource));
      }
      return null;
    }
    if (typeof coverSource === 'object' && coverSource.buffer) {
      const buf = Buffer.isBuffer(coverSource.buffer)
        ? coverSource.buffer
        : Buffer.from(coverSource.buffer);
      if (buf.length === 0) return null;
      return encodeNativeImageToSquarePng(nativeImage.createFromBuffer(buf));
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveCoverPngForTrack(
  songPath: string | null | undefined,
  songMeta: LifecycleTrackInfo | SongMetaInput | null = null,
  { broadcast = false }: { broadcast?: boolean } = {}
): Promise<CoverPngSnapshot | null> {
  const normalizedPath = typeof songPath === 'string' && songPath ? songPath : null;
  if (!normalizedPath) return null;
  if (latestCoverPng.songPath === normalizedPath && latestCoverPng.pngBase64) {
    return { ...latestCoverPng };
  }
  const seq = ++coverResolveSeq;
  try {
    const { readCover } = await import('../music-library.js');
    const cover = await readCover(
      normalizedPath,
      getMusicFolders(),
      (songMeta as SongMetaInput | null) || null
    );
    if (!cover) return null;
    const converted = await toCoverPngBase64(cover);
    if (!converted) return null;
    // 若在异步读取期间已切到其它歌曲，丢弃过期封面
    if (seq !== coverResolveSeq && latestTrackMeta?.uri && latestTrackMeta.uri !== normalizedPath) {
      return null;
    }
    const next: CoverPngSnapshot = {
      songPath: normalizedPath,
      pngBase64: converted.pngBase64,
      width: converted.width,
      height: converted.height,
      updatedAt: Date.now(),
    };
    latestCoverPng = next;
    if (broadcast) {
      dispatchLifecycle('lifecycle.onCoverChange', next as unknown as Record<string, unknown>);
    }
    return { ...next };
  } catch {
    return null;
  }
}

async function resolveCurrentCoverPng(pluginId?: string): Promise<CoverPngSnapshot> {
  // 若已缓存当前曲目封面则直接返回
  if (
    latestCoverPng.pngBase64 &&
    (!latestTrackMeta?.uri || latestCoverPng.songPath === latestTrackMeta.uri)
  ) {
    return { ...latestCoverPng };
  }

  let targetTrack = latestTrackMeta;
  if (!targetTrack?.uri && pluginId) {
    try {
      const st = (await execInRenderer(pluginId, 'player.getState', {})) as {
        track?: LifecycleTrackInfo | null;
      } | null;
      if (st?.track?.uri) {
        targetTrack = st.track;
        latestTrackMeta = st.track;
      }
    } catch {}
  }

  if (targetTrack?.uri) {
    const resolved = await resolveCoverPngForTrack(targetTrack.uri, targetTrack, {
      broadcast: false,
    });
    if (resolved) return resolved;
  }

  return { ...latestCoverPng };
}

function dispatchLifecycle(method: string, payload: Record<string, unknown>): void {
  for (const [pluginId, proc] of pluginProcesses) {
    const entry = installedPlugins.get(pluginId);
    if (!entry || entry.invalid || proc.status !== 'running') continue;
    if (!entry.manifest.capabilities.includes('lifecycle')) continue;
    proc.invoke(method, payload, { timeoutMs: 3000 }).catch(() => {});
  }
}

export function emitLifecycleTrackChange(track: LifecycleTrackInfo | null | undefined): void {
  const nextUri = track?.uri || null;
  latestTrackMeta = track || null;
  coverResolveSeq++;
  if (latestCoverPng.songPath !== nextUri) {
    latestCoverPng = {
      songPath: nextUri,
      pngBase64: '',
      width: 0,
      height: 0,
      updatedAt: Date.now(),
    };
  }
  if (latestLyricState.songPath !== nextUri) {
    latestLyricState = {
      text: '',
      secondText: '',
      prevText: '',
      translation: '',
      nextText: '',
      next2Text: '',
      words: null,
      songPath: nextUri,
      updatedAt: Date.now(),
    };
  }
  dispatchLifecycle('lifecycle.onTrackChange', { track: track || null });
  // 主动按需加载当前曲目 96x96 PNG 封面，避免渲染进程命中 coverUrlCache 时不触发 app:getCover
  if (nextUri && !latestCoverPng.pngBase64) {
    void resolveCoverPngForTrack(nextUri, track || null, { broadcast: true });
  }
}

export function emitLifecyclePlaybackState(
  statePayload: LifecyclePlaybackStatePayload | null | undefined
): void {
  if (statePayload?.track?.uri) {
    latestTrackMeta = statePayload.track;
  }
  dispatchLifecycle('lifecycle.onPlaybackState', (statePayload || {}) as Record<string, unknown>);
}

export function emitLifecycleLyricLine(payload: DesktopLyricsPayload | null | undefined): void {
  const next: LyricStateSnapshot = {
    text: typeof payload?.text === 'string' ? payload.text : '',
    secondText: typeof payload?.secondText === 'string' ? payload.secondText : '',
    prevText: typeof payload?.prevText === 'string' ? payload.prevText : '',
    translation: typeof payload?.translation === 'string' ? payload.translation : '',
    nextText: typeof payload?.nextText === 'string' ? payload.nextText : '',
    next2Text: typeof payload?.next2Text === 'string' ? payload.next2Text : '',
    words: Array.isArray(payload?.words) && payload.words.length > 0 ? payload.words : null,
    songPath: typeof payload?.songPath === 'string' ? payload.songPath : null,
    updatedAt: Date.now(),
  };
  latestLyricState = next;
  dispatchLifecycle('lifecycle.onLyricLine', next as unknown as Record<string, unknown>);
}

export function emitLifecycleCover(
  songPath: string | null | undefined,
  coverSource: RawCoverResult | { buffer?: Uint8Array | Buffer } | null | undefined
): void {
  const normalizedPath = typeof songPath === 'string' && songPath ? songPath : null;
  if (!normalizedPath || !coverSource) return;
  // 忽略相邻歌曲预取封面，避免覆盖当前正在播放歌曲的封面
  if (latestTrackMeta?.uri && latestTrackMeta.uri !== normalizedPath) return;
  if (latestCoverPng.songPath === normalizedPath && latestCoverPng.pngBase64) return;
  const seq = ++coverResolveSeq;
  void toCoverPngBase64(coverSource).then((converted) => {
    if (!converted) return;
    if (seq !== coverResolveSeq && latestTrackMeta?.uri && latestTrackMeta.uri !== normalizedPath) {
      return;
    }
    const next: CoverPngSnapshot = {
      songPath: normalizedPath,
      pngBase64: converted.pngBase64,
      width: converted.width,
      height: converted.height,
      updatedAt: Date.now(),
    };
    latestCoverPng = next;
    dispatchLifecycle('lifecycle.onCoverChange', next as unknown as Record<string, unknown>);
  });
}

export function emitLifecycleTrackComplete(payload: Record<string, unknown>): void {
  dispatchLifecycle('lifecycle.onTrackComplete', payload);
}

export function emitLifecycleTrackError(
  songUriOrPayload: string | LifecycleTrackErrorPayload | null | undefined,
  err: unknown = null
): void {
  let track: LifecycleTrackInfo | null = null;
  let serializedError = null;
  if (typeof songUriOrPayload === 'string') {
    const parsed = parseTrackUri(songUriOrPayload);
    const snap = trackSnapshots.get(songUriOrPayload);
    track = {
      uri: songUriOrPayload,
      source: parsed ? 'plugin' : 'local',
      ...(parsed ? { pluginId: parsed.pluginId } : {}),
      title: snap?.title || parsed?.trackId || songUriOrPayload,
      artist: snap?.artist || 'Unknown',
      album: snap?.album ?? null,
      duration: snap?.duration ?? null,
    };
    serializedError = serializePluginError(err);
  } else if (songUriOrPayload && typeof songUriOrPayload === 'object') {
    track = songUriOrPayload.track || null;
    serializedError = serializePluginError(songUriOrPayload.error || err);
  }
  if (!track) return;
  dispatchLifecycle('lifecycle.onTrackError', { track, error: serializedError });
}

// ── 跨插件管线扩展（歌词后处理 / 多源流回退 / 声明式 UI 回调） ──

function normalizeRawLyricsToPayload(raw: unknown): LyricsPayload | null {
  if (!raw) return null;
  if (typeof raw === 'string') return { lrc: raw };
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (obj.pluginLyrics) {
      return validateLyricsPayload(obj);
    }
    if (Array.isArray(obj.syncText) && obj.syncText.length > 0) {
      const lines = (obj.syncText as Array<Record<string, unknown> | null | undefined>)
        .filter(
          (item): item is Record<string, unknown> & { timestamp: number } =>
            Boolean(item && typeof item === 'object' && Number.isFinite(item.timestamp))
        )
        .map((item) => ({
          time: Math.max(0, Math.round(item.timestamp)),
          text: typeof item.text === 'string' ? item.text : '',
        }));
      return lines.length > 0 ? { lines } : null;
    }
    if (typeof obj.text === 'string' && obj.text.trim()) {
      return { lrc: obj.text };
    }
  }
  return null;
}

export async function transformLyricsWithPlugins(
  rawLyrics: unknown,
  songInfo: SongMetaQueryInput | null = null
): Promise<unknown> {
  if (!rawLyrics) return rawLyrics;
  if (initPluginsPromise) await initPluginsPromise.catch(() => {});
  else await ensurePluginsScanned().catch(() => {});

  const transformers: PluginProcess[] = [];
  for (const pluginId of getPluginEnabledIds()) {
    const entry = installedPlugins.get(pluginId);
    if (!entry || entry.invalid || !entry.manifest.capabilities.includes('lyrics-transformer')) {
      continue;
    }
    let proc = getRunningProcess(pluginId);
    const inflightStart = startingWorkers.get(pluginId);
    if (!proc && inflightStart) {
      proc = await inflightStart.catch(() => null);
    }
    if (proc && proc.status === 'running') transformers.push(proc);
  }
  if (transformers.length === 0) return rawLyrics;

  let current = normalizeRawLyricsToPayload(rawLyrics);
  if (!current) return rawLyrics;

  const uri = typeof songInfo?.uri === 'string' ? songInfo.uri : '';
  const parsed = uri ? parseTrackUri(uri) : null;
  const snap = uri ? trackSnapshots.get(uri) : null;
  const track: LifecycleTrackInfo = {
    uri,
    source: parsed ? 'plugin' : 'local',
    ...(parsed ? { pluginId: parsed.pluginId } : {}),
    title: songInfo?.title || snap?.title || parsed?.trackId || '',
    artist: songInfo?.artist || snap?.artist || 'Unknown',
    album: songInfo?.album ?? snap?.album ?? null,
    duration: songInfo?.duration ?? snap?.duration ?? null,
  };

  let mutated = false;
  for (const proc of transformers) {
    try {
      const next = (await proc.invoke(
        'lyrics.transformLyrics',
        { payload: current, track },
        { timeoutMs: 4000 }
      )) as LyricsPayload | null | undefined;
      if (next) {
        current = next;
        mutated = true;
      }
    } catch {}
  }
  return mutated ? { pluginLyrics: true, ...current } : rawLyrics;
}

export async function resolveFallbackPluginStream(
  songUri: string,
  {
    failedPluginId = '',
    errorCode = 'INTERNAL_ERROR',
    quality = 'lossless',
  }: { failedPluginId?: string; errorCode?: string; quality?: AudioQuality } = {}
): Promise<FallbackStreamRecord | null> {
  const parsed = parseTrackUri(songUri);
  const snap = trackSnapshots.get(songUri);
  const track: LifecycleTrackInfo = {
    uri: songUri,
    source: parsed ? 'plugin' : 'local',
    ...(parsed ? { pluginId: parsed.pluginId } : {}),
    title: snap?.title || parsed?.trackId || '',
    artist: snap?.artist || 'Unknown',
    album: snap?.album ?? null,
    duration: snap?.duration ?? null,
  };
  if (!track.title) return null;

  if (initPluginsPromise) await initPluginsPromise.catch(() => {});
  else await ensurePluginsScanned().catch(() => {});

  for (const pluginId of getPluginEnabledIds()) {
    if (pluginId === failedPluginId) continue;
    const entry = installedPlugins.get(pluginId);
    if (!entry || entry.invalid || !entry.manifest.capabilities.includes('stream-fallback')) {
      continue;
    }
    let proc = getRunningProcess(pluginId);
    const inflightStart = startingWorkers.get(pluginId);
    if (!proc && inflightStart) {
      proc = await inflightStart.catch(() => null);
    }
    if (!proc || proc.status !== 'running') continue;
    try {
      const stream = (await proc.invoke(
        'source.resolveFallbackStream',
        { track, failedPluginId, errorCode, quality },
        { timeoutMs: 9000 }
      )) as StreamSource | null;
      if (!stream?.url) continue;
      assertUrlAllowed(stream.url, entry.manifest.permissions);
      return { stream, permissions: entry.manifest.permissions, pluginId };
    } catch {}
  }
  return null;
}

export async function invokePluginContextMenuAction(
  pluginId: string,
  actionId: string,
  track: unknown
): Promise<unknown> {
  const { entry, proc } = await requireRunningPlugin(pluginId, 'ui-extension');
  if (entry.manifest.permissions?.ui !== true) {
    throw new PluginError(
      'PERMISSION_DENIED',
      `Plugin "${pluginId}" did not declare "ui" permission`
    );
  }
  return proc.invoke('ui.onContextMenuAction', { actionId, track }, { timeoutMs: 12000 });
}

export async function invokePluginDrawerItemClick(
  pluginId: string,
  sectionId: string,
  itemId: string
): Promise<unknown> {
  const { entry, proc } = await requireRunningPlugin(pluginId, 'ui-extension');
  if (entry.manifest.permissions?.ui !== true) {
    throw new PluginError(
      'PERMISSION_DENIED',
      `Plugin "${pluginId}" did not declare "ui" permission`
    );
  }
  return proc.invoke('ui.onDrawerItemClick', { sectionId, itemId }, { timeoutMs: 12000 });
}

export async function invokePluginCommand(pluginId: string, commandId: string): Promise<unknown> {
  const { entry, proc } = await requireRunningPlugin(pluginId, 'ui-extension');
  if (entry.manifest.permissions?.ui !== true) {
    throw new PluginError(
      'PERMISSION_DENIED',
      `Plugin "${pluginId}" did not declare "ui" permission`
    );
  }
  return proc.invoke('ui.onCommand', { commandId }, { timeoutMs: 12000 });
}

export async function invokePluginDetailAction(
  pluginId: string,
  actionId: string,
  payload?: unknown
): Promise<unknown> {
  const { entry, proc } = await requireRunningPlugin(pluginId, 'ui-extension');
  if (entry.manifest.permissions?.ui !== true) {
    throw new PluginError(
      'PERMISSION_DENIED',
      `Plugin "${pluginId}" did not declare "ui" permission`
    );
  }
  return proc.invoke('ui.onDetailAction', { actionId, payload }, { timeoutMs: 12000 });
}

export async function disposePlugins(): Promise<void> {
  disposing = true;
  if (notifyTimer) {
    clearTimeout(notifyTimer);
    notifyTimer = null;
  }
  if (contribNotifyTimer) {
    clearTimeout(contribNotifyTimer);
    contribNotifyTimer = null;
  }
  for (const [reqId, pending] of pendingRendererExecs) {
    clearTimeout(pending.timer);
    pending.reject(new PluginError('UNSUPPORTED', 'Application is shutting down'));
    pendingRendererExecs.delete(reqId);
  }
  const ids = new Set<string>([
    ...pluginProcesses.keys(),
    ...startingWorkers.keys(),
    ...restartingWorkers.keys(),
    ...pluginLifecycleOps.keys(),
  ]);
  const stops: Array<Promise<void>> = [];
  for (const pluginId of ids) {
    stops.push(stopPluginWorker(pluginId));
  }
  await Promise.allSettled(stops);
  if (mediaCacheHooks.dispose) {
    try {
      await mediaCacheHooks.dispose();
    } catch {}
  }
  pluginContributions.clear();
  streamCache.clear();
  trackSnapshots.clear();
}
