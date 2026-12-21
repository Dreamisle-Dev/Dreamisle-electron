import { setLang, applyLang } from '../shared/i18n.js';
import { normalizeLyricsStyle } from '../shared/lyrics-style.js';
import {
  WordFollowScroller,
  getNextWordTransitionMs,
  renderWordSpans,
  updateWordSpansProgress,
} from '../shared/lyric-word-dom.js';
import { RemotePlaybackClock } from '../shared/lyric-clock.js';
import type { DesktopLyricsLines, LyricsStyle, LyricWordItem } from '../shared/types.js';

type IncomingLyricsTextPayload =
  | string
  | {
      text?: string;
      secondText?: string;
      words?: LyricWordItem[] | null;
      songPath?: string | null;
    }
  | null
  | undefined;

type IncomingLyricsStyle = Partial<LyricsStyle> & {
  lines?: DesktopLyricsLines;
  performance?: boolean;
  performanceMode?: boolean;
};

const capsule = document.getElementById('capsule') as HTMLDivElement;
const capsuleViewport = document.getElementById('capsuleViewport') as HTMLSpanElement;
const capsuleText = document.getElementById('capsuleText') as HTMLSpanElement;
const capsuleSecond = document.getElementById('capsuleSecond') as HTMLSpanElement;

let currentText = '';
let lastDisplayedText = '';
let secondText = '';
let currentWords: LyricWordItem[] | null = null;
let currentWordSpans: HTMLSpanElement[] = [];
let lineSongPath: string | null = null;
let lastWordRenderKey = '';
let lines: DesktopLyricsLines = 1; // 1 = 单行，2 = 双行
let performanceMode = false;
let rafId = 0;
let wordTimerId: ReturnType<typeof setTimeout> | null = null;

const clock = new RemotePlaybackClock();
const wordFollow = new WordFollowScroller();

function clockMatchesLine(): boolean {
  return !lineSongPath || !clock.songPath || clock.songPath === lineSongPath;
}

function measureWordFollow(): void {
  if (currentWords && currentWordSpans.length > 0 && capsuleViewport) {
    wordFollow.attach(capsuleText, capsuleViewport, currentWordSpans, 0.42);
  } else {
    wordFollow.detach();
  }
}

function syncWords({ immediateFollow = false }: { immediateFollow?: boolean } = {}): void {
  if (!currentWords || currentWordSpans.length === 0 || !clockMatchesLine()) return;
  const smooth = !performanceMode;
  const res = updateWordSpansProgress(currentWordSpans, currentWords, clock.getTimeMs(), {
    smooth,
    lift: true,
    immediate: immediateFollow,
  });
  if (wordFollow.isFollowing()) {
    wordFollow.update(res.activeIndex, res.activeProgress, {
      immediate: immediateFollow,
      smooth,
    });
  }
}

function stopLoop(): void {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  if (wordTimerId !== null) {
    clearTimeout(wordTimerId);
    wordTimerId = null;
  }
}

function schedulePerfWordTick(): void {
  if (wordTimerId !== null) {
    clearTimeout(wordTimerId);
    wordTimerId = null;
  }
  if (!clock.playing || !currentWords || currentWordSpans.length === 0 || !clockMatchesLine()) {
    return;
  }
  const nowMs = clock.getTimeMs();
  const nextMs = getNextWordTransitionMs(currentWords, nowMs);
  if (nextMs === null) return;

  const delay = Math.max(16, Math.min(60000, Math.ceil((nextMs - nowMs) / clock.rate)));
  wordTimerId = setTimeout(() => {
    wordTimerId = null;
    if (!clock.playing || !currentWords || currentWordSpans.length === 0 || !clockMatchesLine()) {
      return;
    }
    syncWords({ immediateFollow: true });
    if (performanceMode) schedulePerfWordTick();
    else startLoop();
  }, delay);
}

