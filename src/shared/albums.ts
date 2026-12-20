// 专辑分组纯逻辑：主进程与渲染进程均可导入，不依赖 DOM 或 Node API。
// 同一专辑名按不区分大小写合并；无专辑标签的歌曲统一归入末尾的「未知专辑」组。
import { compareByInitial } from './initial-letter.js';

export const UNKNOWN_ALBUM_KEY = '__unknown__';

export interface AlbumSongLike {
  path?: string;
  title?: string;
  artist?: string;
  album?: string | null;
  discNo?: number | null;
  trackNo?: number | null;
  year?: number | null;
}

export interface AlbumGroup<T extends AlbumSongLike = AlbumSongLike> {
  key: string;
  name: string;
  isUnknown: boolean;
  artist: string;
  isVariousArtists: boolean;
  year: number | null;
  songs: T[];
}

// 从单曲元数据推导稳定的专辑分组键
export function albumKeyOf(song: Pick<AlbumSongLike, 'album'> | null | undefined): string {
  const raw = song && typeof song.album === 'string' ? song.album.trim() : '';
  return raw ? raw.toLowerCase() : UNKNOWN_ALBUM_KEY;
}

function fileNameOf(filePath: unknown): string {
  if (typeof filePath !== 'string') return '';
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

// 专辑内曲目排序：优先按碟号 + 音轨号，缺失时按文件名 / 歌名自然数字序，保留原碟听感
export function compareAlbumTracks(
  a: AlbumSongLike | null | undefined,
  b: AlbumSongLike | null | undefined
): number {
  const discA =
    typeof a?.discNo === 'number' && Number.isFinite(a.discNo) && a.discNo > 0 ? a.discNo : 1;
  const discB =
    typeof b?.discNo === 'number' && Number.isFinite(b.discNo) && b.discNo > 0 ? b.discNo : 1;
  if (discA !== discB) return discA - discB;

  const trackA =
    typeof a?.trackNo === 'number' && Number.isFinite(a.trackNo) && a.trackNo > 0
      ? a.trackNo
      : null;
  const trackB =
    typeof b?.trackNo === 'number' && Number.isFinite(b.trackNo) && b.trackNo > 0
      ? b.trackNo
      : null;
  const hasTrackA = trackA !== null;
  const hasTrackB = trackB !== null;
  if (hasTrackA && hasTrackB && trackA !== trackB) return trackA - trackB;
  if (hasTrackA !== hasTrackB) return hasTrackA ? -1 : 1;

  const fileCmp = fileNameOf(a?.path).localeCompare(fileNameOf(b?.path), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
  if (fileCmp !== 0) return fileCmp;

  return String(a?.title || '').localeCompare(String(b?.title || ''), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

// 归拢专辑展示歌手：多人合唱轨道（如「A / B」）取主歌手归纳，真正杂锦合辑标记 isVariousArtists
function resolveAlbumArtist(songs: readonly AlbumSongLike[]): {
  artist: string;
  isVariousArtists: boolean;
} {
  const exactArtists = new Set<string>();
  const knownArtists: string[] = [];

  for (const song of songs) {
    const artist = typeof song?.artist === 'string' ? song.artist.trim() : '';
    if (!artist || artist === 'Unknown') continue;
    exactArtists.add(artist);
    knownArtists.push(artist);
  }

  if (exactArtists.size === 0) return { artist: '', isVariousArtists: false };
  if (exactArtists.size === 1) return { artist: [...exactArtists][0], isVariousArtists: false };

  // 仅当 `,` / `&` 左侧本身作为独立歌手出现在同一专辑中时，才按 `,` / `&` 拆出主歌手，
  // 避免把「Simon & Garfunkel」「Earth, Wind & Fire」「Tyler, The Creator」等组合名误截断。
  const exactByLower = new Map<string, string>();
  for (const name of exactArtists) {
    const lower = name.toLowerCase();
    if (!exactByLower.has(lower)) exactByLower.set(lower, name);
  }

  const primaryCounts = new Map<string, number>();
  for (const artist of knownArtists) {
    let primary = artist.split(/\s*[/、]\s*/)[0]?.trim() || artist;
    const softHead = primary.split(/\s*[,&]\s*/)[0]?.trim();
    if (softHead && softHead !== primary) {
      const matched = exactByLower.get(softHead.toLowerCase());
      if (matched !== undefined) {
        primary = matched;
      }
    }
    primaryCounts.set(primary, (primaryCounts.get(primary) || 0) + 1);
  }

  let topArtist = '';
  let topCount = 0;
  for (const [name, count] of primaryCounts) {
    if (count > topCount) {
      topArtist = name;
      topCount = count;
    }
  }

  if (topCount >= Math.ceil(knownArtists.length * 0.55)) {
    return { artist: topArtist, isVariousArtists: false };
  }
  return { artist: '', isVariousArtists: true };
}

function resolveAlbumYear(songs: readonly AlbumSongLike[]): number | null {
  for (const song of songs) {
    if (
      typeof song?.year === 'number' &&
      Number.isFinite(song.year) &&
      song.year > 1900 &&
      song.year < 2200
    ) {
      return song.year;
    }
  }
  return null;
}

interface AlbumBucket<T extends AlbumSongLike> {
  key: string;
  name: string;
  isUnknown: boolean;
  songs: T[];
}

// 将曲库按专辑分组：常规专辑按首字母（拼音/英文）排序，「未知专辑」固定置底
export function groupSongsByAlbum<T extends AlbumSongLike>(
  songs: readonly T[] | null | undefined
): AlbumGroup<T>[] {
  const list = Array.isArray(songs) ? songs : [];
  const buckets = new Map<string, AlbumBucket<T>>();

  for (const song of list) {
    if (!song || typeof song.path !== 'string') continue;
    const key = albumKeyOf(song);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        name: key === UNKNOWN_ALBUM_KEY ? '' : typeof song.album === 'string' ? song.album.trim() : '',
        isUnknown: key === UNKNOWN_ALBUM_KEY,
        songs: [],
      };
      buckets.set(key, bucket);
    }
    bucket.songs.push(song);
  }

  const albums: AlbumGroup<T>[] = [];
  for (const bucket of buckets.values()) {
    const orderedSongs = [...bucket.songs].sort(compareAlbumTracks);
    const { artist, isVariousArtists } = resolveAlbumArtist(orderedSongs);
    albums.push({
      key: bucket.key,
      name: bucket.name,
      isUnknown: bucket.isUnknown,
      artist,
      isVariousArtists,
      year: resolveAlbumYear(orderedSongs),
      songs: orderedSongs,
    });
  }

  albums.sort((a, b) => {
    if (a.isUnknown !== b.isUnknown) return a.isUnknown ? 1 : -1;
    return compareByInitial(a.name, b.name);
  });

  return albums;
}

// 获取指定专辑键下的有序曲目列表（用于重启恢复与曲库同步刷新）
export function albumSongsOf<T extends AlbumSongLike>(
  songs: readonly T[] | null | undefined,
  albumKey: string | null | undefined
): T[] {
  if (typeof albumKey !== 'string' || !albumKey) return [];
  const matched = (Array.isArray(songs) ? songs : []).filter(
    (song) => song && albumKeyOf(song) === albumKey
  );
  return matched.sort(compareAlbumTracks);
}
