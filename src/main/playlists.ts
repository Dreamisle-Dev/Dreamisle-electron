import { store, getMusicFolders, sanitizePluginMeta } from './store.js';
import { getMainWindow } from './window.js';
import { t } from '../shared/i18n.js';
import {
  handleMainIpc,
  isAllowedSongIdSync,
  isPluginTrackUri,
  parsePluginTrackUri,
  sanitizeSongUrl,
} from './security.js';

export interface StoredPlaylistSong {
  path: string;
  title: string;
  artist: string;
  url: string;
  album?: string | null;
  duration?: number | null;
  trackNo?: number | null;
  discNo?: number | null;
  year?: number | null;
  bitrate?: number | null;
  sampleRate?: number | null;
  bitsPerSample?: number | null;
  codec?: string | null;
  source?: 'local' | 'plugin';
  pluginId?: string;
  trackId?: string;
  artworkUrl?: string | null;
  pluginMeta?: Record<string, unknown>;
}

export interface StoredPlaylist {
  id: string;
  name: string;
  createdAt: number;
  songs: StoredPlaylistSong[];
  [key: string]: unknown;
}

const KEY = 'playlists';
const MAX_PLAYLISTS = 500;
const MAX_SONGS_PER_PLAYLIST = 10000;

function normalizePlaylistPathKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isStoredSongRecord(s: unknown): s is StoredPlaylistSong {
  return Boolean(
    s &&
      typeof s === 'object' &&
      typeof (s as Record<string, unknown>).path === 'string' &&
      (s as Record<string, unknown>).path
  );
}

// 读取全部歌单(存储损坏时过滤非法项并保证 songs 为数组)
export function loadPlaylists(): StoredPlaylist[] {
  const raw = store.get(KEY);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (p): p is Record<string, unknown> =>
        Boolean(p && typeof p === 'object' && !Array.isArray(p) && typeof p.id === 'string' && p.id)
    )
    .map((p) => ({
      ...p,
      id: p.id as string,
      name: typeof p.name === 'string' ? p.name : '',
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : 0,
      songs: Array.isArray(p.songs) ? p.songs.filter(isStoredSongRecord) : [],
    }));
}

function savePlaylists(playlists: StoredPlaylist[]): void {
  store.set(KEY, playlists);
}

export function notifyRendererPlaylistsChanged(): void {
  const win = getMainWindow();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('playlists:changed', loadPlaylists());
  }
}

function sanitizeName(name: unknown): string {
  return typeof name === 'string' ? name.trim() : '';
}

function isValidName(name: string): boolean {
  return name.length > 0 && name.length <= 30;
}

// 自动命名:新建歌单 1、新建歌单 2……(避开已存在的自动名)
function nextAutoName(playlists: readonly StoredPlaylist[]): string {
  let n = 1;
  while (true) {
    const candidate = t('playlists.autoName', { n });
    if (!playlists.some((p) => p.name === candidate)) return candidate;
    n++;
  }
}

export function createPlaylist(name?: unknown): StoredPlaylist {
  const playlists = loadPlaylists();
  if (playlists.length >= MAX_PLAYLISTS) {
    throw new Error('Playlist limit reached');
  }
  let finalName = sanitizeName(name);
  if (!isValidName(finalName)) finalName = nextAutoName(playlists);
  const playlist: StoredPlaylist = {
    id: `pl-${crypto.randomUUID()}`,
    name: finalName,
    createdAt: Date.now(),
    songs: [],
  };
  savePlaylists([...playlists, playlist]);
  return playlist;
}

export function renamePlaylist(
  id: unknown,
  name: unknown
): { ok: false } | { ok: true; playlist: StoredPlaylist } {
  if (typeof id !== 'string') return { ok: false };
  const playlists = loadPlaylists();
  const cleaned = sanitizeName(name);
  if (!isValidName(cleaned)) return { ok: false };
  const pl = playlists.find((p) => p.id === id);
  if (!pl) return { ok: false };
  pl.name = cleaned;
  savePlaylists(playlists);
  return { ok: true, playlist: pl };
}

