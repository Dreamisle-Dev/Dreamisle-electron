// 播放统计浮层:渲染当前歌曲信息/音质规格/计数卡与全曲排行,并处理面板开关与点击播放。
import { t } from '../../shared/i18n.js';
import { state } from './state.js';
import {
  audio,
  playlistDrawer,
  playlistsDrawer,
  statsOverlay,
  btnStatsClose,
  statsVinylCover,
  statsVinylFallback,
  statsSongTitle,
  statsSongArtist,
  statsTier,
  statsAlbum,
  statsBitrate,
  statsSampleRate,
  statsBits,
  statsFullPlays,
  statsLoopPlays,
  statsTotalPlays,
  statsRankedCount,
  statsDailyAvg,
  statsChartList,
  statsEmptyEl,
} from './dom.js';
import { buildRanking, totalPlays, dailyAverage, type PlayStatsData } from '../../shared/stats.js';
import {
  classifyTier,
  formatBitrate,
  formatSampleRate,
  type AudioQualityTier,
} from '../../shared/stats-format.js';
import { resolveSongMeta, type SongMetaLike } from '../../shared/song-metadata.js';
import { escapeHtml } from './helpers.js';
import { playSingleTrackInQueue } from './playlist.js';
import { playSong } from './playback.js';
import {
  closeAlbums,
  closeLyricStage,
  closeOnlineExplore,
  closeSettings,
} from './lazy-overlays.js';
import type { PlayStats, Song } from '../../shared/types.js';

type SongWithMeta = Song & SongMetaLike;

const TIER_LABELS: Record<AudioQualityTier, string> = {
  hires: 'Hi-Res',
  sq: 'SQ',
  hq: 'HQ',
  other: 'Other',
};
const CHART_LIMIT = 20;

// 最近一次从主进程拉取的统计(计数卡与排行渲染共用)
let statsData: PlayStatsData = { plays: {}, meta: {}, firstPlayDate: null };
let closeCleanupTimer: ReturnType<typeof setTimeout> | null = null;
let statsRefreshSeq = 0;

export function isStatsOpen(): boolean {
  return Boolean(statsOverlay?.classList.contains('open'));
}

export function openStats(): void {
  if (closeCleanupTimer !== null) {
    clearTimeout(closeCleanupTimer);
    closeCleanupTimer = null;
  }
  document.body.classList.add('stats-open');
  statsOverlay?.classList.add('open');
  // 互斥:打开统计面板时收起两个抽屉及其他浮层
  playlistDrawer?.classList.remove('open');
  playlistsDrawer?.classList.remove('open');
  closeAlbums();
  closeOnlineExplore();
  closeSettings();
  closeLyricStage();
  syncVinylSpin();
  refreshStats();
}

export function closeStats(): void {
  statsRefreshSeq++;
  document.body.classList.remove('stats-open');
  statsOverlay?.classList.remove('open', 'playing');
  // 等 250ms 淡出结束后再清空封面引用与排行 DOM，避免收起瞬间闪烁同时释放位图/节点
  if (closeCleanupTimer !== null) clearTimeout(closeCleanupTimer);
  closeCleanupTimer = setTimeout(() => {
    closeCleanupTimer = null;
    if (isStatsOpen()) return;
    applyVinylCover(null);
    statsChartList?.replaceChildren();
  }, 280);
}

export function toggleStats(): void {
  if (isStatsOpen()) closeStats();
  else openStats();
}

// 歌曲切换时(playSong / initSongInfo)由 playback.js 调用,保持左栏信息与右栏排行高亮同步
export function onSongChanged(): void {
  if (!isStatsOpen()) return;
  refreshLiveCard();
  syncChartPlayingHighlight();
}

function syncChartPlayingHighlight(): void {
  if (!statsChartList) return;
  const currentPath = state.songs[state.currentIndex]?.path || null;
  statsChartList.querySelectorAll<HTMLElement>('.stats-chart-item').forEach((item) => {
    item.classList.toggle('playing', Boolean(currentPath && item.dataset.path === currentPath));
  });
}

// 封面就绪时由 playback.js 调用,更新唱片贴纸；面板关闭时清掉旧 blob URL 引用
export function onCoverReady(coverUrl: string | null): void {
  if (isStatsOpen()) applyVinylCover(coverUrl);
  else if (statsVinylCover?.getAttribute('src')) applyVinylCover(null);
}

let statsEventsBound = false;

