// 任务栏歌词条渲染器。
// 主进程只转发文档/播放状态；这里用本地时钟推算当前时间，rAF 里跨行边界，
// 不必依赖主窗口 timeupdate 的频率。只有显示内容真正变化时才改 DOM。
import { resolveDisplay } from './taskbar-gap.js';
import { sanitizeFontFamily } from '../shared/taskbar-style.js';
import {
  WordFollowScroller,
  getNextWordTransitionMs,
  renderWordSpans,
  updateWordSpansProgress,
} from '../shared/lyric-word-dom.js';
import { RemotePlaybackClock } from '../shared/lyric-clock.js';
import type { LyricWordItem, TaskbarLyricDocument, TaskbarLyricPlayback } from '../shared/types.js';

interface TaskbarRuntimeConfig {
  fontFamily?: string;
  fontWeight?: number;
  textColor?: string;
  translationVisible?: boolean;
  performanceMode?: boolean;
  verticalTaskbar?: boolean;
  fixedLength?: boolean;
  fixedAlign?: 'start' | 'end' | string;
  lightTaskbar?: boolean;
  labels?: {
    appName?: string;
  };
}

interface TaskbarDisplaySnapshot {
  mode: 'hidden' | 'title' | 'lyric';
  title: string;
  artist: string;
  lineIndex: number;
  text: string;
  translation: string;
  nextText: string;
  words: LyricWordItem[] | null;
}

interface PlaybackCursor {
  songPath: string | null;
  currentTimeMs: number;
}

const strip = document.getElementById('strip') as HTMLDivElement;
const coverEl = document.getElementById('cover') as HTMLImageElement;
const textcolEl = document.getElementById('textcol') as HTMLDivElement | null;
const lineEl = document.getElementById('line') as HTMLDivElement;
const translationEl = document.getElementById('translation') as HTMLDivElement;

const COVER_GAP_PX = 10;
const COVER_FALLBACK_PX = 36;

let config: TaskbarRuntimeConfig | null = null;
let doc: TaskbarLyricDocument | null = null;
let playback: TaskbarLyricPlayback | null = null;
let coverVisible = false;
let performanceMode = false;
// 防回跳平滑时钟：主窗口 200ms 同步时平滑收束偏差，避免扫字边缘周期性回弹
const clock = new RemotePlaybackClock();
const wordFollow = new WordFollowScroller();
// 上一次写进 DOM 的显示内容；rAF 每帧都会算，但只有变化时才动 DOM
let lastRenderKey = '';
let reportedWidth = -1;
let currentWords: LyricWordItem[] | null = null;
let currentWordSpans: HTMLSpanElement[] = [];
let rafId = 0;
let lineTimerId: ReturnType<typeof setTimeout> | null = null;
// 复用游标对象，避免高频调度时每帧新建 playback 浅拷贝对象
const playbackCursor: PlaybackCursor = { songPath: null, currentTimeMs: 0 };

// 用一拍播放状态更新本地平滑时钟。切歌时即使 songPath 与文档不一致也照常记录：
// resolveDisplay 会拒绝拿它定位旧文档的歌词行。
function applyPlayback(next: TaskbarLyricPlayback | null | undefined): void {
  playback = next || null;
  clock.update(playback);
}

function currentTimeMs(): number {
  return clock.getTimeMs();
}

function resolveNow(): TaskbarDisplaySnapshot {
  if (!playback) return resolveDisplay({ doc, playback: null }) as TaskbarDisplaySnapshot;
  playbackCursor.songPath = playback.songPath;
  playbackCursor.currentTimeMs = currentTimeMs();
  return resolveDisplay({ doc, playback: playbackCursor }) as TaskbarDisplaySnapshot;
}

// 行切换：类里用 transition:none 立即落到起始态，移除类后按基础规则 180ms 淡入。
// 连续换行时重新添加类会立刻重置，不会叠加多个过渡。
function replayLineTransition(): void {
  lineEl.classList.add('line-change');
  void lineEl.offsetWidth; // 提交起始状态
  lineEl.classList.remove('line-change');
}

