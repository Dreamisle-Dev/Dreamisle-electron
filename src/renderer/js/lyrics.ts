import { t } from '../../shared/i18n.js';
import { state } from './state.js';
import {
  audio,
  lyricsContainer,
  lyricsScroll,
  miniLyricsBoxEl,
  miniLyricPrevEl,
  miniLyricNowEl,
  miniLyricNextEl,
  miniLyricNext2El,
  btnLyricTranslation,
} from './dom.js';
import { resumeOrPlayCurrent } from './playback.js';
import universalLyricParser from '../../shared/universal-lyric-parser.js';
import {
  parseBilingualLyrics,
  parseLyricsText,
  parseSyncLyrics,
  type ParsedAppLyrics,
} from '../../shared/lyrics-parse.js';
import {
  decodeLyricsBuffer,
  repairMojibakeText,
  type LyricsBufferInput,
} from '../../shared/lyrics-decode.js';
import { stripCreditLines, stripSongHeader } from '../../shared/lyrics-credits.js';
import { buildLyricDocument } from '../../shared/taskbar-lyrics-document.js';
import {
  WordFollowScroller,
  getNextWordTransitionMs,
  normalizeLyricWords,
  renderWordSpans,
  updateWordSpansProgress,
} from '../../shared/lyric-word-dom.js';
import { AudioSmoothClock } from '../../shared/lyric-clock.js';
import type {
  AppLyricLine,
  LyricWordItem,
  PluginSummary,
  Song,
  SongSnapshot,
} from '../../shared/types.js';
import type { SyncLyricItem } from '../../../packages/universal-lyric-parser/dist/index.js';

interface LyricContext {
  prevText: string;
  translation: string;
  nextText: string;
  next2Text: string;
}

interface RawLyricsObject {
  pluginLyrics?: boolean;
  lines?: unknown[];
  lrc?: string;
  tlyric?: string;
  syncText?: SyncLyricItem[];
  text?: string;
  type?: string;
  data?: LyricsBufferInput;
}

interface PluginWithManifest extends PluginSummary {
  manifest?: {
    capabilities?: string[];
  };
}

// 小窗四行：上一句 / 当前句 / 后两句。只显示原文，不含翻译（与桌面歌词一致）。
const MINI_LYRIC_SLOTS: Array<HTMLElement | null> = [
  miniLyricPrevEl,
  miniLyricNowEl,
  miniLyricNextEl,
  miniLyricNext2El,
];
const MINI_NOW_SLOT = 1; // 当前句固定在第 2 行（用户选的「上 1 下 2」）
const MINI_FADE_MS = 110; // 淡出、淡入各一半，整段约 220ms（只压暗到 0.35，不淡到全透明）

let miniSwapTimer: ReturnType<typeof setTimeout> | null = null;
let miniWordSpans: HTMLSpanElement[] = [];
let miniActiveWords: LyricWordItem[] | null = null;

// 把四行文本、当前句标记、模糊量写进 DOM（不含动画）
function writeMiniLyrics(activeIndex: number | null): void {
  MINI_LYRIC_SLOTS.forEach((el, i) => {
    if (!el) return;
    const line = activeIndex === null ? null : state.currentLyrics[activeIndex - MINI_NOW_SLOT + i];
    const isNow = activeIndex !== null && activeIndex >= 0 && i === MINI_NOW_SLOT;
    if (
      isNow &&
      line &&
      !line.isStatic &&
      line.text &&
      Array.isArray(line.words) &&
      line.words.length > 0
    ) {
      miniActiveWords = line.words;
      miniWordSpans = renderWordSpans(el, line.words, line.text);
      updateWordSpansProgress(miniWordSpans, miniActiveWords, audioClock.getTimeMs(audio), {
        smooth: !isPerformanceMode(),
      });
    } else {
      if (i === MINI_NOW_SLOT) {
        miniActiveWords = null;
        miniWordSpans = [];
      }
      el.textContent = line ? line.text || '' : '';
    }
    el.classList.toggle('now', isNow);
    // 渐变：离当前句越远越糊、也越暗（和主界面同一套折算式）。
    // 四行距离只有 0/1/2，所以实际是 0/0.35/0.70 与 1/0.88/0.76
    applyLineDepth(el, activeIndex === null ? 0 : Math.abs(i - MINI_NOW_SLOT));
  });
}

// activeIndex = 当前句下标；传 null 表示清空（切歌 / 无歌词 / 空库）。
// 开头还没唱到第一句时 activeIndex 为 -1，此时后两格会显示即将到来的句子，符合预期。
//
// 换句走「淡出 → 换字 → 淡入」：光标闪一下换掉比硬切柔和得多。
// 代价是新句子要等 MINI_FADE_MS 才最亮 —— 130ms 在歌词尺度上察觉不到。
function setMiniLyrics(activeIndex: number | null = null): void {
  if (!miniLyricsBoxEl) return;
  if (miniSwapTimer !== null) clearTimeout(miniSwapTimer);

  if (activeIndex === null) {
    // 清空不走动画：切歌时还要慢慢淡出会显得拖沓
    miniLyricsBoxEl.classList.remove('swapping');
    writeMiniLyrics(null);
    return;
  }

  const nextLine =
    activeIndex >= 0 && activeIndex < state.currentLyrics.length
      ? state.currentLyrics[activeIndex]
      : null;
  const hasKaraokeWords = Boolean(
    nextLine &&
    !nextLine.isStatic &&
    nextLine.text &&
    Array.isArray(nextLine.words) &&
    nextLine.words.length > 0
  );

  // 逐字歌词立即写入新句并做一次轻柔亮度回升，避免 110ms 淡出等待吃掉句首第一个字的扫过
  if (hasKaraokeWords) {
    writeMiniLyrics(activeIndex);
    if (!isPerformanceMode()) {
      miniLyricsBoxEl.classList.add('swapping');
      void miniLyricsBoxEl.offsetWidth;
      miniLyricsBoxEl.classList.remove('swapping');
    } else {
      miniLyricsBoxEl.classList.remove('swapping');
    }
    return;
  }

  miniLyricsBoxEl.classList.add('swapping'); // CSS：opacity → 0
  miniSwapTimer = setTimeout(() => {
    writeMiniLyrics(activeIndex);
    miniLyricsBoxEl.classList.remove('swapping');
  }, MINI_FADE_MS);
}