export function bindStatsEvents(): void {
  if (statsEventsBound) return;
  statsEventsBound = true;

  if (btnStatsClose) btnStatsClose.onclick = closeStats;

  // 点击卡片外部遮罩关闭
  statsOverlay?.addEventListener('click', (e: MouseEvent) => {
    if (e.target === statsOverlay) closeStats();
  });

  // 排行行点击:在当前队列内直接切歌；不在当前队列时（本地其他歌单或在线历史曲目）插播并播放
  statsChartList?.addEventListener('click', (e: MouseEvent) => {
    const item = (e.target as Element | null)?.closest<HTMLElement>('.stats-chart-item');
    if (!item || !item.dataset.path) return;
    const targetPath = item.dataset.path;
    const index = state.songs.findIndex((s) => s.path === targetPath);
    if (index >= 0) {
      playSong(index);
      return;
    }
    const candidate = findSongForStatsReplay(targetPath);
    if (candidate) {
      playSingleTrackInQueue(candidate);
    }
  });

  // 歌曲播完计次落盘后刷新面板数据（避免与 ended 上的异步 recordPlay 竞态）
  window.addEventListener('dreamisle:stats-updated', () => {
    if (isStatsOpen()) refreshStats();
  });

  if (statsVinylCover) {
    statsVinylCover.addEventListener('error', () => {
      if (statsVinylCover.getAttribute('src')) applyVinylCover(null);
    });
  }

  // 唱片旋转跟随播放状态
  audio?.addEventListener('play', syncVinylSpin);
  audio?.addEventListener('pause', syncVinylSpin);
  window.addEventListener('dreamisle:song-changed', onSongChanged);
  window.addEventListener('dreamisle:song-meta-updated', () => {
    if (isStatsOpen()) refreshLiveCard();
  });
  window.addEventListener('dreamisle:cover-ready', (e: Event) =>
    onCoverReady((e as CustomEvent<string | null>).detail)
  );
  window.addEventListener('dreamisle:albums-opened', closeStats);
  window.addEventListener('dreamisle:online-opened', closeStats);
  window.addEventListener('dreamisle:language-changed', () => {
    if (isStatsOpen()) {
      refreshLiveCard();
      renderChart(statsData);
    }
  });
}

function normalizeStatsData(stats: PlayStats | PlayStatsData | null | undefined): PlayStatsData {
  if (!stats || typeof stats !== 'object') {
    return { plays: {}, meta: {}, firstPlayDate: null };
  }
  return {
    plays: stats.plays && typeof stats.plays === 'object' ? stats.plays : {},
    meta: stats.meta && typeof stats.meta === 'object' ? stats.meta : {},
    firstPlayDate: stats.firstPlayDate ?? null,
  };
}

async function refreshStats(): Promise<void> {
  const seq = ++statsRefreshSeq;
  try {
    const stats = await window.dreamApi.getStats();
    if (seq !== statsRefreshSeq || !isStatsOpen()) return;
    statsData = normalizeStatsData(stats);
  } catch {
    return;
  }
  refreshLiveCard();
  renderChart(statsData);
}

function syncVinylSpin(): void {
  statsOverlay?.classList.toggle('playing', isStatsOpen() && !audio?.paused);
}

function applyVinylCover(url: string | null): void {
  if (!statsVinylCover || !statsVinylFallback) return;
  if (url) {
    statsVinylCover.src = url;
    statsVinylCover.style.display = 'block';
    statsVinylFallback.style.display = 'none';
  } else {
    statsVinylCover.removeAttribute('src');
    statsVinylCover.style.display = 'none';
    statsVinylFallback.style.display = 'block';
  }
}

function buildLibrarySongMap(): Map<string, SongWithMeta> {
  const map = new Map<string, SongWithMeta>();
  for (const s of (state.librarySongs || []) as SongWithMeta[]) {
    if (s?.path) map.set(s.path, s);
  }
  return map;
}

function refreshLiveCard(): void {
  // 歌单队列的歌曲快照可能缺音质规格字段,按 path 回查曲库完整对象补全并保留原路径
  const currentSong = state.songs[state.currentIndex] as SongWithMeta | undefined;
  const resolved = currentSong ? resolveSongMeta(currentSong, buildLibrarySongMap()) : null;
  const song: SongWithMeta | null =
    currentSong && resolved ? { ...currentSong, ...resolved, path: currentSong.path } : null;
  if (!song) {
    if (statsSongTitle) statsSongTitle.textContent = '--';
    if (statsSongArtist) statsSongArtist.textContent = t('stats.unavailable');
    if (statsTier) {
      statsTier.className = 'stats-tier tier-other';
      statsTier.textContent = '--';
    }
    if (statsAlbum) statsAlbum.textContent = '--';
    if (statsBitrate) statsBitrate.textContent = '--';
    if (statsSampleRate) statsSampleRate.textContent = '--';
    if (statsBits) statsBits.textContent = '--';
    if (statsFullPlays) statsFullPlays.textContent = '0';
    if (statsLoopPlays) statsLoopPlays.textContent = '0';
    applyVinylCover(null);
    return;
  }

  if (statsSongTitle) statsSongTitle.textContent = song.title;
  if (statsSongArtist) statsSongArtist.textContent = song.artist;

  const tier = classifyTier(song);
  if (statsTier) {
    statsTier.className = `stats-tier tier-${tier}`;
    statsTier.textContent = TIER_LABELS[tier];
  }

  if (statsAlbum) statsAlbum.textContent = song.album || '--';
  if (statsBitrate) statsBitrate.textContent = formatBitrate(song.bitrate);
  if (statsSampleRate) statsSampleRate.textContent = formatSampleRate(song.sampleRate);
  if (statsBits) statsBits.textContent = song.bitsPerSample ? `${song.bitsPerSample}-bit` : '--';

  const plays =
    statsData && statsData.plays && typeof statsData.plays === 'object' ? statsData.plays : null;
  const entry =
    plays && typeof song.path === 'string' && Object.hasOwn(plays, song.path) && plays[song.path]
      ? plays[song.path]
      : { full: 0, loop: 0 };
  if (statsFullPlays) statsFullPlays.textContent = String(entry.full ?? 0);
  if (statsLoopPlays) statsLoopPlays.textContent = String(entry.loop ?? 0);

  applyVinylCover(state.currentCoverBlobUrl);
}