export function deletePlaylist(id: unknown): { ok: boolean } {
  if (typeof id !== 'string') return { ok: false };
  savePlaylists(loadPlaylists().filter((p) => p.id !== id));
  return { ok: true };
}

function sanitizePlaylistSong(song: unknown): StoredPlaylistSong | null {
  if (!song || typeof song !== 'object' || Array.isArray(song)) return null;
  const src = song as Record<string, unknown>;
  if (!isAllowedSongIdSync(src.path, getMusicFolders())) return null;
  const entry: StoredPlaylistSong = {
    path: src.path,
    title: typeof src.title === 'string' ? src.title.slice(0, 500) : '',
    artist: typeof src.artist === 'string' ? src.artist.slice(0, 500) : '',
    url: sanitizeSongUrl(src.path),
  };
  if (typeof src.album === 'string') entry.album = src.album.slice(0, 500);
  if (typeof src.duration === 'number' && Number.isFinite(src.duration) && src.duration >= 0) {
    entry.duration = Math.round(src.duration);
  }
  if (typeof src.trackNo === 'number' && Number.isInteger(src.trackNo) && src.trackNo > 0) {
    entry.trackNo = src.trackNo;
  }
  if (typeof src.discNo === 'number' && Number.isInteger(src.discNo) && src.discNo > 0) {
    entry.discNo = src.discNo;
  }
  if (
    typeof src.year === 'number' &&
    Number.isInteger(src.year) &&
    src.year > 1900 &&
    src.year < 2200
  ) {
    entry.year = src.year;
  }
  if (typeof src.bitrate === 'number' && Number.isFinite(src.bitrate) && src.bitrate > 0) {
    entry.bitrate = src.bitrate;
  }
  if (typeof src.sampleRate === 'number' && Number.isFinite(src.sampleRate) && src.sampleRate > 0) {
    entry.sampleRate = src.sampleRate;
  }
  if (
    typeof src.bitsPerSample === 'number' &&
    Number.isFinite(src.bitsPerSample) &&
    src.bitsPerSample > 0
  ) {
    entry.bitsPerSample = src.bitsPerSample;
  }
  if (typeof src.codec === 'string') entry.codec = src.codec.slice(0, 64);

  const parsedPlugin = parsePluginTrackUri(src.path);
  if (parsedPlugin) {
    entry.source = 'plugin';
    entry.pluginId = parsedPlugin.pluginId;
    entry.trackId = parsedPlugin.trackId;
    if (typeof src.artworkUrl === 'string' && /^https?:\/\//i.test(src.artworkUrl)) {
      entry.artworkUrl = src.artworkUrl.slice(0, 2048);
    }
    const safeMeta = sanitizePluginMeta(src.pluginMeta);
    if (safeMeta) entry.pluginMeta = safeMeta;
  }
  return entry;
}

export function addSongToPlaylist(
  id: unknown,
  song: unknown
): { ok: boolean; duplicate: boolean; playlist: StoredPlaylist | null } {
  if (typeof id !== 'string') return { ok: false, duplicate: false, playlist: null };
  const playlists = loadPlaylists();
  const pl = playlists.find((p) => p.id === id);
  const entry = sanitizePlaylistSong(song);
  if (!pl || !entry) return { ok: false, duplicate: false, playlist: pl || null };
  if (pl.songs.some((s) => s.path === entry.path)) {
    return { ok: true, duplicate: true, playlist: pl };
  }
  if (pl.songs.length >= MAX_SONGS_PER_PLAYLIST) {
    return { ok: false, duplicate: false, playlist: pl };
  }
  pl.songs.push(entry);
  savePlaylists(playlists);
  return { ok: true, duplicate: false, playlist: pl };
}

export function removeSongFromPlaylist(
  id: unknown,
  songPath: unknown
): { ok: boolean; playlist: StoredPlaylist | null } {
  if (typeof id !== 'string' || typeof songPath !== 'string') {
    return { ok: false, playlist: null };
  }
  const playlists = loadPlaylists();
  const pl = playlists.find((p) => p.id === id);
  if (!pl) return { ok: false, playlist: null };
  pl.songs = pl.songs.filter((s) => s.path !== songPath);
  savePlaylists(playlists);
  return { ok: true, playlist: pl };
}