function updateDisplay(display: TaskbarDisplaySnapshot): boolean {
  const wordsKey =
    display.mode === 'lyric' && Array.isArray(display.words) && display.words.length > 0
      ? `${display.words[0].time}:${display.words[display.words.length - 1].endTime}:${display.words.length}`
      : '';
  const key = [
    display.mode,
    display.title,
    display.artist,
    display.text,
    display.translation,
    display.nextText,
    wordsKey,
  ].join('\u0000');
  if (key === lastRenderKey) return false;
  lastRenderKey = key;

  const titleMode = display.mode === 'title';
  const hidden = display.mode === 'hidden';

  // 兜底文案（config.labels.appName）只在没有文档时使用
  const primary = hidden ? config?.labels?.appName || '' : titleMode ? display.title : display.text;
  // 参考项目的双行：优先当前句译文；没有译文时显示下一句。
  // 标题模式下第二行固定是歌手。翻译开关只影响“当前句译文”，不影响下一句。
  let secondary = '';
  if (!hidden) {
    if (titleMode) secondary = display.artist;
    else if (display.translation && (!config || config.translationVisible !== false)) {
      secondary = display.translation;
    } else {
      secondary = display.nextText || '';
    }
  }
  const showSecondary = !!secondary;

  const nextWords =
    display.mode === 'lyric' && Array.isArray(display.words) && display.words.length > 0
      ? display.words
      : null;

  wordFollow.detach();

  if (nextWords) {
    const prevText = lineEl.textContent;
    currentWords = nextWords;
    currentWordSpans = renderWordSpans(lineEl, nextWords, primary);
    if (prevText !== primary) replayLineTransition();
  } else {
    currentWords = null;
    currentWordSpans = [];
    if (lineEl.textContent !== primary || lineEl.childElementCount > 0) {
      lineEl.textContent = primary;
      replayLineTransition();
    }
  }

  translationEl.textContent = showSecondary ? secondary : '';
  translationEl.hidden = !showSecondary;

  applyMarquee();
  reportWidth();
  return true;
}

// ── 宽度上报 ──
// 主进程根据内容宽度收放窗口；测量的是封面 + 文本本身，窗口内边距由主进程统一加。
function coverZoneWidth(): number {
  if (!coverVisible) return 0;
  const width = coverEl.getBoundingClientRect().width || COVER_FALLBACK_PX;
  return width + COVER_GAP_PX;
}

function reportWidth(): void {
  // 横排报内容宽度；竖排报沿任务栏长轴（y）的内容长度。
  // 主进程统一把它当作歌词条的“长轴尺寸”。
  let length: number;
  if (config?.verticalTaskbar) {
    const coverLength = coverVisible
      ? (coverEl.getBoundingClientRect().height || COVER_FALLBACK_PX) + COVER_GAP_PX
      : 0;
    length = Math.ceil(coverLength + Math.max(lineEl.scrollHeight, translationEl.scrollHeight));
  } else {
    length = Math.ceil(coverZoneWidth() + Math.max(lineEl.scrollWidth, translationEl.scrollWidth));
  }
  if (!Number.isFinite(length) || length <= 0 || length === reportedWidth) return;
  reportedWidth = length;
  window.taskbarApi.reportWidth(length);
}

// ── 长行 marquee ──
// 动态插入 keyframes（CSSOM 不算内联样式，CSP style-src 'self' 下仍可用），
// 让两端各停 0.8s；静态 keyframes 作为 CSSOM 被拒时的降级版本。
let marqueeRuleIndex: number | null = null;

function ensureMarqueeKeyframes(durationSec: number): void {
  const sheet = document.styleSheets[0];
  if (!sheet) return;

  const pausePct = Math.min(45, (0.8 / durationSec) * 100);
  if (marqueeRuleIndex !== null) {
    try {
      sheet.deleteRule(marqueeRuleIndex);
    } catch {
      // 样式表被替换或规则已不在，忽略；下一帧会让 marquee 重新评估
    }
    marqueeRuleIndex = null;
  }

  const rule =
    '@keyframes taskbar-marquee {' +
    `0%, ${pausePct.toFixed(3)}% { transform: translateX(0); }` +
    `${(100 - pausePct).toFixed(3)}%, 100% { transform: translateX(var(--marquee-distance, 0px)); }` +
    '}';
  try {
    marqueeRuleIndex = sheet.insertRule(rule, sheet.cssRules.length);
  } catch {
    // CSSOM 不可用时保留 CSS 里的静态 keyframes
  }
}

