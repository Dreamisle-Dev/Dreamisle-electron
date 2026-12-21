// 逐字高亮的共享 DOM 渲染、帧更新、离散调度与长行跟随（供主窗口、F6 舞台、桌面歌词、任务栏歌词共用）。
import { computeWordProgress } from './lyric-words.js';
import type { LyricWordItem } from './types.js';

const DEFAULT_LAST_WORD_MIN_MS = 400;
const DEFAULT_LAST_WORD_CHAR_MS = 240;
const DEFAULT_LAST_WORD_MAX_MS = 2200;

export interface UpdateWordSpansOptions {
  smooth?: boolean;
  /** 是否启用连续逐帧音节波浪微浮（写入 `--wl`，供主界面 / F6 舞台 / 桌面歌词消费）。 */
  lift?: boolean;
  /** 立即落位（切行、拖动进度条、暂停快照时跳过阻尼追赶）。 */
  immediate?: boolean;
  /** 可选单调时钟毫秒数（默认 performance.now()，便于单元测试注入）。 */
  nowPerf?: number;
}

interface WordLiftLineState {
  lastPerf: number;
  lifts: number[];
}

const wordLiftStates = new WeakMap<HTMLElement, WordLiftLineState>();
const LIFT_RISE_TAU_SEC = 0.2; // 上浮柔和惯性：快歌如波浪滑过，不再像打字机逐字生硬弹跳
const LIFT_FALL_TAU_SEC = 0.28; // 回落更舒缓（如长音尾声自然落回基线）
const LIFT_GAP_COUPLE_MAX_MS = 180; // 连续乐句才做相邻字微预抬，休止符不误连

function smoothstep(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

function setWordLiftVar(el: HTMLElement, value: number): void {
  if (value <= 0.001) {
    if (el.style.getPropertyValue('--wl')) {
      el.style.removeProperty('--wl');
    }
    return;
  }
  const formatted = value.toFixed(3);
  if (el.style.getPropertyValue('--wl') !== formatted) {
    el.style.setProperty('--wl', formatted);
  }
}

export interface WordProgressResult {
  /** 当前正在扫过（或最近完成）的词下标；尚未唱到任何词时为 -1。 */
  activeIndex: number;
  /** 对应 activeIndex 的词内进度 [0, 1]。 */
  activeProgress: number;
  /** 是否整行所有词均已完成高亮。 */
  allDone: boolean;
}

export interface WordFollowUpdateOptions {
  immediate?: boolean;
  smooth?: boolean;
}

interface WordSpanMetric {
  left: number;
  width: number;
}

/**
 * 校验并补齐插件直出歌词行的逐字时间轴，防止缺失 endTime 或非有限数值导致 NaN 渐变。
 */
export function normalizeLyricWords(
  rawWords: unknown,
  lineTimeMs: number,
  nextLineTimeMs?: number
): LyricWordItem[] | undefined {
  if (!Array.isArray(rawWords) || rawWords.length === 0) return undefined;

  const baseTime = Number.isFinite(lineTimeMs) && lineTimeMs >= 0 ? lineTimeMs : 0;
  const cleaned: Array<{ time: number; endTime: number | null; text: string }> = [];

  for (const item of rawWords) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.text !== 'string' || rec.text.length === 0) continue;
    const rawTime = Number(rec.time);
    const time = Number.isFinite(rawTime) ? Math.max(0, rawTime) : baseTime;
    const rawEnd = rec.endTime === null || rec.endTime === undefined ? NaN : Number(rec.endTime);
    const endTime = Number.isFinite(rawEnd) && rawEnd >= time ? rawEnd : null;
    cleaned.push({ time, endTime, text: rec.text });
  }

  if (cleaned.length === 0) return undefined;

  for (let i = 0; i < cleaned.length - 1; i++) {
    const cur = cleaned[i];
    const next = cleaned[i + 1];
    if (next.time < cur.time) next.time = cur.time;
    if (cur.endTime === null) {
      cur.endTime = Math.max(cur.time, next.time);
    }
  }

  const last = cleaned[cleaned.length - 1];
  if (last.endTime === null) {
    const estimated = Math.min(
      DEFAULT_LAST_WORD_MAX_MS,
      Math.max(DEFAULT_LAST_WORD_MIN_MS, last.text.trim().length * DEFAULT_LAST_WORD_CHAR_MS)
    );
    if (
      typeof nextLineTimeMs === 'number' &&
      Number.isFinite(nextLineTimeMs) &&
      nextLineTimeMs > last.time
    ) {
      last.endTime = Math.min(nextLineTimeMs, last.time + estimated);
    } else {
      last.endTime = last.time + estimated;
    }
  }

  return cleaned.map((w) => {
    const time = Math.max(0, Math.round(w.time));
    const endTime = Math.max(time, Math.round(w.endTime ?? time));
    return { time, endTime, text: w.text };
  });
}

