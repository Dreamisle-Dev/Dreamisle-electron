// 歌曲元数据补全:歌单快照与曲库缓存之间的按 path 回填/回查

export interface SongMetaLike {
  path?: string;
  album?: string | null;
  bitrate?: number | null;
  sampleRate?: number | null;
  bitsPerSample?: number | null;
  codec?: string | null;
  year?: number | null;
  trackNo?: number | null;
  discNo?: number | null;
}

type BackfillField =
  | 'album'
  | 'bitrate'
  | 'sampleRate'
  | 'bitsPerSample'
  | 'codec'
  | 'year'
  | 'trackNo'
  | 'discNo';

const BACKFILL_FIELDS: readonly BackfillField[] = [
  'album',
  'bitrate',
  'sampleRate',
  'bitsPerSample',
  'codec',
  'year',
  'trackNo',
  'discNo',
];

// 按 path 用曲库新数据整对象替换歌单旧快照;曲库中已不存在的歌曲保持原样
export function mergeSongsByPath<T extends SongMetaLike, U extends SongMetaLike = T>(
  playlistSongs: readonly T[] | null | undefined,
  freshSongs: readonly U[] | null | undefined
): Array<T | U> {
  const byPath = new Map<string, U>();
  for (const s of Array.isArray(freshSongs) ? freshSongs : []) {
    if (s && typeof s.path === 'string') byPath.set(s.path, s);
  }
  return (Array.isArray(playlistSongs) ? playlistSongs : []).map((s) =>
    s && typeof s.path === 'string' ? byPath.get(s.path) || s : s
  );
}

// 歌曲对象缺元数据字段（旧缓存快照或未含音质规格字段）时按 path 回查曲库补全
export function resolveSongMeta<T extends SongMetaLike | null | undefined>(
  song: T,
  metaByPath: ReadonlyMap<string, SongMetaLike> | null | undefined
): T {
  if (!song || typeof song !== 'object') return song;
  if (!(metaByPath instanceof Map)) return song;
  const found = typeof song.path === 'string' ? metaByPath.get(song.path) : undefined;
  if (!found || typeof found !== 'object') return song;

  const songRecord = song as Record<string, unknown>;
  const foundRecord = found as Record<string, unknown>;
  let merged: Record<string, unknown> | null = null;
  for (const field of BACKFILL_FIELDS) {
    if (songRecord[field] === undefined && foundRecord[field] !== undefined) {
      if (!merged) merged = { ...songRecord };
      merged[field] = foundRecord[field];
    }
  }
  return (merged || song) as T;
}