let lyricsRequestToken = 0;
let lyricsCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
let lastLyricsSwitchAt = 0;
const LYRICS_RAPID_WINDOW_MS = 130;
const LYRICS_COALESCE_MS = 55;
let activeWordSpans: HTMLElement[] = [];
let activeWords: LyricWordItem[] | null = null;
let karaokeRafId = 0;
let karaokeTimerId: ReturnType<typeof setTimeout> | null = null;
const audioClock = new AudioSmoothClock();
const mainWordFollow = new WordFollowScroller();

function isPerformanceMode(): boolean {
  return document.body.classList.contains('performance-mode');
}

function isMiniMode(): boolean {
  return document.body.classList.contains('mini-mode');
}

function isMainLyricsOccluded(): boolean {
  const cl = document.body.classList;
  return (
    cl.contains('lyric-stage-open') ||
    cl.contains('albums-open') ||
    cl.contains('online-open') ||
    cl.contains('settings-open') ||
    cl.contains('stats-open')
  );
}

function hasVisibleKaraokeTarget(): boolean {
  if (isMiniMode()) {
    return Boolean(miniActiveWords && miniWordSpans.length > 0);
  }
  if (isMainLyricsOccluded()) return false;
  return Boolean(activeWords && activeWordSpans.length > 0);
}

function stopKaraokeLoop(): void {
  if (karaokeRafId) {
    cancelAnimationFrame(karaokeRafId);
    karaokeRafId = 0;
  }
  if (karaokeTimerId !== null) {
    clearTimeout(karaokeTimerId);
    karaokeTimerId = null;
  }
}

function syncActiveLineWords(
  timeSec?: number,
  { immediateFollow = false }: { immediateFollow?: boolean } = {}
): void {
  const timeMs =
    typeof timeSec === 'number' && Number.isFinite(timeSec)
      ? Math.max(0, timeSec * 1000)
      : audioClock.getTimeMs(audio);
  const smooth = !isPerformanceMode();

  if (isMiniMode()) {
    if (miniActiveWords && miniWordSpans.length > 0) {
      updateWordSpansProgress(miniWordSpans, miniActiveWords, timeMs, { smooth });
    }
    return;
  }

  if (!isMainLyricsOccluded() && activeWords && activeWordSpans.length > 0) {
    const res = updateWordSpansProgress(activeWordSpans, activeWords, timeMs, {
      smooth,
      lift: true,
      immediate: immediateFollow,
    });
    if (mainWordFollow.isFollowing()) {
      mainWordFollow.update(res.activeIndex, res.activeProgress, {
        immediate: immediateFollow,
        smooth,
      });
    }
  }
}

function refreshActiveWordRefs(): void {
  const index = state.currentLineIndex;
  const line = index >= 0 ? state.currentLyrics[index] : null;
  const dom = index >= 0 ? state.lyricDoms[index] : null;
  if (
    line &&
    !line.isStatic &&
    line.text &&
    Array.isArray(line.words) &&
    line.words.length > 0 &&
    dom
  ) {
    activeWords = line.words;
    activeWordSpans = Array.from(dom.querySelectorAll<HTMLElement>('.lyric-word'));
  } else {
    activeWords = null;
    activeWordSpans = [];
  }
}

function schedulePerfKaraokeTick(): void {
  if (karaokeTimerId !== null) {
    clearTimeout(karaokeTimerId);
    karaokeTimerId = null;
  }
  if (!audio || audio.paused || document.hidden || !hasVisibleKaraokeTarget()) return;

  const targetWords = isMiniMode() ? miniActiveWords : activeWords;
  const nowMs = Math.max(0, (Number(audio.currentTime) || 0) * 1000);
  const rate =
    Number.isFinite(audio.playbackRate) && audio.playbackRate > 0 ? audio.playbackRate : 1;

  let nextEventMs = getNextWordTransitionMs(targetWords, nowMs);
  const nextLine = state.currentLyrics[state.currentLineIndex + 1];
  if (nextLine && Number.isFinite(nextLine.time) && nextLine.time > nowMs) {
    const lineBoundaryMs = nextLine.time + 2;
    nextEventMs = nextEventMs === null ? lineBoundaryMs : Math.min(nextEventMs, lineBoundaryMs);
  }
  if (nextEventMs === null) return;

  const delay = Math.max(16, Math.min(60000, Math.ceil((nextEventMs - nowMs) / rate)));
  karaokeTimerId = setTimeout(() => {
    karaokeTimerId = null;
    if (!audio || audio.paused || document.hidden || !hasVisibleKaraokeTarget()) return;
    if (!isPerformanceMode()) {
      startKaraokeLoop();
      return;
    }
    const curSec = Number(audio.currentTime) || 0;
    syncLyrics(curSec);
    syncActiveLineWords(curSec);
    if (!audio.paused && !document.hidden && hasVisibleKaraokeTarget()) {
      schedulePerfKaraokeTick();
    }
  }, delay);
}