function findSongForStatsReplay(targetPath: string): Song | null {
  const fromLib = state.librarySongs.find((s) => s && s.path === targetPath);
  if (fromLib) return fromLib;
  for (const pl of state.playlists || []) {
    const found = (pl.songs || []).find((s) => s && s.path === targetPath);
    if (found) return found;
  }
  const snap =
    statsData?.meta && Object.hasOwn(statsData.meta, targetPath)
      ? statsData.meta[targetPath]
      : null;
  if (snap && targetPath.startsWith('dream-track://') && snap.url) {
    return {
      path: targetPath,
      url: snap.url,
      title: snap.title || targetPath,
      artist: snap.artist || '',
      album: snap.album || null,
      duration:
        typeof snap.duration === 'number' && Number.isFinite(snap.duration) ? snap.duration : null,
      source: 'plugin',
      pluginId: snap.pluginId || undefined,
      trackId: snap.trackId || undefined,
      artworkUrl: snap.artworkUrl || null,
    };
  }
  return null;
}

// 曲库 + 当前队列 + 歌单 + 历史快照元数据索引:排行行始终显示真实歌名/歌手
function buildMetaMap(): Map<string, { title: string; artist: string }> {
  const map = new Map<string, { title: string; artist: string }>();
  for (const s of state.librarySongs) map.set(s.path, { title: s.title, artist: s.artist });
  for (const pl of state.playlists || []) {
    for (const s of pl.songs || []) {
      if (s?.path && !map.has(s.path)) map.set(s.path, { title: s.title, artist: s.artist });
    }
  }
  for (const s of state.songs || []) {
    if (s?.path && !map.has(s.path)) map.set(s.path, { title: s.title, artist: s.artist });
  }
  for (const [path, snap] of Object.entries(statsData?.meta || {})) {
    if (path && snap?.title && !map.has(path)) {
      map.set(path, { title: snap.title, artist: snap.artist || '' });
    }
  }
  return map;
}

function renderChart(stats: PlayStatsData): void {
  const safeStats = normalizeStatsData(stats);
  const ranking = buildRanking(safeStats);
  if (statsTotalPlays) statsTotalPlays.textContent = String(totalPlays(safeStats));
  if (statsRankedCount) statsRankedCount.textContent = String(ranking.length);
  if (statsDailyAvg) statsDailyAvg.textContent = String(dailyAverage(safeStats, Date.now()));

  if (!statsChartList || !statsEmptyEl) return;

  if (ranking.length === 0) {
    statsChartList.innerHTML = '';
    statsEmptyEl.hidden = false;
    return;
  }
  statsEmptyEl.hidden = true;

  const metaMap = buildMetaMap();
  const currentPath = state.songs[state.currentIndex] ? state.songs[state.currentIndex].path : null;
  const max = ranking[0].total;

  statsChartList.innerHTML = ranking
    .slice(0, CHART_LIMIT)
    .map((r, i) => {
      const meta = metaMap.get(r.path);
      const title = meta ? meta.title : r.path.replace(/^.*[\\/]/, '');
      const artist = meta ? meta.artist : '';
      const playing = r.path === currentPath ? ' playing' : '';
      const rankClass = i < 3 ? ` r${i + 1}` : '';
      const width = Math.max(4, Math.round((r.total / max) * 100));
      return `
        <li class="stats-chart-item${playing}" data-path="${escapeHtml(r.path)}">
          <span class="stats-rank${rankClass}">${String(i + 1).padStart(2, '0')}</span>
          <div class="stats-chart-song">
            <div class="stats-chart-song-top">
              <span class="stats-chart-name">${escapeHtml(title)}</span>
              <span class="stats-chart-count"><b>${escapeHtml(r.total)}</b> ${t('stats.timesUnit')}</span>
            </div>
            <div class="stats-chart-artist">${escapeHtml(artist)}</div>
            <div class="stats-chart-bar"><i style="--w:${Number(width) || 4}%"></i></div>
          </div>
        </li>`;
    })
    .join('');
}