/**
 * 将字/词片段写入容器（全部使用 textContent / TextNode，避免 HTML 注入）。
 * 将词首尾空白拆分为普通文本节点放在 span 外侧：
 * 1. 渐变扫过只作用于可见字形，不会把最后 15%–25% 的时长浪费在不可见尾随空格上；
 * 2. 配合 inline-block 微浮与换行排版时，英文词间空格仍按原生行内规则自然折行。
 *
 * @returns 生成的 .lyric-word 元素列表（与 words 长度严格一一对应）
 */
export function renderWordSpans(
  container: HTMLElement,
  words: readonly LyricWordItem[] | null | undefined,
  fallbackText = ''
): HTMLSpanElement[] {
  container.textContent = '';
  if (!Array.isArray(words) || words.length === 0) {
    container.textContent = fallbackText;
    return [];
  }

  const doc = container.ownerDocument;
  const frag = doc.createDocumentFragment();
  const spans: HTMLSpanElement[] = [];

  for (const word of words) {
    const text = typeof word.text === 'string' ? word.text : '';
    const match = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
    const leading = match ? match[1] : '';
    const core = match ? match[2] : text;
    const trailing = match ? match[3] : '';

    if (core.length > 0) {
      if (leading) frag.appendChild(doc.createTextNode(leading));
      const span = doc.createElement('span');
      span.className = 'lyric-word todo';
      span.textContent = core;
      frag.appendChild(span);
      spans.push(span);
      if (trailing) frag.appendChild(doc.createTextNode(trailing));
    } else {
      const span = doc.createElement('span');
      span.className = 'lyric-word todo is-space';
      span.textContent = text;
      frag.appendChild(span);
      spans.push(span);
    }
  }

  container.appendChild(frag);
  return spans;
}

/**
 * 按当前播放时间更新每个词的高亮状态（.done / .sweeping / .todo）与单变量进度 `--wp`（0..1）。
 * 当 `lift: true` 且 `smooth: true` 时，同步按连续波浪曲线与帧率无关指数阻尼驱动 `--wl`，
 * 消除离散类切换带来的机械弹跳感。
 * 同时返回当前活跃词索引与词内进度，供长行跟随滚动直接复用。
 */