function startKaraokeLoop(): void {
  if (!audio || audio.paused || document.hidden || !hasVisibleKaraokeTarget()) {
    stopKaraokeLoop();
    return;
  }

  // 性能模式关闭渐变扫过，改为按下一词/下一行时间戳单次定时唤醒（0 rAF）
  if (isPerformanceMode()) {
    if (karaokeRafId) {
      cancelAnimationFrame(karaokeRafId);
      karaokeRafId = 0;
    }
    schedulePerfKaraokeTick();
    return;
  }

  if (karaokeTimerId !== null) {
    clearTimeout(karaokeTimerId);
    karaokeTimerId = null;
  }
  if (karaokeRafId) return;

  const tick = (nowPerf: number): void => {
    karaokeRafId = 0;
    if (!audio || audio.paused || document.hidden || !hasVisibleKaraokeTarget()) {
      return;
    }
    if (isPerformanceMode()) {
      schedulePerfKaraokeTick();
      return;
    }
    const timeMs = audioClock.getTimeMs(audio, nowPerf);
    const timeSec = timeMs / 1000;
    syncLyrics(timeSec);
    syncActiveLineWords(timeSec);
    if (!audio.paused && !document.hidden && hasVisibleKaraokeTarget() && !isPerformanceMode()) {
      karaokeRafId = requestAnimationFrame(tick);
    }
  };
  karaokeRafId = requestAnimationFrame(tick);
}

// 清空歌词状态：切换歌曲 / 空库复位时调用。
// 传了 song 就同时推一份空行占位文档，任务栏在歌词异步加载期间先显示新歌的歌名/歌手。
export function resetLyrics(song: Song | null = null): void {
  lyricsRequestToken++;
  if (lyricsCoalesceTimer !== null) {
    clearTimeout(lyricsCoalesceTimer);
    lyricsCoalesceTimer = null;
  }
  if (state.userScrollTimeout !== null) {
    clearTimeout(state.userScrollTimeout);
    state.userScrollTimeout = null;
  }
  state.isUserScrolling = false;
  stopKaraokeLoop();
  audioClock.reset();
  mainWordFollow.detach();
  activeWords = null;
  activeWordSpans = [];
  state.currentLyrics = [];
  state.currentLineIndex = -1;
  state.lyricDoms = [];
  state.lastDesktopText = null;
  if (btnLyricTranslation) btnLyricTranslation.style.display = 'none';
  pushDesktopLyrics('');
  setMiniLyrics();
  pushTaskbarLyricsDocument(song, []);
  window.dispatchEvent(new Event('dreamisle:lyrics-updated'));
}

// 校验插件直接返回的歌词行，过滤非法结构/非有限时间戳，避免二分检索和点击跳转产生 NaN
function normalizePluginLines(rawLines: unknown): AppLyricLine[] {
  if (!Array.isArray(rawLines) || rawLines.length === 0) return [];
  const cleaned: AppLyricLine[] = [];
  for (const item of rawLines) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === 'string' ? rec.text : '';
    const translation = typeof rec.translation === 'string' ? rec.translation : '';
    if (!text && !translation) continue;
    if (rec.isStatic) {
      cleaned.push({
        ...(rec as Partial<AppLyricLine>),
        time: 0,
        text,
        translation,
        isStatic: true,
      });
      continue;
    }
    const time = Number(rec.time);
    if (!Number.isFinite(time) || time < 0) continue;
    cleaned.push({ ...(rec as Partial<AppLyricLine>), time, text, translation });
  }
  if (cleaned.length > 1 && !cleaned[0].isStatic) {
    cleaned.sort((a, b) => a.time - b.time);
  }
  for (let i = 0; i < cleaned.length; i++) {
    const cur = cleaned[i];
    if (cur.isStatic) {
      delete cur.words;
      continue;
    }
    const next = cleaned[i + 1];
    const normalizedWords = normalizeLyricWords(
      cur.words,
      cur.time,
      next && !next.isStatic ? next.time : undefined
    );
    if (normalizedWords) {
      cur.words = normalizedWords;
    } else {
      delete cur.words;
    }
  }
  return cleaned;
}

// 向主进程推送任务栏歌词文档（fire-and-forget，不阻塞歌词渲染）
function pushTaskbarLyricsDocument(song: Song | null, lines: readonly AppLyricLine[]): void {
  window.dreamApi.setTaskbarLyricsDocument(buildLyricDocument(song, lines));
}