function startLoop(): void {
  if (!clock.playing || !currentWords || currentWordSpans.length === 0 || !clockMatchesLine()) {
    stopLoop();
    return;
  }

  // 性能模式不跑 60fps rAF，只在下一词边界按单次定时器唤醒
  if (performanceMode) {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    schedulePerfWordTick();
    return;
  }

  if (wordTimerId !== null) {
    clearTimeout(wordTimerId);
    wordTimerId = null;
  }
  if (rafId) return;

  const tick = (): void => {
    rafId = 0;
    if (!clock.playing || !currentWords || currentWordSpans.length === 0 || !clockMatchesLine()) {
      return;
    }
    if (performanceMode) {
      schedulePerfWordTick();
      return;
    }
    syncWords();
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}

function replayLineTransition(): void {
  if (performanceMode || !capsuleViewport) return;
  capsuleViewport.classList.add('line-change');
  void capsuleViewport.offsetWidth;
  capsuleViewport.classList.remove('line-change');
}

function render({ remeasure = false }: { remeasure?: boolean } = {}): void {
  const hasText = Boolean(currentText && currentText.trim() !== '');
  const hasWords = hasText && Array.isArray(currentWords) && currentWords.length > 0;
  const wordsKey =
    hasWords && currentWords
      ? `${lineSongPath || ''}\u0000${currentText}\u0000${currentWords[0].time}:${currentWords[currentWords.length - 1].endTime}:${currentWords.length}`
      : hasText
        ? `plain\u0000${currentText}`
        : '';

  if (!hasText) {
    stopLoop();
    wordFollow.detach();
    currentWordSpans = [];
    lastWordRenderKey = '';
    lastDisplayedText = '';
    capsuleText.textContent = '';
  } else if (hasWords && currentWords) {
    const lineChanged = lastWordRenderKey !== wordsKey;
    if (lineChanged) {
      const textChanged = lastDisplayedText !== currentText;
      lastWordRenderKey = wordsKey;
      lastDisplayedText = currentText;
      wordFollow.detach();
      currentWordSpans = renderWordSpans(capsuleText, currentWords, currentText);
      if (textChanged) replayLineTransition();
    }
    if (lineChanged || remeasure) {
      measureWordFollow();
    }
    syncWords({ immediateFollow: lineChanged || remeasure });
    if (clock.playing && clockMatchesLine()) startLoop();
    else stopLoop();
  } else {
    stopLoop();
    wordFollow.detach();
    currentWordSpans = [];
    if (lastWordRenderKey !== wordsKey) {
      const textChanged = lastDisplayedText !== currentText;
      lastWordRenderKey = wordsKey;
      lastDisplayedText = currentText;
      capsuleText.textContent = currentText;
      if (textChanged) replayLineTransition();
    }
  }

  capsule.classList.toggle('placeholder', !hasText);

  const showSecond = Boolean(hasText && lines === 2 && secondText && secondText.trim() !== '');
  capsuleSecond.textContent = showSecond ? secondText : '';
  capsuleSecond.hidden = !showSecond;

  if (!hasText) applyLang(); // 重新套用"暂无歌词"占位文案
}

// 用 textContent 渲染，防止 LRC 文本注入 HTML；payload = { text, secondText, words, songPath }
window.lyricsApi.onText((payload) => {
  const incoming: IncomingLyricsTextPayload = payload;
  if (typeof incoming === 'string') {
    currentText = incoming;
    secondText = '';
    currentWords = null;
    lineSongPath = null;
  } else {
    currentText = incoming?.text || '';
    secondText = incoming?.secondText || '';
    currentWords =
      Array.isArray(incoming?.words) && incoming.words.length > 0 ? incoming.words : null;
    lineSongPath = typeof incoming?.songPath === 'string' ? incoming.songPath : null;
  }
  render();
});

window.lyricsApi.onPlayback((playback) => {
  clock.update(playback);
  syncWords();
  if (clock.playing && currentWords && currentWordSpans.length > 0 && clockMatchesLine()) {
    startLoop();
  } else {
    stopLoop();
  }
});

// 语言切换：重刷占位文案（仅在占位状态下刷新，避免覆盖正在显示的歌词）
window.lyricsApi.onLang((lang) => {
  setLang(lang);
  if (capsule.classList.contains('placeholder')) applyLang();
});

// 样式设置：先归一化校验再映射到 CSS 变量；lines 控制单/双行
window.lyricsApi.onStyle((style) => {
  const raw: IncomingLyricsStyle = style || {};
  const s = normalizeLyricsStyle(raw);
  lines = raw.lines === 2 ? 2 : 1;
  performanceMode = raw.performance === true || raw.performanceMode === true;
  document.body.classList.toggle('performance-mode', performanceMode);
  document.documentElement.style.setProperty('--capsule-bg', `rgba(0, 0, 0, ${s.bgOpacity / 100})`);
  document.documentElement.style.setProperty('--capsule-opacity', String(s.textOpacity / 100));
  document.documentElement.style.setProperty('--capsule-color', s.textColor);
  // 自定义字体：为空时移除变量，回退到 .capsule 的默认字体栈
  if (s.fontFamily) {
    document.documentElement.style.setProperty('--capsule-font-family', `"${s.fontFamily}"`);
  } else {
    document.documentElement.style.removeProperty('--capsule-font-family');
  }
  render({ remeasure: true });
});

window.addEventListener('resize', () => {
  measureWordFollow();
  syncWords({ immediateFollow: true });
});

if (document.fonts && document.fonts.ready) {
  document.fonts.ready
    .then(() => {
      measureWordFollow();
      syncWords({ immediateFollow: true });
    })
    .catch(() => {});
}
