// 播放队列快照：把当前播放队列写入配置，重启后恢复。
// 队列本身由 state.songs 持有；本模块只负责持久化与启动恢复时的校验。

import { state, type RendererActiveQueue } from './state.js';
import { compareByInitial } from '../../shared/initial-letter.js';
import type { ActiveQueue, PlayQueueSnapshot, Song, SortMode } from '../../shared/types.js';

export interface QueueSong extends Song {
  trackNo?: number;
  codec?: string;
  pluginMeta?: Record<string, unknown>;
}

type SerializedQueueEntry = Partial<QueueSong> & {
  path: string;
  title: string;
  artist: string;
  url: string;
};

export interface ResolvedQueueSnapshot {
  songs: Song[];
  activeQueue: RendererActiveQueue | null;
  sortMode: SortMode | null;
}

type PlayQueueSnapshotLike =
  | PlayQueueSnapshot
  | (Omit<PlayQueueSnapshot, 'activeQueue'> & { activeQueue?: RendererActiveQueue | null });

type RawSavedQueue = PlayQueueSnapshotLike | readonly QueueSong[] | null | undefined;

function isQueueArray(saved: RawSavedQueue): saved is readonly QueueSong[] {
  return Array.isArray(saved);
}

const MAX_QUEUE_LENGTH = 5000;

// 只保存展示/播放所需的最小字段；本地曲恢复时按 path 回曲库取最新元数据，插件曲目保留必要快照
function toQueueEntry(song: QueueSong | null | undefined): SerializedQueueEntry | null {
  if (!song || typeof song.path !== 'string' || song.path.length === 0) return null;
  const entry: SerializedQueueEntry = {
    path: song.path,
    title: typeof song.title === 'string' ? song.title : '',
    artist: typeof song.artist === 'string' ? song.artist : '',
    url: typeof song.url === 'string' ? song.url : '',
  };
  if (song.path.startsWith('dream-track://')) {
    entry.source = 'plugin';
    if (typeof song.pluginId === 'string') entry.pluginId = song.pluginId;
    if (typeof song.trackId === 'string') entry.trackId = song.trackId;
    if (typeof song.album === 'string') entry.album = song.album;
    if (typeof song.duration === 'number' && Number.isFinite(song.duration)) {
      entry.duration = song.duration;
    }
    if (typeof song.trackNo === 'number' && Number.isInteger(song.trackNo) && song.trackNo > 0) {
      entry.trackNo = song.trackNo;
    }
    if (typeof song.bitrate === 'number' && Number.isFinite(song.bitrate) && song.bitrate > 0) {
      entry.bitrate = song.bitrate;
    }
    if (
      typeof song.sampleRate === 'number' &&
      Number.isFinite(song.sampleRate) &&
      song.sampleRate > 0
    ) {
      entry.sampleRate = song.sampleRate;
    }
    if (
      typeof song.bitsPerSample === 'number' &&
      Number.isFinite(song.bitsPerSample) &&
      song.bitsPerSample > 0
    ) {
      entry.bitsPerSample = song.bitsPerSample;
    }
    if (typeof song.codec === 'string' && song.codec) entry.codec = song.codec;
    if (typeof song.artworkUrl === 'string') entry.artworkUrl = song.artworkUrl;
    if (song.pluginMeta && typeof song.pluginMeta === 'object' && !Array.isArray(song.pluginMeta)) {
      entry.pluginMeta = song.pluginMeta;
    }
  }
  return entry;
}

function isSortedByField(songs: readonly Song[], field: 'title' | 'artist'): boolean {
  for (let i = 1; i < songs.length; i++) {
    if (compareByInitial(String(songs[i - 1][field] ?? ''), String(songs[i][field] ?? '')) > 0) {
      return false;
    }
  }
  return true;
}