export async function loadAndRenderLyrics(
  song: Song,
  preloadedLrcData: unknown = undefined
): Promise<void> {
  resetLyrics(song);
  const token = lyricsRequestToken;

  // 启动预热已带回歌词数据时直接解析渲染，免去一次 IPC 与“加载歌词中”占位闪烁
  if (preloadedLrcData !== undefined) {
    if (lyricsScroll) lyricsScroll.scrollTop = 0;
    await fetchAndRenderLyrics(song, token, preloadedLrcData);
    return;
  }

  if (lyricsScroll) {
    lyricsScroll.innerHTML = `<p class="lyric-line placeholder" data-placeholder-kind="loading">${t('lyrics.loading')}</p>`;
    lyricsScroll.scrollTop = 0;
  }

  // 快速连切歌曲时合并 55ms，避免中间废弃曲目并发 parseFile 抢占主进程磁盘 I/O 与封面加载
  const now = performance.now();
  const isRapid = now - lastLyricsSwitchAt < LYRICS_RAPID_WINDOW_MS;
  lastLyricsSwitchAt = now;
  if (isRapid) {
    lyricsCoalesceTimer = setTimeout(() => {
      lyricsCoalesceTimer = null;
      if (token === lyricsRequestToken) fetchAndRenderLyrics(song, token);
    }, LYRICS_COALESCE_MS);
    return;
  }

  await fetchAndRenderLyrics(song, token);
}

async function fetchAndRenderLyrics(
  song: Song,
  token: number,
  preloadedLrcData: unknown = undefined
): Promise<void> {
  let lrcData: unknown = null;
  if (preloadedLrcData !== undefined) {
    lrcData = preloadedLrcData;
  } else {
    try {
      lrcData = await window.dreamApi.getLyrics(song.path, {
        title: song.title,
        artist: song.artist,
        album: song.album || null,
        duration: song.duration ?? null,
      } as SongSnapshot);
    } catch {
      lrcData = null;
    }
  }
  if (token !== lyricsRequestToken) return;

  let parsed: ParsedAppLyrics = { metadata: {}, lines: [] };
  if (lrcData) {
    if (typeof lrcData === 'object' && lrcData !== null) {
      const obj = lrcData as RawLyricsObject;
      if (obj.pluginLyrics) {
        if (Array.isArray(obj.lines) && obj.lines.length > 0) {
          parsed = {
            metadata: {},
            lines: stripCreditLines(
              normalizePluginLines(obj.lines) as unknown as ReadonlyArray<
                AppLyricLine & Record<string, unknown>
              >
            ),
          };
        } else if (obj.lrc) {
          parsed = parseBilingualLyrics(
            repairMojibakeText(obj.lrc),
            obj.tlyric ? repairMojibakeText(obj.tlyric) : ''
          );
        } else if (obj.tlyric) {
          parsed = parseLyricsText(repairMojibakeText(obj.tlyric));
        }
      } else if (lrcData instanceof Uint8Array || ArrayBuffer.isView(lrcData)) {
        try {
          parsed = parseLyricsText(decodeLyricsBuffer(lrcData));
        } catch {
          // ignore decode error
        }
      } else if (Array.isArray(obj.syncText) && obj.syncText.length > 0) {
        // 富格式歌词源:统一转 LRC 文本走解析器,使内嵌同步歌词同样支持行内双语拆分
        parsed = parseSyncLyrics(obj.syncText);
      } else if (typeof obj.text === 'string') {
        parsed = parseLyricsText(repairMojibakeText(obj.text));
      } else if (obj.type === 'Buffer') {
        try {
          parsed = parseLyricsText(decodeLyricsBuffer(obj.data));
        } catch {
          // ignore decode error
        }
      }
    } else if (typeof lrcData === 'string') {
      parsed = parseLyricsText(repairMojibakeText(lrcData));
    }
  }

  // 去掉内嵌歌词常见的「歌名 - 歌手」头部；制作信息已在解析阶段剔除
  state.currentLyrics = stripSongHeader(
    parsed.lines as unknown as ReadonlyArray<AppLyricLine & Record<string, unknown>>,
    {
      title: song.title,
      artist: song.artist,
      album: song.album ?? undefined,
    },
    parsed.metadata
  );
  renderLyricsToDom();
  // 暂停恢复或异步晚到的歌词加载完成后立即对齐当前播放进度，避免停在顶部未高亮状态
  syncLyrics(Number(audio?.currentTime) || 0);
  // 解析完成后再推完整文档；此时任务栏可从占位（歌名/歌手）切到歌词行
  pushTaskbarLyricsDocument(song, state.currentLyrics);
}

// ── 渐变：离当前播放行越远，越糊、也越暗 ──
//
// 目标效果：当前句清晰，上下逐行变虚、变淡（参考 Salt Player 的歌词层次）。
// 每行整行统一模糊，不做行内渐变；远处行同时降透明度，否则会像一块糊住的污渍。
//
// 以主界面字号（当前行 36u≈24px、其余 28u≈19px）为准的取值：
//   距离   0     1     2     3     4     ≥5
//   模糊   0    0.65  1.30  1.95  2.60  3.25→3.5
//   亮度  1.00  0.85  0.70  0.55  0.40  0.35
const BLUR_STEP = 0.65;
const BLUR_MAX = 3.5;
const DIM_STEP = 0.15;
const DIM_MIN = 0.35;

// 每行上次写入时用的距离。距离没变就跳过 —— 距离超过封顶之后大多数行都不再变化，
// 不跳过的话每次换行都要给整首歌词（可能几百行）重写一遍自定义属性，
// 每行还各自跑一次 filter/opacity 过渡。
let lineDist: number[] = [];

