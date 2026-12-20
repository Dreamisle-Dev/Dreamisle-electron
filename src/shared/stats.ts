// stats 结构:{ plays: { [path]: { full, loop } }, meta?: { [path]: SongSnapshot }, firstPlayDate: timestamp | null }
import type { PlayRecordKind } from './types.js';

export interface PlayCountEntry {
  full: number;
  loop: number;
}

export interface StatsSongMeta {
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  url?: string;
  pluginId?: string;
  trackId?: string;
  artworkUrl?: string;
  source?: 'plugin';
}

export interface PlayStatsData {
  plays: Record<string, PlayCountEntry>;
  meta: Record<string, StatsSongMeta>;
  firstPlayDate: number | null;
}

export interface PlayStatsInput {
  plays?: Record<string, Partial<PlayCountEntry> | null | undefined> | null;
  meta?: Record<string, StatsSongMeta> | null;
  firstPlayDate?: number | null;
}

export interface PlayRankingItem {
  path: string;
  full: number;
  loop: number;
  total: number;
}

export function emptyStats(): PlayStatsData {
  return { plays: {}, meta: {}, firstPlayDate: null };
}

function sanitizeStatsMeta(raw: unknown): StatsSongMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  if (typeof src.title !== 'string' || !src.title.trim()) return null;
  const out: StatsSongMeta = {
    title: src.title.slice(0, 500),
    artist: typeof src.artist === 'string' ? src.artist.slice(0, 500) : '',
  };
  if (typeof src.album === 'string' && src.album) out.album = src.album.slice(0, 500);
  if (typeof src.duration === 'number' && Number.isFinite(src.duration) && src.duration >= 0) {
    out.duration = Math.round(src.duration);
  }
  if (typeof src.url === 'string' && src.url) out.url = src.url.slice(0, 2048);
  if (typeof src.pluginId === 'string' && src.pluginId) out.pluginId = src.pluginId.slice(0, 128);
  if (typeof src.trackId === 'string' && src.trackId) out.trackId = src.trackId.slice(0, 256);
  if (typeof src.artworkUrl === 'string' && /^https?:\/\//i.test(src.artworkUrl)) {
    out.artworkUrl = src.artworkUrl.slice(0, 2048);
  }
  if (src.source === 'plugin') out.source = 'plugin';
  return out;
}

// 记录一次播放:kind 为 'full'(完整播放)或 'loop'(单曲循环重播)。返回新对象,不修改入参。
export function recordPlay(
  stats: PlayStatsInput | null | undefined,
  path: string,
  kind: PlayRecordKind,
  now: number,
  songMeta: unknown = null
): PlayStatsData {
  if (typeof path !== 'string' || (kind !== 'full' && kind !== 'loop')) {
    return stats as PlayStatsData;
  }
  const rawPlays =
    stats && stats.plays && typeof stats.plays === 'object' ? stats.plays : {};
  const prev =
    Object.hasOwn(rawPlays, path) && rawPlays[path] ? rawPlays[path] : { full: 0, loop: 0 };
  const prevFull = typeof prev.full === 'number' && Number.isFinite(prev.full) ? prev.full : 0;
  const prevLoop = typeof prev.loop === 'number' && Number.isFinite(prev.loop) ? prev.loop : 0;
  const plays = { ...rawPlays } as Record<string, PlayCountEntry>;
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
  const meta: Record<string, StatsSongMeta> = { ...rawMeta };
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

function defineDataProp<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

// 清理已不在音乐库中的本地歌曲记录（在线插件曲目 dream-track:// 予以保留）
export function pruneStats(
  stats: PlayStatsInput | null | undefined,
  validPaths: ReadonlySet<string> | null | undefined
): PlayStatsData {
  const rawPlays =
    stats && stats.plays && typeof stats.plays === 'object' ? stats.plays : {};
  const rawMeta = stats && stats.meta && typeof stats.meta === 'object' ? stats.meta : {};
  const valid = validPaths instanceof Set ? validPaths : new Set<string>();
  const plays: Record<string, PlayCountEntry> = {};
  for (const [path, entry] of Object.entries(rawPlays)) {
    if (path.startsWith('dream-track://') || valid.has(path)) {
      defineDataProp(plays, path, entry as PlayCountEntry);
    }
  }
  const meta: Record<string, StatsSongMeta> = {};
  for (const [path, entry] of Object.entries(rawMeta)) {
    if (Object.hasOwn(plays, path)) {
      defineDataProp(meta, path, entry);
    }
  }
  return { plays, meta, firstPlayDate: stats?.firstPlayDate ?? null };
}

// 按完整播放次数降序的排行,仅包含有计数的歌曲。
// 单曲循环重播同样伴随一次完整播放(full),loop 只是分类信息,不叠加进 total,避免双重计数。
export function buildRanking(stats: PlayStatsInput | null | undefined): PlayRankingItem[] {
  if (!stats || typeof stats !== 'object' || !stats.plays || typeof stats.plays !== 'object') {
    return [];
  }
  return Object.entries(stats.plays)
    .map(([path, entry]) => {
      const full = typeof entry?.full === 'number' && Number.isFinite(entry.full) ? entry.full : 0;
      const loop = typeof entry?.loop === 'number' && Number.isFinite(entry.loop) ? entry.loop : 0;
      return { path, full, loop, total: full };
    })
    .filter((item) => item.full > 0)
    .sort((a, b) => b.total - a.total);
}

export function totalPlays(stats: PlayStatsInput | null | undefined): number {
  if (!stats || typeof stats !== 'object' || !stats.plays || typeof stats.plays !== 'object') {
    return 0;
  }
  return Object.values(stats.plays).reduce(
    (sum, entry) =>
      sum +
      (typeof entry?.full === 'number' && Number.isFinite(entry.full) && entry.full > 0
        ? entry.full
        : 0),
    0
  );
}

const DAY_MS = 86_400_000;

function startOfLocalDayUtc(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

// 日均播放:自首次记录起的自然日天数(含首尾两天,跨夏令时也精确),保留 1 位小数
export function dailyAverage(stats: PlayStatsInput | null | undefined, now = Date.now()): number {
  if (
    !stats ||
    typeof stats !== 'object' ||
    typeof stats.firstPlayDate !== 'number' ||
    !Number.isFinite(stats.firstPlayDate)
  ) {
    return 0;
  }
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const days = Math.max(
    1,
    Math.round((startOfLocalDayUtc(safeNow) - startOfLocalDayUtc(stats.firstPlayDate)) / DAY_MS) + 1
  );
  return Math.round((totalPlays(stats) / days) * 10) / 10;
}