function applyMarquee(): void {
  wordFollow.detach();
  // 竖排文字沿 y 轴排，横排 marquee 的 translateX 不适用；先保持静态。
  if (config?.verticalTaskbar) {
    lineEl.classList.remove('marquee');
    lineEl.style.removeProperty('--marquee-distance');
    lineEl.style.removeProperty('--marquee-duration');
    return;
  }

  // 横排逐字超宽行优先跟随当前唱到的字平滑平移，避免盲目跑马灯把高亮字滚出视野
  if (currentWords && currentWordSpans.length > 0 && textcolEl) {
    lineEl.classList.remove('marquee');
    lineEl.style.removeProperty('--marquee-distance');
    lineEl.style.removeProperty('--marquee-duration');
    wordFollow.attach(lineEl, textcolEl, currentWordSpans, 0.4);
    return;
  }

  const availableWidth = textcolEl?.clientWidth || window.innerWidth - 24 - coverZoneWidth();
  const overflow = lineEl.scrollWidth - availableWidth;
  if (overflow > 0) {
    const durationSec = Math.max(5, overflow / 45);
    lineEl.classList.add('marquee');
    lineEl.style.setProperty('--marquee-distance', `-${Math.ceil(overflow)}px`);
    lineEl.style.setProperty('--marquee-duration', `${durationSec}s`);
    ensureMarqueeKeyframes(durationSec);
  } else {
    lineEl.classList.remove('marquee');
    lineEl.style.removeProperty('--marquee-distance');
    lineEl.style.removeProperty('--marquee-duration');
  }
}

// ── 主进程下发 ──
function applyTextStyle(): void {
  const allowed = [400, 500, 600, 700];
  const requested = Number(config?.fontWeight);
  const weight = allowed.includes(requested) ? requested : 600;
  lineEl.style.fontWeight = String(weight);
  // 第二行比主行细一档，保留层级；最低 400
  translationEl.style.fontWeight = String(Math.max(400, weight - 100));

  // textColor 为 #rrggbb 时覆盖任务栏自适应色；auto 时清掉内联变量，
  // 让 body.light / body.dark 的规则生效。
  const color = typeof config?.textColor === 'string' ? config.textColor.toLowerCase() : 'auto';
  if (/^#[0-9a-f]{6}$/.test(color)) {
    const r = parseInt(color.slice(1, 3), 16);
    const g = parseInt(color.slice(3, 5), 16);
    const b = parseInt(color.slice(5, 7), 16);
    document.body.style.setProperty('--line-color', color);
    document.body.style.setProperty('--secondary-color', `rgba(${r}, ${g}, ${b}, 0.7)`);
  } else {
    document.body.style.removeProperty('--line-color');
    document.body.style.removeProperty('--secondary-color');
  }
}

function applyConfig(next: unknown): void {
  config = (next as TaskbarRuntimeConfig | null | undefined) || {};

  const light = config.lightTaskbar !== false;
  performanceMode = config.performanceMode === true;
  document.body.classList.toggle('light', light);
  document.body.classList.toggle('dark', !light);
  document.body.classList.toggle('performance-mode', performanceMode);
  document.body.classList.toggle('vertical', config.verticalTaskbar === true);
  document.body.classList.toggle('fixed-length', config.fixedLength === true);
  document.body.classList.toggle('fixed-start', config.fixedAlign === 'start');

  const safeFont = sanitizeFontFamily(config.fontFamily);
  strip.style.fontFamily = safeFont ? `"${safeFont}"` : '';
  applyTextStyle();

  // 翻译开关/字体/粗细/颜色/兜底文案都可能变化，强制重新渲染一次
  lastRenderKey = '';
  syncNow({ immediateFollow: true });
  requestAnimationFrame(() => {
    applyMarquee();
    reportWidth();
    syncNow({ immediateFollow: true });
  });
}

