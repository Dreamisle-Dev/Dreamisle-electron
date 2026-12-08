// 歌曲元数据补全:歌单快照与曲库缓存之间的按 path 回填/回查

const BACKFILL_FIELDS = [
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
export function mergeSongsByPath(playlistSongs, freshSongs) {
  const byPath = new Map();
  for (const s of Array.isArray(freshSongs) ? freshSongs : []) {
    if (s && typeof s.path === 'string') byPath.set(s.path, s);
  }
  return (Array.isArray(playlistSongs) ? playlistSongs : []).map((s) =>
    s && typeof s.path === 'string' ? byPath.get(s.path) || s : s
  );
}

// 歌曲对象缺元数据字段（旧缓存快照或未含音质规格字段）时按 path 回查曲库补全
export function resolveSongMeta(song, metaByPath) {
  if (!song || typeof song !== 'object') return song;
  if (!(metaByPath instanceof Map)) return song;
  const found = metaByPath.get(song.path);
  if (!found || typeof found !== 'object') return song;

  let merged = null;
  for (const field of BACKFILL_FIELDS) {
    if (song[field] === undefined && found[field] !== undefined) {
      if (!merged) merged = { ...song };
      merged[field] = found[field];
    }
  }
  return merged || song;
}