function reorderPlaylist(
  id: unknown,
  from: unknown,
  to: unknown
): { ok: boolean; playlist: StoredPlaylist | null } {
  if (
    typeof id !== 'string' ||
    typeof from !== 'number' ||
    !Number.isInteger(from) ||
    typeof to !== 'number' ||
    !Number.isInteger(to)
  ) {
    return { ok: false, playlist: null };
  }
  const playlists = loadPlaylists();
  const pl = playlists.find((p) => p.id === id);
  if (!pl || from < 0 || from >= pl.songs.length || to < 0 || to >= pl.songs.length)
    return { ok: false, playlist: null };
  if (from === to) return { ok: true, playlist: pl };
  const [moved] = pl.songs.splice(from, 1);
  pl.songs.splice(to, 0, moved);
  savePlaylists(playlists);
  return { ok: true, playlist: pl };
}

function prunePlaylists(validPaths: unknown): { pruned: number } {
  const valid = new Set(
    Array.isArray(validPaths)
      ? validPaths.filter((p): p is string => typeof p === 'string').map(normalizePlaylistPathKey)
      : []
  );
  const playlists = loadPlaylists();
  let pruned = 0;
  for (const pl of playlists) {
    const before = pl.songs.length;
    // 在线插件曲目（dream-track://）不随本地文件夹同步被误清理
    pl.songs = pl.songs.filter(
      (s) => isPluginTrackUri(s.path) || valid.has(normalizePlaylistPathKey(s.path))
    );
    pruned += before - pl.songs.length;
  }
  if (pruned > 0) savePlaylists(playlists);
  return { pruned };
}

function sameSongSnapshot(
  a: StoredPlaylistSong | null | undefined,
  b: StoredPlaylistSong | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.path === b.path &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.url === b.url &&
    a.album === b.album &&
    a.trackNo === b.trackNo &&
    a.discNo === b.discNo &&
    a.year === b.year &&
    a.duration === b.duration &&
    a.bitrate === b.bitrate &&
    a.sampleRate === b.sampleRate &&
    a.bitsPerSample === b.bitsPerSample &&
    a.codec === b.codec
  );
}

// 曲库元数据迁移后回填歌单快照:按 path 用曲库新数据替换旧歌曲对象
export function refreshPlaylistsMetadata(): { updated: number } {
  const playlists = loadPlaylists();
  if (playlists.length === 0) return { updated: 0 };
  const rawCached = store.get('cachedPlaylist');
  const freshSongs = Array.isArray(rawCached) ? rawCached.filter(isStoredSongRecord) : [];
  if (freshSongs.length === 0) return { updated: 0 };
  const byPath = new Map(freshSongs.map((s) => [s.path, s]));
  let updated = 0;
  for (const pl of playlists) {
    const prevSongs = Array.isArray(pl.songs) ? pl.songs : [];
    let changed = false;
    const nextSongs = prevSongs.map((s) => {
      const fresh = s ? byPath.get(s.path) : null;
      if (!fresh) return s;
      if (!sameSongSnapshot(s, fresh)) changed = true;
      return fresh;
    });
    if (changed) {
      pl.songs = nextSongs;
      updated++;
    }
  }
  if (updated > 0) savePlaylists(playlists);
  return { updated };
}

export function registerPlaylistsIpc(): void {
  handleMainIpc('playlists:list', () => loadPlaylists());
  handleMainIpc('playlists:create', (_event, name) => ({ playlist: createPlaylist(name) }));
  handleMainIpc('playlists:rename', (_event, id, name) => renamePlaylist(id, name));
  handleMainIpc('playlists:delete', (_event, id) => deletePlaylist(id));
  handleMainIpc('playlists:addSong', (_event, id, song) => addSongToPlaylist(id, song));
  handleMainIpc('playlists:removeSong', (_event, id, songPath) =>
    removeSongFromPlaylist(id, songPath)
  );
  handleMainIpc('playlists:reorder', (_event, id, from, to) => reorderPlaylist(id, from, to));
  handleMainIpc('playlists:prune', (_event, validPaths) => prunePlaylists(validPaths));
}