export function updateWordSpansProgress(
  spans: readonly HTMLElement[] | null | undefined,
  words: readonly Pick<LyricWordItem, 'time' | 'endTime'>[] | null | undefined,
  timeMs: number,
  { smooth = true, lift = false, immediate = false, nowPerf }: UpdateWordSpansOptions = {}
): WordProgressResult {
  if (!Array.isArray(spans) || !Array.isArray(words) || spans.length !== words.length) {
    return { activeIndex: -1, activeProgress: 0, allDone: false };
  }

  const count = words.length;
  let sweepingIndex = -1;
  let sweepingProgress = 0;
  let lastDoneIndex = -1;
  let allDone = count > 0;
  const useLift = lift && smooth && count > 0;
  const progresses = useLift ? new Float64Array(count) : null;

  for (let i = 0; i < count; i++) {
    const el = spans[i];
    const rawProgress = computeWordProgress(words[i], timeMs);
    const progress = Number.isFinite(rawProgress) ? rawProgress : 0;
    if (progresses) progresses[i] = progress;

    if (progress <= 0) {
      allDone = false;
      if (!el.classList.contains('todo')) {
        const wasSweeping = el.classList.contains('sweeping');
        el.classList.remove('done', 'sweeping');
        el.classList.add('todo');
        if (wasSweeping) el.style.removeProperty('--wp');
      }
      if (!useLift) setWordLiftVar(el, 0);
      continue;
    }

    if (progress >= 1 || !smooth) {
      lastDoneIndex = i;
      if (!el.classList.contains('done')) {
        const wasSweeping = el.classList.contains('sweeping');
        el.classList.remove('todo', 'sweeping');
        el.classList.add('done');
        if (wasSweeping) el.style.removeProperty('--wp');
      }
      if (!useLift) setWordLiftVar(el, 0);
      continue;
    }

    allDone = false;
    sweepingIndex = i;
    sweepingProgress = progress;

    if (!el.classList.contains('sweeping')) {
      el.classList.remove('todo', 'done');
      el.classList.add('sweeping');
    }
    const wp = progress.toFixed(4);
    if (el.style.getPropertyValue('--wp') !== wp) {
      el.style.setProperty('--wp', wp);
    }
  }

  if (useLift && progresses) {
    const keyEl = spans[0];
    const perfNow =
      typeof nowPerf === 'number' && Number.isFinite(nowPerf) ? nowPerf : performance.now();
    let lineState = wordLiftStates.get(keyEl);
    const isFresh = !lineState || lineState.lifts.length !== count;
    if (isFresh) {
      lineState = { lastPerf: perfNow, lifts: new Array<number>(count).fill(0) };
      wordLiftStates.set(keyEl, lineState);
    }
    const state = lineState!;
    const dtSec = Math.min(0.05, Math.max(0.001, (perfNow - state.lastPerf) / 1000));
    state.lastPerf = perfNow;

    const snap = immediate || isFresh;
    const riseAlpha = 1 - Math.exp(-dtSec / LIFT_RISE_TAU_SEC);
    const fallAlpha = 1 - Math.exp(-dtSec / LIFT_FALL_TAU_SEC);

    for (let i = 0; i < count; i++) {
      const p = progresses[i];
      let target = 0;

      if (p > 0) {
        const duration = Math.max(0, words[i].endTime - words[i].time);
        const base = smoothstep(p);
        // 长音呼吸感：持续 >= 500ms 的拖音在唱段中后段轻柔多浮起约 30%–35%（对齐 Apple Music 长音漂浮），尾声自然落回基线
        const longFactor = Math.min(1, Math.max(0, (duration - 500) / 900));
        const swell = p < 1 && longFactor > 0 ? Math.sin(Math.PI * p) * p * 1.15 * longFactor : 0;
        target = base + swell;
      } else if (i > 0) {
        // 连续乐句中的微预抬：前字唱到后半段时下一字轻柔起势，形成流动波浪而非阶梯断层
        const prevP = progresses[i - 1];
        const gapMs = words[i].time - words[i - 1].endTime;
        if (prevP > 0.55 && gapMs <= LIFT_GAP_COUPLE_MAX_MS) {
          target = smoothstep((prevP - 0.55) / 0.45) * 0.14;
        }
      }

      let nextLift: number;
      if (snap) {
        nextLift = target;
      } else {
        const cur = state.lifts[i];
        const diff = target - cur;
        if (Math.abs(diff) < 0.002) {
          nextLift = target;
        } else {
          const alpha = diff > 0 ? riseAlpha : fallAlpha;
          nextLift = cur + diff * alpha;
        }
      }

      state.lifts[i] = nextLift;
      setWordLiftVar(spans[i], nextLift);
    }
  }

  if (sweepingIndex >= 0) {
    return { activeIndex: sweepingIndex, activeProgress: sweepingProgress, allDone: false };
  }
  if (lastDoneIndex >= 0) {
    return { activeIndex: lastDoneIndex, activeProgress: 1, allDone };
  }
  return { activeIndex: -1, activeProgress: 0, allDone: false };
}

/**
 * 性能模式（关闭平滑渐变）下计算下一个会触发词状态翻转为 .done 的时间点（毫秒）。
 * 返回 null 表示整行所有词已全部点亮，无需再为词内更新唤醒定时器。
 */
export function getNextWordTransitionMs(
  words: readonly Pick<LyricWordItem, 'time'>[] | null | undefined,
  timeMs: number
): number | null {
  if (!Array.isArray(words) || words.length === 0 || !Number.isFinite(timeMs)) return null;
  for (let i = 0; i < words.length; i++) {
    const wordTime = Number(words[i].time);
    if (Number.isFinite(wordTime) && wordTime >= timeMs) {
      // computeWordProgress 在 timeMs <= word.time 时返回 0，因此唤醒时刻偏置 +2ms 确保跨过边界
      return wordTime + 2;
    }
  }
  return null;
}

/**
 * 超宽逐字歌词行的水平跟随滚动器。
 * 仅在换行或窗口缩放时测量一次各词偏移，每帧更新零 DOM 布局读取，
 * 让正在唱的词平稳保持在可视区偏中位置（默认 40% 处，留出更多即将到来的预览空间）。
 */