function applyBlurGradient(): void {
  // 静态歌词（无时间戳的纯文本）压根没有「当前行」，整块统一就行，不做梯度
  if (state.lyricDoms.length === 0 || state.currentLyrics[0]?.isStatic) return;
  // 还没唱到第一句时 currentLineIndex 是 -1；按第 0 行算，
  // 否则梯度会停在「上一次有效位置」不再更新
  const active = Math.max(0, state.currentLineIndex);
  for (let i = 0; i < state.lyricDoms.length; i++) {
    const dist = Math.abs(i - active);
    if (lineDist[i] === dist) continue;
    lineDist[i] = dist;
    applyLineDepth(state.lyricDoms[i], dist);
  }
}

// 把「离当前行多远」折算成模糊量与亮度，写进该行的自定义属性（CSS 负责消费）
function applyLineDepth(el: HTMLElement, dist: number): void {
  el.style.setProperty('--lyric-blur', `${Math.min(BLUR_MAX, dist * BLUR_STEP)}px`);
  el.style.setProperty('--lyric-dim', `${Math.max(DIM_MIN, 1 - dist * DIM_STEP)}`);
}

// 将当前激活歌词行滚回视口中央；instant=true 时绕过 CSS scroll-behavior:smooth 直接落位
// （用于从小窗/浮层返回、重渲染、窗口尺寸变化等场景，避免从顶部慢吞吞滑下来）。
export function scrollActiveLyricIntoView({ instant = false }: { instant?: boolean } = {}): void {
  if (
    state.isUserScrolling ||
    isMiniMode() ||
    !lyricsScroll ||
    !lyricsContainer ||
    state.currentLineIndex === -1
  ) {
    return;
  }
  const activeLine = state.lyricDoms[state.currentLineIndex];
  if (!activeLine || lyricsContainer.clientHeight <= 0) return;

  const targetTop = Math.max(
    0,
    activeLine.offsetTop - lyricsContainer.clientHeight / 2 + activeLine.clientHeight / 2
  );
  if (instant) {
    lyricsScroll.scrollTo({ top: targetTop, behavior: 'instant' as ScrollBehavior });
  } else {
    lyricsScroll.scrollTop = targetTop;
  }
}

export function renderLyricsToDom(): void {
  if (!lyricsScroll) return;
  stopKaraokeLoop();
  mainWordFollow.detach();
  activeWords = null;
  activeWordSpans = [];
  lyricsScroll.innerHTML = '';
  state.lyricDoms = [];
  lineDist = []; // 行重建了，上一版记的距离不再对应，必须清掉

  // 当前歌词没有任何翻译行时,隐藏翻译开关按钮
  const hasAnyTranslation = (state.currentLyrics || []).some((l) => l.translation);
  if (btnLyricTranslation) btnLyricTranslation.style.display = hasAnyTranslation ? 'flex' : 'none';

  if (state.currentLyrics && state.currentLyrics.length > 0) {
    const fragment = document.createDocumentFragment();
    const isStatic = state.currentLyrics[0].isStatic;

    state.currentLyrics.forEach((line, index) => {
      const p = document.createElement('p');
      p.className = 'lyric-line';
      p.dataset.index = String(index);

      // 原文 + 翻译(原文下方小字,可开关);原文缺失时翻译顶替为主文本
      const mainText = line.text || line.translation || '';
      const translation =
        state.showLyricsTranslation && line.text && line.translation ? line.translation : null;
      // 原文与译文是两个独立 span（原来中间夹了 <br>）。样式上靠 flex 列 +
      // 5px 间距把它们贴成一对，不需要换行符。
      const textSpan = document.createElement('span');
      textSpan.className = 'lyric-text';
      if (!isStatic && line.text && Array.isArray(line.words) && line.words.length > 0) {
        renderWordSpans(textSpan, line.words, mainText);
      } else {
        textSpan.textContent = mainText;
      }
      p.appendChild(textSpan);

      if (translation) {
        const transSpan = document.createElement('span');
        transSpan.className = 'lyric-translation';
        transSpan.textContent = translation;
        p.appendChild(transSpan);
      }

      if (!isStatic) {
        p.onclick = () => {
          if (!Number.isFinite(line.time)) return;
          if (state.userScrollTimeout !== null) {
            clearTimeout(state.userScrollTimeout);
            state.userScrollTimeout = null;
          }
          state.isUserScrolling = false;
          const targetSec = Math.max(0, line.time / 1000);
          if (!audio || audio.paused) {
            resumeOrPlayCurrent({ seekToSec: targetSec });
          } else {
            audio.currentTime = targetSec;
            audioClock.reset(targetSec * 1000);
            syncLyrics(targetSec);
          }
        };
      } else {
        p.style.cursor = 'default';
        p.style.opacity = '0.9';
        p.style.margin = '8px 0';
      }
      fragment.appendChild(p);
      state.lyricDoms.push(p);
    });
    lyricsScroll.appendChild(fragment);

    // 重渲染后恢复当前播放行的高亮(翻译开关切换会触发重渲染,currentLineIndex 未变)
    if (!isStatic && state.currentLineIndex !== -1 && state.lyricDoms[state.currentLineIndex]) {
      const activeEl = state.lyricDoms[state.currentLineIndex];
      activeEl.classList.add('active');
      refreshActiveWordRefs();
      setupLineMarquee(activeEl);
      syncActiveLineWords(audio?.currentTime ?? 0, { immediateFollow: true });
      startKaraokeLoop();
      // innerHTML = '' 会把 scrollTop 归零；行号没变时 syncLyrics 会提前 return，
      // 所以这里必须主动把当前行滚回视口中央。
      scrollActiveLyricIntoView({ instant: true });
    }
    applyBlurGradient(); // 重渲染后模糊梯度也要补一遍（开关翻译会走到这里）
  } else {
    lyricsScroll.innerHTML = `<p class="lyric-line placeholder" data-placeholder-kind="empty">Dreamisle<br><br>${t('lyrics.noLyrics')}</p>`;
  }
  window.dispatchEvent(new Event('dreamisle:lyrics-updated'));
}

