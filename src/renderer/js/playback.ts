import { t } from '../../shared/i18n.js';
import { state } from './state.js';
import {
  audio,
  coverContainer,
  coverImg,
  defaultCover,
  barThumb,
  volumeHud,
  titleEl,
  artistEl,
  albumEl,
  currentTimeEl,
  totalTimeEl,
  vizWrap,
  vizHoverLine,
  vizTooltip,
  vizTooltipTime,
  vizTooltipLyric,
  miniProgress,
  btnPlay,
  btnMode,
  iconLoop,
  iconOne,
  iconShuffle,
} from './dom.js';
import { formatTime, showSyncToast } from './helpers.js';
import { updateVirtualList } from './playlist.js';
import { loadAndRenderLyrics, syncLyrics, getLyricPreviewAt } from './lyrics.js';
import { updateThemeColor, updateProgressStyle } from './theme.js';
import { buildPlaybackState } from '../../shared/taskbar-lyrics-document.js';
import { createShuffleSession } from '../../shared/shuffle.js';
import type {
  DreamApi,
  PlaybackState,
  PlayModeIndex,
  PluginStreamErrorEvent,
  PluginStreamMetaEvent,
  PluginSummary,
  SerializedPluginError,
  Song,
  SongSnapshot,
} from '../../shared/types.js';

export interface SyncShuffleOnInsertOptions {
  playNext?: boolean;
  deferPrefetch?: boolean;
}

export interface ResumeOrPlayOptions {
  seekToSec?: number | null;
}

export interface InitSongInfoOptions {
  preloadedCoverUrl?: string | null;
  preloadedLyrics?: unknown;
}

export interface PlaySongOptions {
  fromShuffle?: boolean;
}

interface ReloadOnlineStreamOptions {
  resumeAt?: number;
  isAuto?: boolean;
}

interface LifecycleTrack {
  uri: string;
  source: 'plugin' | 'local';
  pluginId?: string;
  title: string;
  artist: string;
  album: string | null;
  duration: number | null;
}

interface StreamErrorRecord {
  songUri: string;
  code: string;
  at: number;
}

interface StreamMetaPatch {
  bitrate?: number | null;
  sampleRate?: number | null;
  bitsPerSample?: number | null;
  codec?: string | null;
}

type SongWithCodec = Song & { codec?: string | null };

interface PluginWithManifest extends PluginSummary {
  manifest?: {
    capabilities?: string[];
  };
}

type RawStreamErrorEvent = PluginStreamErrorEvent & {
  songUri?: string;
  error?: Partial<SerializedPluginError>;
};

type RawStreamMetaEvent = PluginStreamMetaEvent & {
  songUri?: string;
  meta?: StreamMetaPatch | null;
};

const shuffleSession = createShuffleSession();

export function resetShuffle(): void {
  shuffleSession.reset();
}

export function syncShuffleCurrent(index: number = state.currentIndex): void {
  if (state.playMode === 2 && state.songs.length > 0 && index >= 0) {
    shuffleSession.syncCurrent(state.songs, index);
  }
}

export function isShuffleNext(targetIndex: number): boolean {
  return state.playMode === 2 && shuffleSession.isNext(targetIndex);
}

export function pinShuffleNext(targetIndex: number): void {
  if (state.playMode === 2) {
    shuffleSession.pinNext(state.songs, state.currentIndex, targetIndex);
  }
  syncAudioPrefetchQueue();
}

export function syncShuffleOnReorder(from: number, to: number): void {
  shuffleSession.onQueueReorder(from, to);
  syncAudioPrefetchQueue();
}

export function syncShuffleOnMoveToNext(from: number, to: number): void {
  if (state.playMode === 2) {
    shuffleSession.onQueueMoveToNext(state.songs, state.currentIndex, from, to);
  } else {
    shuffleSession.onQueueReorder(from, to);
  }
  syncAudioPrefetchQueue();
}

export function syncShuffleOnInsert(
  insertAt: number,
  { playNext = false, deferPrefetch = false }: SyncShuffleOnInsertOptions = {}
): void {
  if (state.playMode === 2) {
    shuffleSession.onQueueInsert(state.songs, state.currentIndex, insertAt, { playNext });
  } else {
    shuffleSession.reset();
  }
  if (!deferPrefetch) syncAudioPrefetchQueue();
}

export function syncShuffleOnRemove(removedIndex: number): void {
  shuffleSession.onQueueRemove(removedIndex);
  syncAudioPrefetchQueue();
}

// 同步主进程在线音频预载队列：遵循顺序/随机/单曲循环模式，严格让位于当前播放曲目，弱网切歌零等待
function getUpcomingOnlineSongs(maxCount = 2): Song[] {
  const len = state.songs.length;
  const cur = state.currentIndex;
  if (len <= 1 || cur < 0 || cur >= len) return [];
  // 单曲循环时当前曲目已完整缓存在磁盘，无需额外预载下一首
  if (state.playMode === 1) return [];

  let candidates: Song[];
  if (state.playMode === 2) {
    candidates = shuffleSession
      .peekNeighbors(state.songs, cur, { nextCount: maxCount, prevCount: 0 })
      .map((i) => state.songs[i])
      .filter((s): s is Song => Boolean(s));
  } else {
    candidates = [];
    const seen = new Set<number>([cur]);
    for (let offset = 1; offset <= maxCount; offset++) {
      const idx = (cur + offset) % len;
      if (!seen.has(idx)) {
        seen.add(idx);
        if (state.songs[idx]) candidates.push(state.songs[idx]);
      }
    }
  }

  return candidates.filter(
    (s) =>
      s &&
      (s.source === 'plugin' || (typeof s.path === 'string' && s.path.startsWith('dream-track://')))
  );
}

export function syncAudioPrefetchQueue(): void {
  if (!window.dreamApi?.plugins?.setPrefetchQueue) return;
  const current = state.songs[state.currentIndex] || null;
  const upcoming = getUpcomingOnlineSongs(2);
  window.dreamApi.plugins.setPrefetchQueue(current?.path || null, upcoming);
}

// 默认音量 100%；启动恢复播放状态时如果存过音量，会用保存值覆盖
audio.volume = 1;

// 任务栏歌词播放状态：timeupdate 约 4Hz，再节流到 ≥200ms；切歌/暂停/跳转时强制补一拍。
const TASKBAR_PLAYBACK_MIN_INTERVAL_MS = 200;
let lastTaskbarPlaybackAt = -Infinity;

export function pushTaskbarPlayback(force = false): void {
  const song = state.songs[state.currentIndex];
  if (!song) return;

  const now = performance.now();
  if (!force && now - lastTaskbarPlaybackAt < TASKBAR_PLAYBACK_MIN_INTERVAL_MS) return;
  lastTaskbarPlaybackAt = now;

  window.dreamApi.updateTaskbarLyricsPlayback(
    buildPlaybackState(song, {
      currentTimeSec: audio.currentTime,
      playing: !audio.paused,
      rate: audio.playbackRate || 1,
    })
  );
}

// 拖动进度条直接拖到末尾会触发 ended,此类不计入完整播放:记录最近一次 seek 时间用于过滤
let lastSeekAt = 0;

function setBufferingState(isBuffering: boolean): void {
  if (btnPlay) btnPlay.classList.toggle('is-buffering', Boolean(isBuffering));
}

function buildRecordPlayMeta(song: Song | null | undefined): SongSnapshot | null {
  if (!song || !song.path?.startsWith('dream-track://')) return null;
  return {
    title: song.title || '',
    artist: song.artist || '',
    album: song.album || null,
    duration:
      typeof song.duration === 'number' && Number.isFinite(song.duration) ? song.duration : null,
    url: song.url || '',
    source: 'plugin',
    pluginId: song.pluginId || null,
    trackId: song.trackId || null,
    artworkUrl: song.artworkUrl || null,
  } as unknown as SongSnapshot;
}

// 系统媒体控制（Windows SMTC / 媒体键）。媒体键行为加在下面的 setActionHandler 里，
// 不要另用 globalShortcut 注册 —— 会和这条管道抢，表现为系统浮层不出现。
const mediaSession: MediaSession | null = navigator.mediaSession || null;