export class WordFollowScroller {
  private trackEl: HTMLElement | null = null;
  private viewportEl: HTMLElement | null = null;
  private metrics: WordSpanMetric[] = [];
  private viewportWidth = 0;
  private overflow = 0;
  private anchorRatio = 0.4;
  private currentShift = 0;
  private appliedShift = NaN;
  private fadeLeft = false;
  private fadeRight = false;

  isFollowing(): boolean {
    return this.trackEl !== null && this.overflow > 2;
  }

  attach(
    trackEl: HTMLElement,
    viewportEl: HTMLElement,
    spans: readonly HTMLElement[],
    anchorRatio = 0.4
  ): boolean {
    this.detach();
    if (!trackEl || !viewportEl || spans.length === 0) return false;

    trackEl.classList.add('word-follow');
    trackEl.style.setProperty('--karaoke-shift', '0px');

    const viewportWidth = viewportEl.clientWidth;
    const trackWidth = trackEl.scrollWidth;
    const overflow = Math.ceil(trackWidth - viewportWidth);

    if (!Number.isFinite(viewportWidth) || viewportWidth <= 0 || overflow <= 2) {
      trackEl.classList.remove('word-follow');
      trackEl.style.removeProperty('--karaoke-shift');
      return false;
    }

    const trackRect = trackEl.getBoundingClientRect();
    const metrics: WordSpanMetric[] = new Array(spans.length);
    for (let i = 0; i < spans.length; i++) {
      const rect = spans[i].getBoundingClientRect();
      metrics[i] = {
        left: rect.left - trackRect.left,
        width: rect.width,
      };
    }

    this.trackEl = trackEl;
    this.viewportEl = viewportEl;
    this.metrics = metrics;
    this.viewportWidth = viewportWidth;
    this.overflow = overflow;
    this.anchorRatio = anchorRatio;
    this.currentShift = 0;
    this.appliedShift = 0;
    this.fadeLeft = false;
    this.fadeRight = true;

    viewportEl.classList.add('word-follow-viewport', 'follow-fade-right');
    viewportEl.classList.remove('follow-fade-left');
    return true;
  }

  update(
    activeIndex: number,
    activeProgress: number,
    { immediate = false, smooth = true }: WordFollowUpdateOptions = {}
  ): void {
    if (!this.trackEl || this.overflow <= 2) return;

    let target = 0;
    if (activeIndex >= 0 && activeIndex < this.metrics.length) {
      const m = this.metrics[activeIndex];
      const clampedProgress = Math.min(1, Math.max(0, activeProgress));
      const focusX = m.left + m.width * clampedProgress;
      target = Math.max(0, Math.min(this.overflow, focusX - this.viewportWidth * this.anchorRatio));
    }

    if (immediate || !smooth) {
      this.currentShift = target;
    } else {
      const diff = target - this.currentShift;
      if (Math.abs(diff) < 0.35) {
        this.currentShift = target;
      } else {
        this.currentShift += diff * 0.14;
      }
    }

    if (immediate || Math.abs(this.currentShift - this.appliedShift) >= 0.25) {
      this.appliedShift = this.currentShift;
      this.trackEl.style.setProperty('--karaoke-shift', `${(-this.currentShift).toFixed(2)}px`);

      if (this.viewportEl) {
        const nextFadeLeft = this.currentShift > 2;
        const nextFadeRight = this.currentShift < this.overflow - 2;
        if (nextFadeLeft !== this.fadeLeft) {
          this.fadeLeft = nextFadeLeft;
          this.viewportEl.classList.toggle('follow-fade-left', nextFadeLeft);
        }
        if (nextFadeRight !== this.fadeRight) {
          this.fadeRight = nextFadeRight;
          this.viewportEl.classList.toggle('follow-fade-right', nextFadeRight);
        }
      }
    }
  }

  detach(): void {
    if (this.trackEl) {
      this.trackEl.classList.remove('word-follow');
      this.trackEl.style.removeProperty('--karaoke-shift');
    }
    if (this.viewportEl) {
      this.viewportEl.classList.remove(
        'word-follow-viewport',
        'follow-fade-left',
        'follow-fade-right'
      );
    }
    this.trackEl = null;
    this.viewportEl = null;
    this.metrics = [];
    this.viewportWidth = 0;
    this.overflow = 0;
    this.currentShift = 0;
    this.appliedShift = NaN;
    this.fadeLeft = false;
    this.fadeRight = false;
  }
}