// 只读查询指定秒数对应的时轴歌词原文（供进度条悬停/拖动预览气泡使用，不触发滚动与桌面歌词推送）
export function getLyricPreviewAt(timeSec: number): string {
  if (!state.currentLyrics.length || state.currentLyrics[0]?.isStatic) return '';
  const idx = universalLyricParser.getCurrentIndex(state.currentLyrics, timeSec * 1000);
  if (idx < 0 || !state.currentLyrics[idx]) return '';
  const line = state.currentLyrics[idx];
  return (line.text || line.translation || '').trim();
}

export function syncLyrics(currentTime: number): void {
  if (
    !state.currentLyrics.length ||
    state.currentLyrics[0].isStatic ||
    state.lyricDoms.length === 0
  ) {
    setMiniLyrics();
    pushDesktopLyrics('');
    return;
  }

  // 二分定位当前行(歌词时间为毫秒)
  const activeIndex = universalLyricParser.getCurrentIndex(state.currentLyrics, currentTime * 1000);

  if (activeIndex === state.currentLineIndex) {
    syncActiveLineWords(currentTime);
    return;
  }

  if (state.currentLineIndex !== -1 && state.lyricDoms[state.currentLineIndex]) {
    const prev = state.lyricDoms[state.currentLineIndex];
    prev.classList.remove('active');
    // 必须一并清掉滚动动画：只移除 active 的话，凡是当过当前行的歌词都会
    // 永久保留 overflowing 的水平偏移，表现为左侧文字被裁掉。
    clearLineMarquee(prev);
  }

  state.currentLineIndex = activeIndex;
  applyBlurGradient(); // 换了当前行，整条梯度跟着挪一格

  if (activeIndex !== -1 && state.lyricDoms[activeIndex]) {
    const targetLine = state.lyricDoms[activeIndex];
    targetLine.classList.add('active');
    scrollActiveLyricIntoView();

    refreshActiveWordRefs();
    setupLineMarquee(targetLine); // 激活行长文本水平跟随 / 滚动
    syncActiveLineWords(currentTime, { immediateFollow: true });

    if (state.currentLyrics[activeIndex]) {
      // 小窗只显示原文；桌面歌词第一行原文，第二行优先翻译、没有翻译时显示下一句；同时向插件桥接提供四行上下文
      const line = state.currentLyrics[activeIndex];
      const next = state.currentLyrics[activeIndex + 1];
      setMiniLyrics(activeIndex);
      pushDesktopLyrics(
        line.text || '',
        desktopSecondText(line, next),
        line.text ? line.words || null : null,
        buildLyricContext(activeIndex)
      );
    }

    if (hasVisibleKaraokeTarget()) startKaraokeLoop();
    else stopKaraokeLoop();
  } else {
    stopKaraokeLoop();
    mainWordFollow.detach();
    activeWords = null;
    activeWordSpans = [];
    if (!state.isUserScrolling && lyricsScroll && !isMiniMode()) {
      lyricsScroll.scrollTop = 0;
    }
    setMiniLyrics(-1);
    pushDesktopLyrics('');
  }
}

function syncTranslationButtonMeta(): void {
  if (!btnLyricTranslation) return;
  const titleKey = state.showLyricsTranslation
    ? 'lyrics.translationHide'
    : 'lyrics.translationShow';
  btnLyricTranslation.classList.toggle('active', state.showLyricsTranslation);
  btnLyricTranslation.dataset.i18nTitle = titleKey;
  btnLyricTranslation.title = t(titleKey);
}

// 翻译开关:更新按钮激活态与标题,重渲染歌词
export function setLyricsTranslationVisible(visible: boolean): void {
  state.showLyricsTranslation = !!visible;
  syncTranslationButtonMeta();
  renderLyricsToDom();
  // 翻译开关会影响桌面歌词第二行：翻译或下一句，立即重推
  pushCurrentDesktopLyrics();
}

export function toggleLyricsTranslation(): void {
  setLyricsTranslationVisible(!state.showLyricsTranslation);
  window.dreamApi.setLyricsTranslation(state.showLyricsTranslation).catch(() => {});
}

// 清除一行的水平滚动状态（换行时对旧行调用，否则它会一直偏移）
function clearLineMarquee(lineEl: HTMLElement | null): void {
  mainWordFollow.detach();
  if (!lineEl) return;
  for (const el of [
    lineEl.querySelector('.lyric-text'),
    lineEl.querySelector('.lyric-translation'),
  ]) {
    if (el) el.classList.remove('overflowing', 'word-follow');
  }
}