function setMediaMetadata(song: Song | null | undefined, coverUrl?: string | null): void {
  if (!mediaSession || !song) return;
  mediaSession.metadata = new MediaMetadata({
    title: song.title || '',
    artist: song.artist || '',
    album: song.album || '',
    // 封面是 blob: URL —— Chromium 自己解码成位图交给系统，不用落地成文件
    artwork: coverUrl ? [{ src: coverUrl, sizes: '512x512' }] : [],
  });
}

function setPlaybackState(isPlaying: boolean): void {
  if (!mediaSession) return;
  mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
}

// 系统浮层的进度条。position 必须落在 [0, duration] 内，否则 setPositionState 会抛 ——
// 切歌瞬间 currentTime 和 duration 会短暂对不上，所以每次都夹一下。
function setPositionState(): void {
  if (!mediaSession || !mediaSession.setPositionState) return;
  if (!audio.duration || !Number.isFinite(audio.duration)) return;
  try {
    mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: audio.playbackRate,
      position: Math.min(Math.max(audio.currentTime, 0), audio.duration),
    });
  } catch {
    // ignore invalid position state
  }
}

function clearNullCoverCacheEntries(): void {
  for (const [k, v] of [...coverUrlCache.entries()]) {
    if (!v) coverUrlCache.delete(k);
  }
}

// 歌名/歌手/专辑三行一起写。主窗口的传输条只显示前两行（.bar-album 平时 display:none），
// 小窗三行都显示 —— 所以凡是改这几行的地方都得走这里，
// 否则小窗的专辑行会留着上一首的内容。
function setTrackInfo(song: Song): void {
  titleEl.innerText = song.title;
  artistEl.innerText = song.artist;
  albumEl.innerText = song.album || '';
}

// 切语言后恢复动态曲目信息：barArtist 不再挂 data-i18n，避免被 applyLang 覆盖；
// 空库则回到当前语言的“等待音乐中”。
window.addEventListener('dreamisle:language-changed', () => {
  const song = state.songs[state.currentIndex];
  if (song) setTrackInfo(song);
  else artistEl.innerText = t('app.waitingForMusic');
});

function toLifecycleTrack(song: Song | null | undefined): LifecycleTrack | null {
  if (!song || typeof song.path !== 'string') return null;
  const isPlugin = song.source === 'plugin' || song.path.startsWith('dream-track://');
  return {
    uri: song.path,
    source: isPlugin ? 'plugin' : 'local',
    pluginId: isPlugin ? song.pluginId : undefined,
    title: song.title || '',
    artist: song.artist || '',
    album: song.album || null,
    duration:
      typeof song.duration === 'number' && Number.isFinite(song.duration) ? song.duration : null,
  };
}

function emitPluginPlaybackState(): void {
  const payload = {
    playing: !audio.paused,
    currentTimeSec: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
    durationSec: Number.isFinite(audio.duration) ? audio.duration : 0,
  };
  window.dreamApi.plugins?.emitPlaybackState(
    payload as unknown as Parameters<DreamApi['plugins']['emitPlaybackState']>[0]
  );
}

// 为 dream-media:// 在线代理流开启 CORS anonymous，使 Web Audio FFT 频谱与均衡器免遭跨源静音；
// 本地 file:// 曲目移除 crossorigin 属性，避免 file:// 协议无 CORS 响应头导致加载失败；
// 其余未在白名单内的协议或空值直接清空音频源，避免加载未代理外链或 "undefined"。
function setAudioSource(url: string | null | undefined): boolean {
  const isValid =
    typeof url === 'string' && (url.startsWith('file://') || url.startsWith('dream-media://'));
  if (!isValid) {
    audio.removeAttribute('crossorigin');
    audio.removeAttribute('src');
    audio.load();
    return false;
  }
  if (url.startsWith('dream-media://')) {
    audio.crossOrigin = 'anonymous';
  } else {
    audio.removeAttribute('crossorigin');
  }
  audio.src = url;
  return true;
}

// 单调递增播放请求令牌：快速连切时旧曲目的 play() 被浏览器 AbortError 或滞后失败，绝不覆盖新曲目的播放/缓冲态
let playRequestToken = 0;

// 在线音频弱网阻塞看门狗与断点重载恢复状态：
// 弱网丢包/黑洞阻塞下浏览器往往无错误事件，或流中断后 <audio> 进入 audio.error != null 终态，
// 仅调 audio.play() 无法恢复；必须检测卡滞并携带递增 ?retry= 原地重载流，loadedmetadata 后无缝跳回断点。
const STALL_WATCHDOG_INTERVAL_MS = 1500;
const STALL_RECOVERY_THRESHOLD_MS = 10000;
const MAX_AUTO_STALL_RECOVERIES = 2;
const NON_RETRYABLE_STREAM_CODES = new Set<string>([
  'AUTH_REQUIRED',
  'VIP_REQUIRED',
  'GEO_BLOCKED',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'INVALID_CONFIG',
  'UNSUPPORTED',
]);

let streamRetrySeq = 0;
let streamInterrupted = false;
let streamResumeTimeSec = 0;
let pendingSeekAfterReload: number | null = null;
let autoStallRecoveryCount = 0;
let stallWatchdogTimer: ReturnType<typeof setInterval> | null = null;
let autoRecoverTimer: ReturnType<typeof setTimeout> | null = null;
let lastProgressWallMs = 0;
let lastProgressAudioTime = -1;
let userWantsPlaying = false;
let lastStreamError: StreamErrorRecord | null = null; // { songUri, code, at }

function isOnlineSong(song: Song | null | undefined): song is Song {
  return Boolean(
    song &&
    (song.source === 'plugin' ||
      (typeof song.path === 'string' && song.path.startsWith('dream-track://')) ||
      (typeof song.url === 'string' && song.url.startsWith('dream-media://')))
  );
}