export function saveQueueSnapshot(
  songs: readonly QueueSong[] | null | undefined,
  activeQueue: RendererActiveQueue = state.activeQueue,
  sortMode: SortMode = state.sortMode
): void {
  const entries = (Array.isArray(songs) ? songs : [])
    .map(toQueueEntry)
    .filter((entry): entry is SerializedQueueEntry => Boolean(entry))
    .slice(0, MAX_QUEUE_LENGTH);
  try {
    window.dreamApi.savePlayQueue({
      songs: entries as Song[],
      activeQueue: activeQueue as ActiveQueue,
      sortMode,
    });
  } catch {
    // 持久化失败不影响本次播放
  }
}

// 将主进程返回的原始队列快照按当前曲库元数据校验归一，曲库里已不存在的歌直接丢弃。
// 曲库为空（尚未配置文件夹）时无法校验，返回空快照走默认曲库队列。
export function resolveQueueSnapshot(saved: RawSavedQueue): ResolvedQueueSnapshot {
  const savedObj = !isQueueArray(saved) && saved ? saved : null;
  const rawSongs: readonly QueueSong[] = isQueueArray(saved)
    ? saved
    : savedObj && Array.isArray(savedObj.songs)
      ? (savedObj.songs as QueueSong[])
      : [];
  const hasPluginSongs = rawSongs.some(
    (item) => item && typeof item.path === 'string' && item.path.startsWith('dream-track://')
  );
  if (rawSongs.length === 0 || (state.librarySongs.length === 0 && !hasPluginSongs)) {
    return { songs: [], activeQueue: null, sortMode: null };
  }

  const byPath = new Map(state.librarySongs.map((song) => [song.path, song]));
  const pluginRestored: Song[] = [];
  const songs = rawSongs
    .map((item): Song | null => {
      if (!item || typeof item.path !== 'string') return null;
      if (item.path.startsWith('dream-track://')) {
        const normalized: QueueSong = {
          ...item,
          title: typeof item.title === 'string' ? item.title : String(item.title ?? ''),
          artist: typeof item.artist === 'string' ? item.artist : String(item.artist ?? ''),
        };
        pluginRestored.push(normalized);
        return normalized;
      }
      const libSong = byPath.get(item.path);
      if (!libSong) return null;
      if (typeof libSong.title === 'string' && typeof libSong.artist === 'string') {
        return libSong;
      }
      return {
        ...libSong,
        title: typeof libSong.title === 'string' ? libSong.title : String(libSong.title ?? ''),
        artist: typeof libSong.artist === 'string' ? libSong.artist : String(libSong.artist ?? ''),
      };
    })
    .filter((song): song is Song => Boolean(song));
  if (pluginRestored.length > 0) {
    window.dreamApi.plugins?.registerTracks(pluginRestored);
  }
  let activeQueue: RendererActiveQueue | null = savedObj ? savedObj.activeQueue || null : null;
  let sortMode: SortMode | null = savedObj ? savedObj.sortMode || null : null;

  // 兼容旧版只存过歌单数组、未写 playQueueMeta 的配置文件：
  // 若恢复出的歌曲与完整曲库（受 1000 首快照上限截断前）一致且符合歌名/歌手排序，还原回 library + 对应排序，恢复右侧 A-Z# 索引
  if (
    !activeQueue &&
    songs.length > 0 &&
    songs.length === Math.min(state.librarySongs.length, MAX_QUEUE_LENGTH)
  ) {
    const uniquePaths = new Set(songs.map((s) => s.path));
    if (uniquePaths.size === songs.length) {
      if (isSortedByField(songs, 'title')) {
        activeQueue = { type: 'library' };
        sortMode = 'title';
      } else if (isSortedByField(songs, 'artist')) {
        activeQueue = { type: 'library' };
        sortMode = 'artist';
      }
    }
  }

  return { songs, activeQueue, sortMode };
}

export async function loadQueueSnapshot(): Promise<ResolvedQueueSnapshot> {
  let saved: PlayQueueSnapshot | null = null;
  try {
    saved = await window.dreamApi.getPlayQueue();
  } catch {
    saved = null;
  }
  return resolveQueueSnapshot(saved);
}