// 激活行长文本水平滚动：逐字行优先跟随当前唱到的词平滑平移，普通行和译文走往返跑马灯
function setupLineMarquee(lineEl: HTMLElement): void {
  mainWordFollow.detach();

  const textEl = lineEl.querySelector<HTMLElement>('.lyric-text');
  const transEl = lineEl.querySelector<HTMLElement>('.lyric-translation');

  if (textEl) {
    textEl.classList.remove('overflowing');
    if (activeWords && activeWordSpans.length > 0 && !isMiniMode() && !isMainLyricsOccluded()) {
      mainWordFollow.attach(textEl, lineEl, activeWordSpans, 0.4);
    } else {
      const overflow = textEl.scrollWidth - lineEl.clientWidth;
      if (overflow > 0) {
        textEl.classList.add('overflowing');
        textEl.style.setProperty('--marquee-shift', `-${overflow}px`);
        textEl.style.setProperty('--marquee-duration', `${Math.max(4, overflow / 40)}s`);
      }
    }
  }

  if (transEl) {
    const overflow = transEl.scrollWidth - lineEl.clientWidth;
    if (overflow > 0) {
      transEl.classList.add('overflowing');
      transEl.style.setProperty('--marquee-shift', `-${overflow}px`);
      transEl.style.setProperty('--marquee-duration', `${Math.max(4, overflow / 40)}s`);
    } else {
      transEl.classList.remove('overflowing');
    }
  }
}

// 桌面歌词第二行：有翻译时显示翻译（受翻译开关控制），否则显示下一句
function desktopSecondText(line: AppLyricLine, next: AppLyricLine | undefined): string {
  const translation = state.showLyricsTranslation ? line.translation || '' : '';
  return translation || (next ? next.text || '' : '');
}

// 为插件桥接提供相邻行上下文与原始译文（供外部 HUD 独立开关翻译）
function buildLyricContext(index: number): LyricContext {
  const list = state.currentLyrics || [];
  const cur = index >= 0 ? list[index] : null;
  return {
    prevText: index > 0 ? list[index - 1]?.text || '' : '',
    translation: cur?.translation || '',
    nextText: index >= 0 ? list[index + 1]?.text || '' : '',
    next2Text: index >= 0 ? list[index + 2]?.text || '' : '',
  };
}

// 向主进程推送桌面歌词：当前行 + 第二行（双行模式用）+ 可选逐字时间信息与上下文，变化时才推送
export function pushDesktopLyrics(
  text: string,
  secondText = '',
  words: LyricWordItem[] | null = null,
  context: LyricContext | null = null
): void {
  const normalizedWords = Array.isArray(words) && words.length > 0 ? words : null;
  const wordsKey = normalizedWords
    ? `${normalizedWords[0].time}:${normalizedWords[normalizedWords.length - 1].endTime}:${normalizedWords.length}`
    : '';
  const songPath = state.songs[state.currentIndex]?.path || null;
  const prevText = typeof context?.prevText === 'string' ? context.prevText : '';
  const translation = typeof context?.translation === 'string' ? context.translation : '';
  const nextText = typeof context?.nextText === 'string' ? context.nextText : '';
  const next2Text = typeof context?.next2Text === 'string' ? context.next2Text : '';
  const key = `${songPath || ''}\u0000${text}\u0000${secondText}\u0000${prevText}\u0000${translation}\u0000${nextText}\u0000${next2Text}\u0000${wordsKey}`;
  if (key === state.lastDesktopText) return;
  state.lastDesktopText = key;
  Promise.resolve(
    window.dreamApi.updateDesktopLyrics({
      text,
      secondText,
      prevText,
      translation,
      nextText,
      next2Text,
      words: normalizedWords,
      songPath,
    })
  ).catch(() => {});
}

// 翻译开关变化后立即重推当前行，让桌面歌词第二行同步切换
function pushCurrentDesktopLyrics(): void {
  const index = state.currentLineIndex;
  const line = index >= 0 ? state.currentLyrics[index] : null;
  if (!line) {
    pushDesktopLyrics('');
    return;
  }
  const next = state.currentLyrics[index + 1];
  pushDesktopLyrics(
    line.text || '',
    desktopSecondText(line, next),
    line.text ? line.words || null : null,
    buildLyricContext(index)
  );
}