function buildRetryMediaUrl(baseUrl: string, retryId: number): string {
  if (typeof baseUrl !== 'string' || !baseUrl.startsWith('dream-media://')) return baseUrl;
  try {
    const u = new URL(baseUrl);
    u.searchParams.set('retry', String(retryId));
    return u.href;
  } catch {
    const sep = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${sep}retry=${retryId}`;
  }
}

function stopStallWatchdog(): void {
  if (stallWatchdogTimer !== null) {
    clearInterval(stallWatchdogTimer);
    stallWatchdogTimer = null;
  }
  if (autoRecoverTimer !== null) {
    clearTimeout(autoRecoverTimer);
    autoRecoverTimer = null;
  }
}

function resetStreamRecoveryState(): void {
  stopStallWatchdog();
  streamInterrupted = false;
  streamResumeTimeSec = 0;
  pendingSeekAfterReload = null;
  autoStallRecoveryCount = 0;
  lastProgressWallMs = 0;
  lastProgressAudioTime = -1;
  lastStreamError = null;
}

function markStreamProgress(currentSec: number): void {
  lastProgressWallMs = Date.now();
  if (Number.isFinite(currentSec) && currentSec >= 0) {
    lastProgressAudioTime = currentSec;
    if (currentSec > 0.25) {
      streamResumeTimeSec = currentSec;
    }
  }
}

function reloadCurrentOnlineStream({
  resumeAt = 0,
  isAuto = false,
}: ReloadOnlineStreamOptions = {}): boolean {
  const song = state.songs[state.currentIndex];
  if (!isOnlineSong(song) || !song.url) return false;

  if (autoRecoverTimer !== null) {
    clearTimeout(autoRecoverTimer);
    autoRecoverTimer = null;
  }

  window.dreamApi.plugins?.registerTracks([song]);
  const targetSec = Number.isFinite(resumeAt) && resumeAt > 0.25 ? resumeAt : 0;
  pendingSeekAfterReload = targetSec > 0 ? targetSec : null;
  streamResumeTimeSec = targetSec;
  streamInterrupted = false;
  if (!isAuto) {
    autoStallRecoveryCount = 0;
    lastStreamError = null;
  }

  const retryUrl = buildRetryMediaUrl(song.url, ++streamRetrySeq);
  const hasSource = setAudioSource(retryUrl);
  if (!hasSource) {
    userWantsPlaying = false;
    stopStallWatchdog();
    setBufferingState(false);
    updatePlayButton(false);
    return false;
  }

  userWantsPlaying = true;
  setBufferingState(true);
  updatePlayButton(true);
  lastProgressWallMs = Date.now();
  lastProgressAudioTime = targetSec;
  startStallWatchdog();
  requestAudioPlay();
  return true;
}

function startStallWatchdog(): void {
  if (stallWatchdogTimer !== null) return;
  if (!lastProgressWallMs) {
    lastProgressWallMs = Date.now();
    lastProgressAudioTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  }
  stallWatchdogTimer = setInterval(() => {
    const song = state.songs[state.currentIndex];
    if (!userWantsPlaying || state.isDragging || !isOnlineSong(song)) {
      stopStallWatchdog();
      return;
    }
    // 若浏览器在阻塞期间自行停在 paused/error 态，但用户意图仍在播放，也纳入看门狗检查
    const curSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    if (!audio.paused && Math.abs(curSec - lastProgressAudioTime) > 0.05) {
      markStreamProgress(curSec);
      autoStallRecoveryCount = 0;
      return;
    }
    const stalledMs = Date.now() - lastProgressWallMs;
    if (stalledMs < STALL_RECOVERY_THRESHOLD_MS) return;

    const checkpoint = Math.max(curSec, streamResumeTimeSec);
    if (autoStallRecoveryCount < MAX_AUTO_STALL_RECOVERIES) {
      autoStallRecoveryCount++;
      reloadCurrentOnlineStream({ resumeAt: checkpoint, isAuto: true });
      return;
    }

    // 自动重连耗尽：停止空转并保留断点，明确提示弱网，待网络恢复后用户点播放即可原地续播
    stopStallWatchdog();
    userWantsPlaying = false;
    streamInterrupted = true;
    streamResumeTimeSec = checkpoint;
    playRequestToken++;
    audio.pause();
    setBufferingState(false);
    updatePlayButton(false);
    showSyncToast(t('plugins.err.NETWORK_ERROR'));
  }, STALL_WATCHDOG_INTERVAL_MS);
}

function requestAudioPlay(): Promise<void> {
  const token = ++playRequestToken;
  return audio.play().catch((err: unknown) => {
    const errObj = err as { name?: string } | null | undefined;
    if (errObj?.name === 'AbortError' || token !== playRequestToken) return;
    const song = state.songs[state.currentIndex];
    if (isOnlineSong(song)) {
      streamInterrupted = true;
      const curSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      if (curSec > streamResumeTimeSec) streamResumeTimeSec = curSec;
    }
    userWantsPlaying = false;
    stopStallWatchdog();
    setBufferingState(false);
    updatePlayButton(false);
  });
}

/**
 * 统一恢复/起播入口（供主播放键、空格、托盘、MediaSession、专辑墙、歌词点击与插件播控共用）：
 * 若当前在线曲目处于报错态、断流态或无源态，自动从断点重载 dream-media:// 流，杜绝“点播放没反应、必须切歌”。
 */
export function resumeOrPlayCurrent({ seekToSec = null }: ResumeOrPlayOptions = {}): boolean {
  if (state.songs.length === 0) return false;
  if (state.currentIndex === -1) {
    playSong(0);
    return true;
  }

  const song = state.songs[state.currentIndex];
  const online = isOnlineSong(song);
  const currentSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const hasSeekTarget =
    typeof seekToSec === 'number' && Number.isFinite(seekToSec) && seekToSec >= 0;
  const targetSec = hasSeekTarget ? seekToSec : Math.max(currentSec, streamResumeTimeSec);

  const needsReload =
    online &&
    (streamInterrupted ||
      audio.error !== null ||
      audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE ||
      audio.readyState === HTMLMediaElement.HAVE_NOTHING ||
      !audio.getAttribute('src'));

  if (needsReload) {
    return reloadCurrentOnlineStream({ resumeAt: targetSec, isAuto: false });
  }

  if (hasSeekTarget) {
    audio.currentTime = seekToSec;
    streamResumeTimeSec = seekToSec;
  }

  autoStallRecoveryCount = 0;
  userWantsPlaying = true;
  updatePlayButton(true);
  if (online) {
    markStreamProgress(Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
    startStallWatchdog();
  }
  requestAudioPlay();
  return true;
}

export function pausePlayback(): void {
  userWantsPlaying = false;
  stopStallWatchdog();
  playRequestToken++;
  audio.pause();
  setBufferingState(false);
  updatePlayButton(false);
}

export function togglePlayPause(): boolean {
  if (audio.paused || streamInterrupted) {
    return resumeOrPlayCurrent();
  }
  pausePlayback();
  return false;
}

export function initSongInfo(
  index: number,
  { preloadedCoverUrl, preloadedLyrics }: InitSongInfoOptions = {}
): void {
  if (index < 0 || index >= state.songs.length) return;
  if (cancelActiveScrub) cancelActiveScrub(false);
  playRequestToken++;
  userWantsPlaying = false;
  resetStreamRecoveryState();
  state.currentIndex = index;
  if (state.playMode === 2) shuffleSession.syncCurrent(state.songs, index);
  const song = state.songs[index];
  if (song.source === 'plugin' || song.path.startsWith('dream-track://')) {
    window.dreamApi.plugins?.registerTracks([song]);
  }
  setAudioSource(song.url);
  updateProgressStyle(0);
  if (currentTimeEl) currentTimeEl.innerText = formatTime(0);
  if (totalTimeEl) {
    totalTimeEl.innerText =
      typeof song.duration === 'number' && Number.isFinite(song.duration) && song.duration > 0
        ? formatTime(song.duration)
        : formatTime(0);
  }

  setTrackInfo(song);
  setMediaMetadata(song); // 封面等 updateCoverAndColor 拿到后再补
  state.vsStartIndex = -1;
  updateVirtualList();

  updateCoverAndColor(song, preloadedCoverUrl);
  loadAndRenderLyrics(song, preloadedLyrics);
  window.dispatchEvent(new Event('dreamisle:song-changed'));
  pushTaskbarPlayback(true);
  syncAudioPrefetchQueue();
  window.dreamApi.plugins?.emitTrackChange(
    toLifecycleTrack(song) as unknown as Parameters<DreamApi['plugins']['emitTrackChange']>[0]
  );
}

export function playSong(index: number, { fromShuffle = false }: PlaySongOptions = {}): void {
  if (index < 0 || index >= state.songs.length) return;
  if (cancelActiveScrub) cancelActiveScrub(false);
  resetStreamRecoveryState();
  state.currentIndex = index;
  if (state.playMode === 2 && !fromShuffle) {
    shuffleSession.syncCurrent(state.songs, index);
  }
  const song = state.songs[index];
  const isOnline = isOnlineSong(song);
  if (isOnline) {
    window.dreamApi.plugins?.registerTracks([song]);
  }

  const hasSource = setAudioSource(song.url);
  setBufferingState(hasSource && isOnline);
  updateProgressStyle(0);
  if (currentTimeEl) currentTimeEl.innerText = formatTime(0);
  if (totalTimeEl) {
    totalTimeEl.innerText =
      typeof song.duration === 'number' && Number.isFinite(song.duration) && song.duration > 0
        ? formatTime(song.duration)
        : formatTime(0);
  }
  if (hasSource) {
    userWantsPlaying = true;
    updatePlayButton(true);
    if (isOnline) {
      lastProgressWallMs = Date.now();
      lastProgressAudioTime = 0;
      startStallWatchdog();
    }
    requestAudioPlay();
  } else {
    userWantsPlaying = false;
    playRequestToken++;
    updatePlayButton(false);
  }

  setTrackInfo(song);
  setMediaMetadata(song); // 封面等 updateCoverAndColor 拿到后再补

  state.vsStartIndex = -1;
  updateVirtualList();

  updateCoverAndColor(song);
  loadAndRenderLyrics(song);
  window.dispatchEvent(new Event('dreamisle:song-changed'));

  saveStateOnChange();
  pushTaskbarPlayback(true);
  syncAudioPrefetchQueue();
  window.dreamApi.plugins?.emitTrackChange(
    toLifecycleTrack(song) as unknown as Parameters<DreamApi['plugins']['emitTrackChange']>[0]
  );
}

export function playNext(auto = false): void {
  if (state.songs.length === 0) return;
  if (auto && state.playMode === 1) {
    // 0 秒或元数据异常曲目不进入死循环重播
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) {
      setBufferingState(false);
      updatePlayButton(false);
      return;
    }
    audio.currentTime = 0;
    requestAudioPlay();
    return;
  }
  if (state.playMode === 2) {
    const next = shuffleSession.next(state.songs, state.currentIndex);
    if (next >= 0) playSong(next, { fromShuffle: true });
    return;
  }
  const next = (state.currentIndex + 1) % state.songs.length;
  playSong(next);
}

let coverRequestToken = 0;
let coverCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
let coverPrefetchTimer: ReturnType<typeof setTimeout> | null = null;
let lastCoverSwitchAt = 0;

// 渲染进程封面 URL 缓存（存 58B 稳定 dream-thumb:// 字符串或 null）+ 热解码位图池（最多 10 张，淘汰即清空 src 释放）
const MAX_COVER_URL_CACHE = 300;
const MAX_WARM_COVER_IMAGES = 10;
const RAPID_SWITCH_WINDOW_MS = 130;
const BURST_COALESCE_MS = 55;
const PREFETCH_DELAY_MS = 110;

const coverUrlCache = new Map<string, string | null>();
const warmCoverImages = new Map<string, HTMLImageElement>();

function revokeIfBlobUrl(url: string | null | undefined): void {
  if (typeof url === 'string' && url.startsWith('blob:')) {
    const cachedImg = warmCoverImages.get(url);
    if (cachedImg) {
      cachedImg.src = '';
      warmCoverImages.delete(url);
    }
    URL.revokeObjectURL(url);
  }
}

function getCachedCoverUrl(songPath: string): string | null | undefined {
  if (!coverUrlCache.has(songPath)) return undefined;
  const hit = coverUrlCache.get(songPath) ?? null;
  coverUrlCache.delete(songPath);
  coverUrlCache.set(songPath, hit);
  return hit;
}

function setCachedCoverUrl(songPath: string, url: string | null | undefined): void {
  // 仅缓存稳定 dream-thumb:// URL 与本地曲目的 null；在线插件曲目失败不写入负缓存以便重试
  if (typeof url === 'string' && url.startsWith('blob:')) return;
  if (!url && typeof songPath === 'string' && songPath.startsWith('dream-track://')) return;
  coverUrlCache.delete(songPath);
  coverUrlCache.set(songPath, url || null);
  if (coverUrlCache.size > MAX_COVER_URL_CACHE) {
    const oldestKey = coverUrlCache.keys().next().value;
    if (oldestKey !== undefined) coverUrlCache.delete(oldestKey);
  }
}

function buildCoverSongMeta(song: Song | null | undefined): SongSnapshot | null {
  if (!song || !song.title) return null;
  return {
    title: song.title,
    artist: song.artist || '',
    album: song.album || null,
    duration:
      typeof song.duration === 'number' && Number.isFinite(song.duration) ? song.duration : null,
  } as SongSnapshot;
}

function getWarmDecodedCover(url: string | null | undefined): HTMLImageElement | null {
  if (!url) return null;
  const img = warmCoverImages.get(url);
  if (!img) return null;
  warmCoverImages.delete(url);
  warmCoverImages.set(url, img);
  return img.complete && img.naturalWidth > 0 ? img : null;
}

function warmDecodeCover(url: string | null | undefined): Promise<HTMLImageElement | null> {
  if (!url) return Promise.resolve(null);
  const existing = warmCoverImages.get(url);
  if (existing) {
    warmCoverImages.delete(url);
    warmCoverImages.set(url, existing);
    if (existing.complete && existing.naturalWidth > 0) return Promise.resolve(existing);
    return existing.decode().then(
      () => existing,
      () => {
        if (warmCoverImages.get(url) === existing) {
          existing.src = '';
          warmCoverImages.delete(url);
        }
        return null;
      }
    );
  }

  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.decoding = 'async';
  img.src = url;
  warmCoverImages.delete(url);
  warmCoverImages.set(url, img);

  if (warmCoverImages.size > MAX_WARM_COVER_IMAGES) {
    const oldestUrl = warmCoverImages.keys().next().value;
    if (oldestUrl !== undefined && oldestUrl !== url) {
      const oldImg = warmCoverImages.get(oldestUrl);
      if (oldImg) oldImg.src = '';
      warmCoverImages.delete(oldestUrl);
    }
  }

  return img.decode().then(
    () => img,
    () => {
      if (warmCoverImages.get(url) === img) {
        img.src = '';
        warmCoverImages.delete(url);
      }
      return null;
    }
  );
}

function applyResolvedCover(
  song: Song,
  coverUrl: string | null,
  decodedImg: HTMLImageElement | null = null
): void {
  const prevUrl = state.currentCoverBlobUrl;
  if (prevUrl && prevUrl !== coverUrl) {
    revokeIfBlobUrl(prevUrl);
  }
  state.currentCoverBlobUrl = coverUrl || null;

  if (coverUrl) {
    const isWarm = Boolean(decodedImg && decodedImg.complete && decodedImg.naturalWidth > 0);
    coverImg.decoding = isWarm ? 'sync' : 'async';
    if (coverImg.src !== coverUrl) coverImg.src = coverUrl;
    coverImg.style.display = 'block';
    defaultCover.style.display = 'none';
    if (barThumb) {
      barThumb.decoding = isWarm ? 'sync' : 'async';
      if (barThumb.src !== coverUrl) barThumb.src = coverUrl;
    }
    updateThemeColor(coverUrl, decodedImg);
    setMediaMetadata(song, coverUrl); // 系统浮层的封面
    window.dispatchEvent(
      new CustomEvent<string | null>('dreamisle:cover-ready', { detail: coverUrl })
    );
  } else {
    coverImg.style.display = 'none';
    coverImg.removeAttribute('src');
    defaultCover.style.display = 'flex';
    if (barThumb) barThumb.removeAttribute('src');
    updateThemeColor(null);
    setMediaMetadata(song, null);
    window.dispatchEvent(new CustomEvent<string | null>('dreamisle:cover-ready', { detail: null }));
  }
}

function getPrefetchNeighbors(): Song[] {
  const len = state.songs.length;
  const cur = state.currentIndex;
  if (len <= 1 || cur < 0 || cur >= len) return [];

  if (state.playMode === 2) {
    return shuffleSession
      .peekNeighbors(state.songs, cur, { nextCount: 2, prevCount: 1 })
      .map((i) => state.songs[i])
      .filter((s): s is Song => Boolean(s));
  }

  const indices: number[] = [];
  const seen = new Set<number>([cur]);
  for (const offset of [1, 2, -1]) {
    const idx = (cur + offset + len) % len;
    if (!seen.has(idx)) {
      seen.add(idx);
      indices.push(idx);
    }
  }
  return indices.map((i) => state.songs[i]).filter((s): s is Song => Boolean(s));
}

// 后台低优先级串行预取相邻曲目（顺序/随机均精准预测下一首、下下首与上一首），切歌瞬间 0ms 命中
function scheduleCoverPrefetch(token: number): void {
  if (coverPrefetchTimer !== null) clearTimeout(coverPrefetchTimer);
  coverPrefetchTimer = setTimeout(async () => {
    coverPrefetchTimer = null;
    if (token !== coverRequestToken) return;
    const neighbors = getPrefetchNeighbors();
    for (const neighbor of neighbors) {
      if (token !== coverRequestToken) return;
      let url = getCachedCoverUrl(neighbor.path);
      if (url === undefined) {
        try {
          url = await window.dreamApi.getCover(neighbor.path, buildCoverSongMeta(neighbor));
        } catch {
          continue;
        }
        if (typeof url === 'string' && url.startsWith('blob:')) {
          revokeIfBlobUrl(url);
          continue;
        }
        setCachedCoverUrl(neighbor.path, url);
      }
      if (token !== coverRequestToken) return;
      if (url && !getWarmDecodedCover(url)) {
        await warmDecodeCover(url);
      }
    }
  }, PREFETCH_DELAY_MS);
}

export async function updateCoverAndColor(
  song: Song,
  preloadedUrl: string | null | undefined = undefined
): Promise<void> {
  const token = ++coverRequestToken;
  if (coverCoalesceTimer !== null) {
    clearTimeout(coverCoalesceTimer);
    coverCoalesceTimer = null;
  }
  if (coverPrefetchTimer !== null) {
    clearTimeout(coverPrefetchTimer);
    coverPrefetchTimer = null;
  }

  const now = performance.now();
  const isRapidBurst = now - lastCoverSwitchAt < RAPID_SWITCH_WINDOW_MS;
  lastCoverSwitchAt = now;

  // 启动预热命中：主进程在 bootstrap 中已随带封面 URL，跳过二次 IPC 往返直接解码上屏
  if (preloadedUrl !== undefined) {
    setCachedCoverUrl(song.path, preloadedUrl);
    if (!preloadedUrl) {
      applyResolvedCover(song, null, null);
      scheduleCoverPrefetch(token);
      return;
    }
    const decodedImg = await warmDecodeCover(preloadedUrl);
    if (token !== coverRequestToken) {
      revokeIfBlobUrl(preloadedUrl);
      return;
    }
    applyResolvedCover(song, preloadedUrl, decodedImg);
    scheduleCoverPrefetch(token);
    return;
  }

  // 1. 缓存命中：已预取或已访问过的曲目直接同帧切换，零空白闪烁、零 IPC 往返
  const cached = getCachedCoverUrl(song.path);
  if (cached !== undefined) {
    if (!cached) {
      applyResolvedCover(song, null, null);
      scheduleCoverPrefetch(token);
      return;
    }
    const warmImg = getWarmDecodedCover(cached);
    if (warmImg) {
      applyResolvedCover(song, cached, warmImg);
      scheduleCoverPrefetch(token);
      return;
    }
    const decodedImg = await warmDecodeCover(cached);
    if (token !== coverRequestToken) return;
    applyResolvedCover(song, cached, decodedImg);
    scheduleCoverPrefetch(token);
    return;
  }

  // 2. 冷缓存 + 高频连切：短暂合并 55ms，防止连按 10 次下一首在主进程并发积压 10 个大文件 parseFile；
  // 常规单次切歌（间隔 >= 130ms）零延迟立即发起。等待期间不提前清空当前封面，避免空白闪烁。
  const runFetch = async (): Promise<void> => {
    if (token !== coverRequestToken) return;
    let coverUrl: string | null = null;
    let fetchFailed = false;
    try {
      coverUrl = await window.dreamApi.getCover(song.path, buildCoverSongMeta(song));
    } catch {
      fetchFailed = true;
      coverUrl = null;
    }
    if (!fetchFailed) {
      setCachedCoverUrl(song.path, coverUrl);
    }

    if (token !== coverRequestToken) {
      revokeIfBlobUrl(coverUrl);
      return;
    }

    if (coverUrl) {
      const decodedImg = await warmDecodeCover(coverUrl);
      if (token !== coverRequestToken) {
        revokeIfBlobUrl(coverUrl);
        return;
      }
      applyResolvedCover(song, coverUrl, decodedImg);
    } else {
      applyResolvedCover(song, null, null);
    }
    scheduleCoverPrefetch(token);
  };

  if (isRapidBurst) {
    coverCoalesceTimer = setTimeout(() => {
      coverCoalesceTimer = null;
      runFetch();
    }, BURST_COALESCE_MS);
  } else {
    runFetch();
  }
}

export function handleVolumeWheel(e: WheelEvent): void {
  e.preventDefault();
  let newVolume = audio.volume - (e.deltaY > 0 ? 0.05 : -0.05);
  if (newVolume > 1) newVolume = 1;
  if (newVolume < 0) newVolume = 0;
  audio.volume = newVolume;

  volumeHud.innerText = t('hud.volume', { n: Math.round(newVolume * 100) });
  volumeHud.classList.add('visible');
  if (state.volumeTimeout !== null) clearTimeout(state.volumeTimeout);
  state.volumeTimeout = setTimeout(() => volumeHud.classList.remove('visible'), 1000);
  saveStateOnChange();
}

export function updatePlayButton(isPlaying: boolean): void {
  const iconPlay = document.getElementById('iconPlay');
  const iconPause = document.getElementById('iconPause');
  if (iconPlay) iconPlay.style.display = isPlaying ? 'none' : 'block';
  if (iconPause) iconPause.style.display = isPlaying ? 'block' : 'none';

  const ambientBg = document.querySelector('.ambient-bg');
  const albumArtContainer = document.querySelector('.album-art-container');
  if (isPlaying) {
    albumArtContainer?.classList.add('playing');
    if (ambientBg) ambientBg.classList.add('playing');
  } else {
    albumArtContainer?.classList.remove('playing');
    if (ambientBg) ambientBg.classList.remove('playing');
  }
}

// 上一首。按钮和系统媒体键共用一份逻辑，避免两处各写一遍走岔。
export function playPrev(): void {
  if (state.songs.length === 0) return;
  if (state.playMode === 2) {
    const prev = shuffleSession.prev(state.songs, state.currentIndex);
    if (prev >= 0) playSong(prev, { fromShuffle: true });
    return;
  }
  let prev = state.currentIndex - 1;
  if (prev < 0) prev = state.songs.length - 1;
  playSong(prev);
}

// 系统媒体键 / 系统浮层上的按钮，全部走应用自己的播放逻辑
function registerMediaSessionHandlers(): void {
  if (!mediaSession) return;
  const on = (action: MediaSessionAction, handler: MediaSessionActionHandler): void => {
    try {
      mediaSession.setActionHandler(action, handler);
    } catch {
      // 个别 action 在旧 Chromium 上不存在，忽略即可
    }
  };

  const applyMediaSeek = (nextTime: number): void => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const clamped = Math.min(Math.max(nextTime, 0), audio.duration);
    audio.currentTime = clamped;
    updateProgressStyle((clamped / audio.duration) * 100);
    if (currentTimeEl) currentTimeEl.innerText = formatTime(clamped);
    syncLyrics(clamped);
    setPositionState();
    pushTaskbarPlayback(true);
  };

  on('play', () => {
    if (audio.paused || streamInterrupted) {
      resumeOrPlayCurrent();
    }
  });
  on('pause', () => {
    pausePlayback();
  });
  on('previoustrack', () => playPrev());
  on('nexttrack', () => playNext(false));
  on('seekto', (d) => {
    if (typeof d?.seekTime !== 'number' || !Number.isFinite(d.seekTime)) return;
    applyMediaSeek(d.seekTime);
  });
  on('seekbackward', (d) => {
    const offset =
      typeof d?.seekOffset === 'number' && Number.isFinite(d.seekOffset) ? d.seekOffset : 10;
    const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    applyMediaSeek(cur - offset);
  });
  on('seekforward', (d) => {
    const offset =
      typeof d?.seekOffset === 'number' && Number.isFinite(d.seekOffset) ? d.seekOffset : 10;
    const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    applyMediaSeek(cur + offset);
  });
}

// 空库复位（如移除最后一个文件夹）：停止播放并复位界面与封面状态
export function resetToEmptyLibrary(): void {
  if (cancelActiveScrub) cancelActiveScrub(false);
  playRequestToken++;
  userWantsPlaying = false;
  resetStreamRecoveryState();
  setBufferingState(false);
  coverRequestToken++;
  if (coverCoalesceTimer !== null) {
    clearTimeout(coverCoalesceTimer);
    coverCoalesceTimer = null;
  }
  if (coverPrefetchTimer !== null) {
    clearTimeout(coverPrefetchTimer);
    coverPrefetchTimer = null;
  }
  shuffleSession.reset();
  window.dreamApi.plugins?.setPrefetchQueue(null, []);
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  updateProgressStyle(0);
  if (currentTimeEl) currentTimeEl.innerText = formatTime(0);
  if (totalTimeEl) totalTimeEl.innerText = formatTime(0);
  updatePlayButton(false);
  titleEl.innerText = 'Dreamisle';
  artistEl.innerText = t('app.waitingForMusic');
  albumEl.innerText = '';
  if (state.currentCoverBlobUrl) {
    revokeIfBlobUrl(state.currentCoverBlobUrl);
    state.currentCoverBlobUrl = null;
  }
  coverImg.style.display = 'none';
  coverImg.removeAttribute('src');
  defaultCover.style.display = 'flex';
  if (barThumb) barThumb.removeAttribute('src');
  updateThemeColor(null);
  window.dispatchEvent(new CustomEvent<string | null>('dreamisle:cover-ready', { detail: null }));
  window.dispatchEvent(new Event('dreamisle:song-changed'));
  if (mediaSession) {
    mediaSession.metadata = null;
    mediaSession.playbackState = 'none';
  }
}

export async function savePlaybackState(): Promise<void> {
  if (state.songs.length === 0) return;
  const stateToSave: PlaybackState = {
    currentIndex: state.currentIndex,
    currentSongPath: state.songs[state.currentIndex] ? state.songs[state.currentIndex].path : null,
    currentTime: audio.currentTime || 0,
    volume: audio.volume,
    playMode: state.playMode,
    isPlaying: !audio.paused,
  };
  try {
    await window.dreamApi.savePlaybackState(stateToSave);
  } catch {
    // ignore save error
  }
}

let saveStateTimer: ReturnType<typeof setTimeout> | null = null;

export function saveStateOnChange(): void {
  if (state.songs.length === 0) return;
  if (saveStateTimer !== null) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    savePlaybackState();
  }, 120);
}

// 拖动进度条状态：在切歌/播完/空库复位/按 Esc 时通过 cancelActiveScrub 安全取消并复位
let cancelActiveScrub: ((restore?: boolean) => void) | null = null;

// 进度条悬停预览 + 拖动预览 + 松手提交（覆盖主窗口 #vizWrap 与小窗 #miniProgress）
function bindProgressScrub(): void {
  let dragTarget: HTMLElement | null = null; // vizWrap | miniProgress
  let dragPointerId: number | null = null;
  let dragRatio = 0;

  const hasValidDuration = (): boolean => Number.isFinite(audio.duration) && audio.duration > 0;

  const ratioFromEvent = (el: HTMLElement, e: PointerEvent): number => {
    const r = el.getBoundingClientRect();
    if (!r.width) return 0;
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  };

  const updateTooltipAt = (ratio: number): void => {
    if (!vizWrap || !vizTooltip || !hasValidDuration()) return;
    const previewTime = ratio * audio.duration;
    if (vizTooltipTime) vizTooltipTime.textContent = formatTime(previewTime);
    if (vizTooltipLyric) {
      const lyricText = getLyricPreviewAt(previewTime);
      if (lyricText) {
        vizTooltipLyric.textContent = lyricText;
        vizTooltipLyric.hidden = false;
      } else {
        vizTooltipLyric.textContent = '';
        vizTooltipLyric.hidden = true;
      }
    }

    const r = vizWrap.getBoundingClientRect();
    const x = ratio * r.width;
    if (vizHoverLine) vizHoverLine.style.left = `${(ratio * 100).toFixed(3)}%`;

    // 气泡横坐标夹在 [halfW, width - halfW] 内，两端 0:00 / 末尾绝不越界裁切
    const halfW = (vizTooltip.offsetWidth || 44) / 2;
    const clampedX =
      r.width > halfW * 2 ? Math.max(halfW, Math.min(r.width - halfW, x)) : r.width / 2;
    vizTooltip.style.left = `${clampedX.toFixed(1)}px`;
  };

  const applyDragPreview = (ratio: number): void => {
    dragRatio = ratio;
    state.scrubProgress = ratio;
    updateProgressStyle(ratio * 100);
    if (hasValidDuration()) {
      currentTimeEl.innerText = formatTime(ratio * audio.duration);
      if (dragTarget === vizWrap) updateTooltipAt(ratio);
    }
  };

  const restoreToActualPlayback = (): void => {
    if (hasValidDuration()) {
      const pct = Math.min(100, Math.max(0, (audio.currentTime / audio.duration) * 100));
      updateProgressStyle(pct);
      currentTimeEl.innerText = formatTime(audio.currentTime);
    } else {
      updateProgressStyle(0);
      currentTimeEl.innerText = formatTime(0);
    }
  };

  const endDrag = ({
    commit = false,
    keepHover = false,
  }: { commit?: boolean; keepHover?: boolean } = {}): void => {
    if (!state.isDragging) return;
    const target = dragTarget;
    const pointerId = dragPointerId;
    const finalRatio = dragRatio;

    state.isDragging = false;
    state.scrubProgress = null;
    dragTarget = null;
    dragPointerId = null;

    if (target && pointerId !== null) {
      try {
        if (target.hasPointerCapture && target.hasPointerCapture(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore pointer capture error
      }
    }

    if (vizWrap) {
      vizWrap.classList.remove('dragging');
      if (!keepHover) vizWrap.classList.remove('hovering');
    }

    if (commit && hasValidDuration()) {
      const targetTime = Math.min(audio.duration, Math.max(0, finalRatio * audio.duration));
      audio.currentTime = targetTime;
      updateProgressStyle((targetTime / audio.duration) * 100);
      currentTimeEl.innerText = formatTime(targetTime);
      syncLyrics(targetTime);
      setPositionState();
      pushTaskbarPlayback(true);
    } else {
      restoreToActualPlayback();
    }
  };

  cancelActiveScrub = (restore = true): void => {
    if (!state.isDragging) {
      if (vizWrap) vizWrap.classList.remove('hovering');
      return;
    }
    if (restore) {
      endDrag({ commit: false, keepHover: false });
    } else {
      const target = dragTarget;
      const pointerId = dragPointerId;
      state.isDragging = false;
      state.scrubProgress = null;
      dragTarget = null;
      dragPointerId = null;
      if (target && pointerId !== null) {
        try {
          if (target.hasPointerCapture && target.hasPointerCapture(pointerId)) {
            target.releasePointerCapture(pointerId);
          }
        } catch {
          // ignore pointer capture error
        }
      }
      if (vizWrap) vizWrap.classList.remove('dragging', 'hovering');
    }
  };

  const attachScrubTarget = (
    el: HTMLElement | null,
    { withHover = false }: { withHover?: boolean } = {}
  ): void => {
    if (!el) return;

    if (withHover) {
      el.addEventListener('pointerenter', (e: PointerEvent) => {
        if (state.isDragging || !hasValidDuration()) return;
        el.classList.add('hovering');
        updateTooltipAt(ratioFromEvent(el, e));
      });
      el.addEventListener('pointerleave', () => {
        if (!state.isDragging) el.classList.remove('hovering');
      });
      el.addEventListener('pointermove', (e: PointerEvent) => {
        if (state.isDragging || !hasValidDuration()) return;
        if (!el.classList.contains('hovering')) el.classList.add('hovering');
        updateTooltipAt(ratioFromEvent(el, e));
      });
    }

    el.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.button !== 0 || !hasValidDuration()) return;
      e.preventDefault();
      dragTarget = el;
      dragPointerId = e.pointerId;
      state.isDragging = true;
      if (withHover) {
        el.classList.add('dragging');
        el.classList.remove('hovering');
      }
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // ignore pointer capture error
      }
      applyDragPreview(ratioFromEvent(el, e));
    });
  };

  attachScrubTarget(vizWrap, { withHover: true });
  attachScrubTarget(miniProgress, { withHover: false });

  // 在 window 上承接拖拽中的 move/up/cancel：即使光标移出轨道、移出窗口或不支持 pointer capture 也能顺滑跟手
  window.addEventListener('pointermove', (e: PointerEvent) => {
    if (!state.isDragging || !dragTarget || e.pointerId !== dragPointerId) return;
    if (!hasValidDuration()) return;
    applyDragPreview(ratioFromEvent(dragTarget, e));
  });

  window.addEventListener('pointerup', (e: PointerEvent) => {
    if (!state.isDragging || !dragTarget || e.pointerId !== dragPointerId) return;
    const el = dragTarget;
    const withHover = el === vizWrap;
    const r = el.getBoundingClientRect();
    const inside =
      withHover &&
      e.clientX >= r.left &&
      e.clientX <= r.right &&
      e.clientY >= r.top &&
      e.clientY <= r.bottom;
    dragRatio = ratioFromEvent(el, e);
    endDrag({ commit: true, keepHover: inside });
    if (inside) {
      el.classList.add('hovering');
      updateTooltipAt(dragRatio);
    }
  });

  window.addEventListener('pointercancel', (e: PointerEvent) => {
    if (state.isDragging && e.pointerId === dragPointerId) {
      endDrag({ commit: false, keepHover: false });
    }
  });

  // 拖动期间按 Esc 直接取消本次拖拽并还原进度，不误关抽屉或浮层
  window.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (state.isDragging && e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        endDrag({ commit: false, keepHover: false });
      }
    },
    true
  );

  // 窗口失焦时若正处于拖拽态，自动安全取消避免卡死在 isDragging = true
  window.addEventListener('blur', () => {
    if (state.isDragging) endDrag({ commit: false, keepHover: false });
  });
}

let playbackEventsBound = false;

export function bindPlaybackEvents(): void {
  if (playbackEventsBound) return;
  playbackEventsBound = true;

  btnMode.addEventListener('click', () => {
    state.playMode = ((state.playMode + 1) % 3) as PlayModeIndex;
    iconLoop.style.display = state.playMode === 0 ? 'block' : 'none';
    iconOne.style.display = state.playMode === 1 ? 'block' : 'none';
    iconShuffle.style.display = state.playMode === 2 ? 'block' : 'none';
    // 切入随机模式时以当前曲目为起点构建全新洗牌袋；切出时清空，并刷新相邻曲目封面预取
    shuffleSession.reset();
    if (state.playMode === 2 && state.songs.length > 0 && state.currentIndex >= 0) {
      shuffleSession.syncCurrent(state.songs, state.currentIndex);
    }
    if (state.songs.length > 1 && state.currentIndex >= 0) {
      scheduleCoverPrefetch(coverRequestToken);
    }
    syncAudioPrefetchQueue();
    saveStateOnChange();
  });

  if (coverImg) {
    coverImg.addEventListener('error', () => {
      if (!coverImg.getAttribute('src')) return;
      coverImg.style.display = 'none';
      coverImg.removeAttribute('src');
      if (defaultCover) defaultCover.style.display = 'flex';
    });
  }
  if (barThumb) {
    barThumb.addEventListener('error', () => {
      if (!barThumb.getAttribute('src')) return;
      barThumb.removeAttribute('src');
    });
  }

  audio.addEventListener('loadedmetadata', () => {
    if (pendingSeekAfterReload !== null && Number.isFinite(audio.duration) && audio.duration > 0) {
      const target = Math.min(pendingSeekAfterReload, Math.max(0, audio.duration - 0.5));
      pendingSeekAfterReload = null;
      if (target > 0) {
        try {
          audio.currentTime = target;
        } catch {
          // ignore seek error before ready
        }
      }
    }
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      if (totalTimeEl) totalTimeEl.innerText = formatTime(audio.duration);
      if (!state.isDragging) {
        const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        const pct = Math.min(100, Math.max(0, (current / audio.duration) * 100));
        updateProgressStyle(pct);
        if (currentTimeEl) currentTimeEl.innerText = formatTime(current);
        syncLyrics(current);
      }
      setPositionState();
    }
  });

  audio.addEventListener('timeupdate', () => {
    if (Number.isFinite(audio.currentTime)) {
      if (audio.currentTime > 0.25) {
        streamResumeTimeSec = audio.currentTime;
      }
      if (!audio.paused && Math.abs(audio.currentTime - lastProgressAudioTime) > 0.05) {
        markStreamProgress(audio.currentTime);
        autoStallRecoveryCount = 0;
        streamInterrupted = false;
      }
    }
    if (!state.isDragging && Number.isFinite(audio.duration) && audio.duration > 0) {
      const p = Math.min(100, Math.max(0, (audio.currentTime / audio.duration) * 100));
      updateProgressStyle(p);
      currentTimeEl.innerText = formatTime(audio.currentTime);
      totalTimeEl.innerText = formatTime(audio.duration);
      syncLyrics(audio.currentTime);
      setPositionState();
    }
    pushTaskbarPlayback();
  });

  bindProgressScrub();

  btnPlay.addEventListener('click', () => {
    togglePlayPause();
  });

  coverContainer.addEventListener('wheel', handleVolumeWheel);

  document.getElementById('btnNext')?.addEventListener('click', () => playNext(false));
  document.getElementById('btnPrev')?.addEventListener('click', () => playPrev());

  // 系统媒体控制：按钮回调 + 播放状态同步 + 插件播放生命周期事件派发
  registerMediaSessionHandlers();
  audio.addEventListener('play', () => {
    userWantsPlaying = true;
    updatePlayButton(true);
    setPlaybackState(true);
    emitPluginPlaybackState();
    const current = state.songs[state.currentIndex];
    if (isOnlineSong(current)) {
      markStreamProgress(Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
      startStallWatchdog();
    }
  });
  audio.addEventListener('playing', () => {
    setBufferingState(false);
    updatePlayButton(true);
    streamInterrupted = false;
    autoStallRecoveryCount = 0;
    markStreamProgress(Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
    const current = state.songs[state.currentIndex];
    if (userWantsPlaying && isOnlineSong(current)) {
      startStallWatchdog();
    }
  });
  audio.addEventListener('canplay', () => {
    setBufferingState(false);
  });
  audio.addEventListener('waiting', () => {
    if (
      userWantsPlaying &&
      !audio.paused &&
      typeof audio.src === 'string' &&
      audio.src.startsWith('dream-media://')
    ) {
      setBufferingState(true);
      startStallWatchdog();
    }
  });
  audio.addEventListener('stalled', () => {
    if (
      userWantsPlaying &&
      !audio.paused &&
      typeof audio.src === 'string' &&
      audio.src.startsWith('dream-media://')
    ) {
      setBufferingState(true);
      startStallWatchdog();
    }
  });
  audio.addEventListener('pause', () => {
    // 仅在非自动重连中才清理缓冲态；用户主动暂停已由 pausePlayback 置 userWantsPlaying = false
    setBufferingState(false);
    updatePlayButton(false);
    setPlaybackState(false);
    emitPluginPlaybackState();
  });
  audio.addEventListener('error', () => {
    const current = state.songs[state.currentIndex];
    if (isOnlineSong(current)) {
      const curSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      const checkpoint = Math.max(curSec, streamResumeTimeSec);
      streamResumeTimeSec = checkpoint;

      const recentNonRetryable =
        lastStreamError &&
        lastStreamError.songUri === current.path &&
        Date.now() - lastStreamError.at < 15000 &&
        NON_RETRYABLE_STREAM_CODES.has(lastStreamError.code);

      const errCode = audio.error?.code;
      const canAutoRecover =
        userWantsPlaying &&
        !recentNonRetryable &&
        autoStallRecoveryCount < MAX_AUTO_STALL_RECOVERIES &&
        (errCode === 2 || errCode === 3 || errCode === 4);

      if (canAutoRecover) {
        autoStallRecoveryCount++;
        setBufferingState(true);
        if (autoRecoverTimer !== null) clearTimeout(autoRecoverTimer);
        const targetUri = current.path;
        autoRecoverTimer = setTimeout(() => {
          autoRecoverTimer = null;
          const nowSong = state.songs[state.currentIndex];
          if (!userWantsPlaying || !nowSong || nowSong.path !== targetUri) return;
          reloadCurrentOnlineStream({ resumeAt: checkpoint, isAuto: true });
        }, 800 * autoStallRecoveryCount);
        return;
      }

      streamInterrupted = true;
      userWantsPlaying = false;
      stopStallWatchdog();
    }

    setBufferingState(false);
    updatePlayButton(false);
    if (current && typeof current.path === 'string' && !current.path.startsWith('dream-track://')) {
      const errorPayload = {
        track: {
          uri: current.path,
          source: 'local',
          title: current.title || '',
          artist: current.artist || 'Unknown',
          album: current.album ?? null,
          duration:
            typeof current.duration === 'number' && Number.isFinite(current.duration)
              ? current.duration
              : null,
        },
        error: {
          code: 'INTERNAL_ERROR',
          message: audio.error?.message || 'Audio playback failed',
        },
      };
      window.dreamApi.plugins?.emitTrackError(
        errorPayload as unknown as Parameters<DreamApi['plugins']['emitTrackError']>[0]
      );
    }
  });
  audio.addEventListener('seeked', () => {
    markStreamProgress(Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
    emitPluginPlaybackState();
  });

  // 仅当有新的音源插件真正进入 running 状态时，才清理负缓存并为当前无封面曲目补拉封面；
  // 杜绝在 stopped/starting 重启过渡态反向触发 app:getCover → requireRunningPlugin 的循环反馈！
  let runningSourceIds = new Set<string>();
  window.addEventListener('dreamisle:plugins-changed', () => {
    const nextRunning = new Set<string>(
      ((state.plugins || []) as PluginWithManifest[])
        .filter(
          (p) =>
            p.enabled &&
            !p.invalid &&
            p.status === 'running' &&
            Array.isArray(p.manifest?.capabilities) &&
            p.manifest.capabilities.includes('music-source')
        )
        .map((p) => p.id)
    );
    let hasNewlyRunning = false;
    for (const id of nextRunning) {
      if (!runningSourceIds.has(id)) {
        hasNewlyRunning = true;
        break;
      }
    }
    runningSourceIds = nextRunning;
    if (!hasNewlyRunning) return;

    clearNullCoverCacheEntries();
    const current = state.songs[state.currentIndex];
    if (current && !state.currentCoverBlobUrl) {
      updateCoverAndColor(current);
    }
  });

  // 在线插件音频流错误提示（透传插件返回的错误码与提示，具体过滤/降级策略由插件自行决定）
  window.dreamApi.plugins?.onStreamError((event) => {
    const { songUri, error } = event as RawStreamErrorEvent;
    const current = state.songs[state.currentIndex];
    if (!current || !songUri || current.path !== songUri) return;
    const code = error?.code || 'INTERNAL_ERROR';
    lastStreamError = { songUri, code, at: Date.now() };
    const curSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    if (curSec > streamResumeTimeSec) streamResumeTimeSec = curSec;
    streamInterrupted = true;

    const isPermanent = NON_RETRYABLE_STREAM_CODES.has(code);
    if (isPermanent || autoStallRecoveryCount >= MAX_AUTO_STALL_RECOVERIES || !userWantsPlaying) {
      userWantsPlaying = false;
      stopStallWatchdog();
      setBufferingState(false);
      updatePlayButton(false);
      const key = `plugins.err.${code}`;
      const translated = t(key);
      const text =
        translated !== key ? translated : error?.message || t('plugins.err.INTERNAL_ERROR');
      showSyncToast(text);
    }
  });

  // 在线插件流音质规格回填（码率/采样率/位深/编码），实时同步统计面板的 Hi-Res / SQ / HQ 分级
  window.dreamApi.plugins?.onStreamMeta((event) => {
    const { songUri, meta } = event as RawStreamMetaEvent;
    if (!songUri || !meta || typeof meta !== 'object') return;
    const applyPatch = (list: SongWithCodec[] | null | undefined): boolean => {
      let patched = false;
      for (const item of list || []) {
        if (!item || item.path !== songUri) continue;
        if (meta.bitrate) item.bitrate = meta.bitrate;
        if (meta.sampleRate) item.sampleRate = meta.sampleRate;
        if (meta.bitsPerSample) item.bitsPerSample = meta.bitsPerSample;
        if (meta.codec) item.codec = meta.codec;
        patched = true;
      }
      return patched;
    };
    const songsPatched = applyPatch(state.songs as SongWithCodec[]);
    const originalPatched = applyPatch(state.originalSongs as SongWithCodec[]);
    if (songsPatched || originalPatched) {
      window.dispatchEvent(
        new CustomEvent('dreamisle:song-meta-updated', { detail: { songUri, meta } })
      );
    }
  });

  audio.addEventListener('seeking', () => {
    lastSeekAt = Date.now();
  });

  // 任务栏歌词：play/pause/seeking/seeked/ratechange/ended 都是「立即补一拍」的时机，
  // 不能等下一次 timeupdate，否则暂停、跳转或变速后歌词条会慢半拍。
  for (const event of ['play', 'pause', 'seeking', 'seeked', 'ratechange', 'ended']) {
    audio.addEventListener(event, () => pushTaskbarPlayback(true));
  }

  audio.addEventListener('ended', () => {
    if (cancelActiveScrub) cancelActiveScrub(false);
    // 完整播放计次;单曲循环模式下额外计一次循环重播(在切歌前捕获当前歌曲)
    const finished = state.songs[state.currentIndex];
    // 弱网中途断流导致 Chromium 提前触发 ended（远未到达歌曲真实时长）时，按断流处理而非误切下一首
    if (
      finished &&
      isOnlineSong(finished) &&
      (streamInterrupted || audio.error !== null) &&
      typeof finished.duration === 'number' &&
      Number.isFinite(finished.duration) &&
      finished.duration > 5 &&
      Number.isFinite(audio.currentTime) &&
      audio.currentTime < finished.duration - 3
    ) {
      const checkpoint = Math.max(audio.currentTime, streamResumeTimeSec);
      streamResumeTimeSec = checkpoint;
      streamInterrupted = true;
      if (userWantsPlaying && autoStallRecoveryCount < MAX_AUTO_STALL_RECOVERIES) {
        autoStallRecoveryCount++;
        reloadCurrentOnlineStream({ resumeAt: checkpoint, isAuto: true });
      } else {
        userWantsPlaying = false;
        stopStallWatchdog();
        setBufferingState(false);
        updatePlayButton(false);
      }
      return;
    }
    stopStallWatchdog();
    if (finished && Date.now() - lastSeekAt > 1000) {
      const playMeta = buildRecordPlayMeta(finished);
      const recordTasks: Promise<unknown>[] = [
        window.dreamApi.recordPlay(finished.path, 'full', playMeta).catch(() => {}),
      ];
      if (state.playMode === 1) {
        recordTasks.push(
          window.dreamApi.recordPlay(finished.path, 'loop', playMeta).catch(() => {})
        );
      }
      Promise.allSettled(recordTasks).then(() => {
        window.dispatchEvent(new Event('dreamisle:stats-updated'));
      });
      const lifecycleTrack = toLifecycleTrack(finished);
      if (lifecycleTrack) {
        const completePayload = {
          track: lifecycleTrack,
          kind: state.playMode === 1 ? 'loop' : 'full',
          completedAt: Date.now(),
        };
        window.dreamApi.plugins?.emitTrackComplete(
          completePayload as unknown as Parameters<DreamApi['plugins']['emitTrackComplete']>[0]
        );
      }
    }
    playNext(true);
  });

  setInterval(() => {
    if (state.songs.length > 0) savePlaybackState();
  }, 60000);

  window.addEventListener('beforeunload', () => {
    if (saveStateTimer !== null) {
      clearTimeout(saveStateTimer);
      saveStateTimer = null;
    }
    if (state.songs.length > 0) {
      const stateToSave: PlaybackState = {
        currentIndex: state.currentIndex,
        currentSongPath: state.songs[state.currentIndex]
          ? state.songs[state.currentIndex].path
          : null,
        currentTime: audio.currentTime || 0,
        volume: audio.volume,
        playMode: state.playMode,
        isPlaying: !audio.paused,
      };
      window.dreamApi.savePlaybackState(stateToSave).catch(() => {});
    }
  });

  audio.addEventListener('play', saveStateOnChange);
  audio.addEventListener('pause', saveStateOnChange);
  audio.addEventListener('volumechange', saveStateOnChange);
}
