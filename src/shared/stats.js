// stats 结构:{ plays: { [path]: { full, loop } }, meta?: { [path]: SongSnapshot }, firstPlayDate: timestamp | null }

export function emptyStats() {
  return { plays: {}, meta: {}, firstPlayDate: null };
}

function sanitizeStatsMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.title !== 'string' || !raw.title.trim()) return null;
  const out = {
    title: raw.title.slice(0, 500),
    artist: typeof raw.artist === 'string' ? raw.artist.slice(0, 500) : '',
  };
  if (typeof raw.album === 'string' && raw.album) out.album = raw.album.slice(0, 500);
  if (Number.isFinite(raw.duration) && raw.duration >= 0) out.duration = Math.round(raw.duration);
  if (typeof raw.url === 'string' && raw.url) out.url = raw.url.slice(0, 2048);
  if (typeof raw.pluginId === 'string' && raw.pluginId) out.pluginId = raw.pluginId.slice(0, 128);
  if (typeof raw.trackId === 'string' && raw.trackId) out.trackId = raw.trackId.slice(0, 256);
  if (typeof raw.artworkUrl === 'string' && /^https?:\/\//i.test(raw.artworkUrl)) {
    out.artworkUrl = raw.artworkUrl.slice(0, 2048);
  }
  if (raw.source === 'plugin') out.source = 'plugin';
  return out;
}

// 记录一次播放:kind 为 'full'(完整播放)或 'loop'(单曲循环重播)。返回新对象,不修改入参。
export function recordPlay(stats, path, kind, now, songMeta = null) {
  if (typeof path !== 'string' || (kind !== 'full' && kind !== 'loop')) return stats;
  const rawPlays = stats && stats.plays && typeof stats.plays === 'object' ? stats.plays : {};
  const prev =
    Object.hasOwn(rawPlays, path) && rawPlays[path] ? rawPlays[path] : { full: 0, loop: 0 };
  const prevFull = Number.isFinite(prev.full) ? prev.full : 0;
  const prevLoop = Number.isFinite(prev.loop) ? prev.loop : 0;
  const plays = { ...rawPlays };
  Object.defineProperty(plays, path, {
    value: {
      full: prevFull + (kind === 'full' ? 1 : 0),
      loop: prevLoop + (kind === 'loop' ? 1 : 0),
    },
    enumerable: true,
    writable: true,
    configurable: true,
  });

  const rawMeta = stats && stats.meta && typeof stats.meta === 'object' ? stats.meta : {};
  const meta = { ...rawMeta };
  if (path.startsWith('dream-track://')) {
    const clean = sanitizeStatsMeta(songMeta);
    if (clean) {
      Object.defineProperty(meta, path, {
        value: clean,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  return { plays, meta, firstPlayDate: stats?.firstPlayDate ?? now };
}

// 清理已不在音乐库中的本地歌曲记录（在线插件曲目 dream-track:// 予以保留）
export function pruneStats(stats, validPaths) {
  const plays = {};
  for (const [path, entry] of Object.entries(stats.plays || {})) {
    if (path.startsWith('dream-track://') || validPaths.has(path)) plays[path] = entry;
  }
  const meta = {};
  for (const [path, entry] of Object.entries(stats.meta || {})) {
    if (Object.hasOwn(plays, path)) meta[path] = entry;
  }
  return { plays, meta, firstPlayDate: stats.firstPlayDate };
}

// 按完整播放次数降序的排行,仅包含有计数的歌曲。
// 单曲循环重播同样伴随一次完整播放(full),loop 只是分类信息,不叠加进 total,避免双重计数。
export function buildRanking(stats) {
  return Object.entries(stats.plays)
    .map(([path, { full, loop }]) => ({ path, full, loop, total: full }))
    .sort((a, b) => b.total - a.total);
}

export function totalPlays(stats) {
  return Object.values(stats.plays).reduce((sum, e) => sum + e.full, 0);
}

const DAY_MS = 86_400_000;

// 日均播放:自首次记录起的天数(不足一天按 1 天计),保留 1 位小数
export function dailyAverage(stats, now) {
  if (!stats.firstPlayDate) return 0;
  const days = Math.max(1, Math.ceil((now - stats.firstPlayDate) / DAY_MS));
  return Math.round((totalPlays(stats) / days) * 10) / 10;
}