export function bindLyricsEvents(): void {
  if (btnLyricTranslation) btnLyricTranslation.onclick = toggleLyricsTranslation;

  if (audio) {
    audio.addEventListener('play', () => {
      audioClock.reset((Number(audio.currentTime) || 0) * 1000);
      startKaraokeLoop();
    });
    audio.addEventListener('pause', () => {
      stopKaraokeLoop();
      audioClock.reset((Number(audio.currentTime) || 0) * 1000);
      syncActiveLineWords(audio.currentTime, { immediateFollow: true });
    });
    audio.addEventListener('seeked', () => {
      audioClock.reset((Number(audio.currentTime) || 0) * 1000);
      syncLyrics(audio.currentTime);
      syncActiveLineWords(audio.currentTime, { immediateFollow: true });
      startKaraokeLoop();
    });
    audio.addEventListener('ratechange', () => {
      audioClock.reset((Number(audio.currentTime) || 0) * 1000);
      if (isPerformanceMode() && !audio.paused) {
        startKaraokeLoop();
      }
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopKaraokeLoop();
    } else {
      audioClock.reset((Number(audio?.currentTime) || 0) * 1000);
      syncActiveLineWords(audio?.currentTime ?? 0, { immediateFollow: true });
      startKaraokeLoop();
    }
  });

  // 监听全屏浮层遮挡 / 小窗模式 / 性能模式切换：
  // 1. 小窗切回主窗口时 .lyrics-container 从 display:none 恢复，Chromium 会把 scrollTop 归零，
  //    无论当前是否为逐字歌词，都必须立刻（并在下一帧窗口尺寸落定后）把当前行拉回居中；
  // 2. 被 F6 舞台等遮挡时停掉主界面逐字空跑，恢复可见时立刻对齐。
  let lastViewKey = '';
  let wasMiniMode = isMiniMode();
  let wasOccluded = isMainLyricsOccluded();
  let restoreScrollRafId = 0;
  const syncKaraokeViewState = (): void => {
    const nowMini = isMiniMode();
    const nowOccluded = isMainLyricsOccluded();
    const viewKey = `${nowMini ? 1 : 0}:${nowOccluded ? 1 : 0}:${isPerformanceMode() ? 1 : 0}`;
    if (viewKey === lastViewKey) return;
    lastViewKey = viewKey;

    const exitedMini = wasMiniMode && !nowMini;
    const exitedOverlay = wasOccluded && !nowOccluded;
    wasMiniMode = nowMini;
    wasOccluded = nowOccluded;

    if ((exitedMini || exitedOverlay) && !nowMini && !nowOccluded) {
      const restoreLayout = (): void => {
        if (isMiniMode() || isMainLyricsOccluded()) return;
        if (state.currentLineIndex !== -1 && state.lyricDoms[state.currentLineIndex]) {
          setupLineMarquee(state.lyricDoms[state.currentLineIndex]);
        }
        scrollActiveLyricIntoView({ instant: true });
        syncActiveLineWords(audio?.currentTime ?? 0, { immediateFollow: true });
      };
      restoreLayout();
      if (restoreScrollRafId) cancelAnimationFrame(restoreScrollRafId);
      restoreScrollRafId = requestAnimationFrame(() => {
        restoreScrollRafId = 0;
        restoreLayout();
      });
    }

    if (!hasVisibleKaraokeTarget()) {
      stopKaraokeLoop();
      return;
    }

    audioClock.reset((Number(audio?.currentTime) || 0) * 1000);
    if (!nowMini && state.currentLineIndex !== -1 && state.lyricDoms[state.currentLineIndex]) {
      setupLineMarquee(state.lyricDoms[state.currentLineIndex]);
    }
    syncActiveLineWords(audio?.currentTime ?? 0, { immediateFollow: true });
    startKaraokeLoop();
  };
  syncKaraokeViewState();
  new MutationObserver(syncKaraokeViewState).observe(document.body, {
    attributes: true,
    attributeFilter: ['class'],
  });

  lyricsScroll?.addEventListener(
    'wheel',
    () => {
      state.isUserScrolling = true;
      if (state.userScrollTimeout !== null) clearTimeout(state.userScrollTimeout);
      state.userScrollTimeout = setTimeout(() => {
        state.isUserScrolling = false;
        scrollActiveLyricIntoView();
      }, 3000);
    },
    { passive: true }
  );

  window.addEventListener('dreamisle:language-changed', () => {
    syncTranslationButtonMeta();
    if (lyricsScroll && state.currentLyrics.length === 0) {
      const placeholder = lyricsScroll.querySelector<HTMLElement>('.lyric-line.placeholder');
      const kind = placeholder?.dataset?.placeholderKind;
      if (placeholder && kind === 'loading') {
        placeholder.textContent = t('lyrics.loading');
      } else if (placeholder && kind === 'empty') {
        placeholder.innerHTML = `Dreamisle<br><br>${t('lyrics.noLyrics')}`;
      }
    }
  });

  // 窗口尺寸变化时重测激活行溢出并重新居中当前行（含退出小窗、最大化、全屏切换）
  window.addEventListener('resize', () => {
    if (isMiniMode()) return;
    if (state.currentLineIndex !== -1 && state.lyricDoms[state.currentLineIndex]) {
      setupLineMarquee(state.lyricDoms[state.currentLineIndex]);
      scrollActiveLyricIntoView({ instant: true });
      syncActiveLineWords(audio?.currentTime ?? 0, { immediateFollow: true });
    }
  });

  // 延迟拉起的在线歌词插件就绪后：若当前曲目仍无歌词（例如冷启动早于 initPlugins），自动补拉一次
  let lastRunningLyricsProvidersKey = '';
  window.addEventListener('dreamisle:plugins-changed', () => {
    const runningProviders = ((state.plugins || []) as PluginWithManifest[])
      .filter(
        (p) =>
          p.enabled &&
          !p.invalid &&
          p.status === 'running' &&
          Array.isArray(p.manifest?.capabilities) &&
          (p.manifest.capabilities.includes('lyrics-provider') ||
            p.manifest.capabilities.includes('music-source'))
      )
      .map((p) => p.id)
      .sort()
      .join(',');

    if (runningProviders === lastRunningLyricsProvidersKey) return;
    lastRunningLyricsProvidersKey = runningProviders;
    if (!runningProviders) return;

    const currentSong = state.songs[state.currentIndex];
    if (currentSong && state.currentLyrics.length === 0) {
      loadAndRenderLyrics(currentSong);
    }
  });
}