function applyCover(url: unknown): void {
  coverVisible = typeof url === 'string' && url.length > 0;
  if (coverVisible) {
    coverEl.src = url as string;
    coverEl.hidden = false;
  } else {
    coverEl.removeAttribute('src');
    coverEl.hidden = true;
  }
  // 封面出现/消失会改变文字可用宽度，强制重算一次
  lastRenderKey = '';
  syncNow({ immediateFollow: true });
  requestAnimationFrame(() => {
    applyMarquee();
    reportWidth();
    syncNow({ immediateFollow: true });
  });
}

coverEl.onerror = () => {
  if (!coverVisible && coverEl.hidden) return;
  coverVisible = false;
  coverEl.removeAttribute('src');
  coverEl.hidden = true;
  lastRenderKey = '';
  syncNow({ immediateFollow: true });
  requestAnimationFrame(() => {
    applyMarquee();
    reportWidth();
    syncNow({ immediateFollow: true });
  });
};

function stopScheduler(): void {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  if (lineTimerId !== null) {
    clearTimeout(lineTimerId);
    lineTimerId = null;
  }
}

function hasActiveTimedLyrics(): boolean {
  return Boolean(
    clock.playing &&
    doc &&
    doc.songPath &&
    !doc.isStatic &&
    Array.isArray(doc.lines) &&
    doc.lines.length > 0 &&
    playback &&
    playback.songPath === doc.songPath
  );
}

// 按需驱动刷新：暂停/无时轴歌词时完全停机（0 rAF、0 定时唤醒）；
// 逐字歌词在普通模式下使用 rAF 平滑推进；性能模式或普通按行歌词按下一词/下一行边界单次定时唤醒（0 rAF）。
function scheduleNextUpdate(display: TaskbarDisplaySnapshot): void {
  if (!hasActiveTimedLyrics()) {
    stopScheduler();
    return;
  }

  if (currentWords && currentWordSpans.length > 0 && !performanceMode) {
    if (lineTimerId !== null) {
      clearTimeout(lineTimerId);
      lineTimerId = null;
    }
    if (!rafId) rafId = requestAnimationFrame(frame);
    return;
  }

  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  if (lineTimerId !== null) {
    clearTimeout(lineTimerId);
    lineTimerId = null;
  }

  const nowMs = currentTimeMs();
  let nextEventMs: number | null = null;

  if (currentWords && currentWordSpans.length > 0) {
    nextEventMs = getNextWordTransitionMs(currentWords, nowMs);
  }

  const nextIdx = display.lineIndex + 1;
  if (doc && nextIdx >= 0 && nextIdx < doc.lines.length) {
    const lineBoundaryMs = doc.lines[nextIdx].time + 4;
    nextEventMs = nextEventMs === null ? lineBoundaryMs : Math.min(nextEventMs, lineBoundaryMs);
  }

  if (nextEventMs !== null) {
    const remainingMs = (nextEventMs - nowMs) / clock.rate;
    const delay = Math.max(16, Math.min(60000, Math.ceil(remainingMs)));
    lineTimerId = setTimeout(() => {
      lineTimerId = null;
      syncNow();
    }, delay);
  }
}

function syncNow({ immediateFollow = false }: { immediateFollow?: boolean } = {}): void {
  const display = resolveNow();
  const changed = updateDisplay(display);
  if (currentWords && currentWordSpans.length > 0) {
    const smooth = !performanceMode;
    const res = updateWordSpansProgress(currentWordSpans, currentWords, currentTimeMs(), {
      smooth,
    });
    if (wordFollow.isFollowing()) {
      wordFollow.update(res.activeIndex, res.activeProgress, {
        immediate: changed || immediateFollow,
        smooth,
      });
    }
  }
  scheduleNextUpdate(display);
}

function frame(): void {
  rafId = 0;
  syncNow();
}

window.taskbarApi.onConfig(applyConfig);
window.taskbarApi.onDocument((next) => {
  doc = next || null;
  syncNow();
});
window.taskbarApi.onPlayback((next) => {
  applyPlayback(next);
  syncNow();
});
window.taskbarApi.onCover(applyCover);

window.addEventListener('resize', () => {
  applyMarquee();
  reportWidth();
  syncNow({ immediateFollow: true });
});

if (document.fonts && document.fonts.ready) {
  document.fonts.ready
    .then(() => {
      applyMarquee();
      reportWidth();
      syncNow({ immediateFollow: true });
    })
    .catch(() => {});
}

syncNow();
window.taskbarApi.ready();
