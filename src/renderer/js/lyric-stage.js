// F6 云阶歌词舞台（与 Dreamisle 主界面共享环境光场、底部传输条与原生翻译开关）
// 通过 lazy-overlays.js 按需懒加载，冷启动零开销；关闭后立即停帧并释放节点。

import { t } from '../../shared/i18n.js';
import { state } from './state.js';
import {
  audio,
  playlistDrawer,
  playlistsDrawer,
  helpOverlayEl,
} from './dom.js';
import { toggleLyricsTranslation } from './lyrics.js';
import { updatePlayButton } from './playback.js';
import {
  closeAlbums,
  closeOnlineExplore,
  closeSettings,
  closeStats,
} from './lazy-overlays.js';
import universalLyricParser from '../../shared/universal-lyric-parser.js';
import { renderWordSpans, updateWordSpansProgress } from '../../shared/lyric-word-dom.js';

const WINDOW_RADIUS = 3;
const UPCOMING_OFFSET_START = 3;
const UPCOMING_COUNT = 6;
const BROWSE_RESET_MS = 3500;
const LINE_GAP_ACTIVE = 34;
const LINE_GAP_NORMAL = 22;

function computeScale(offset) {
  if (offset === 0) return 1.03;
  return Math.max(0.62, 1 - Math.abs(offset) * 0.13);
}

// 估算字符视觉宽度（中文按 2、拉丁按 1），超长句自动降一档字号避免折成三四行
function isLongLineText(text) {
  if (!text) return false;
  let units = 0;
  for (const ch of text) {
    units += ch.charCodeAt(0) > 0x2e80 ? 2 : 1;
  }
  return units >= 34;
}

let overlayEl = null;
let watermarkEl = null;
let canvasEl = null;
let upcomingEl = null;
let upcomingRangeEl = null;
let upcomingListEl = null;
let introEl = null;
let introUpcomingEl = null;
let emptyTitleEl = null;
let emptyArtistEl = null;
let emptyNoteEl = null;
let staticWrapEl = null;
let browsePillEl = null;

let eventsBound = false;
let rafId = 0;
let closeCleanupTimer = null;
let browseResetTimer = null;
let browseTargetIndex = null;
let lastWheelAt = 0;

let lastRenderedLyricsRef = null;
let lastRenderedTransState = null;
let lastWindowCenter = -9999;
let lastLiveIndex = -9999;
let lastUpcomingStart = -9999;

/** @type {Map<number, { el: HTMLElement, textEl: HTMLElement, transEl: HTMLElement | null, metaEl: HTMLElement, wordSpans: HTMLElement[], words: any[] | null }>} */
const lineNodes = new Map();
/** @type {Map<number, HTMLElement>} */
const upcomingNodes = new Map();

function isPerformanceMode() {
  return document.body.classList.contains('performance-mode');
}

function formatLineTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const total = Math.floor(ms / 1000);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function cacheElements() {
  if (overlayEl) return true;
  overlayEl = document.getElementById('lyricStageOverlay');
  if (!overlayEl) return false;

  watermarkEl = document.getElementById('lsWatermark');
  canvasEl = document.getElementById('lsCanvas');
  upcomingEl = document.getElementById('lsUpcoming');
  upcomingRangeEl = document.getElementById('lsUpcomingRange');
  upcomingListEl = document.getElementById('lsUpcomingList');
  introEl = document.getElementById('lsIntro');
  introUpcomingEl = document.getElementById('lsIntroUpcoming');
  emptyTitleEl = document.getElementById('lsEmptyTitle');
  emptyArtistEl = document.getElementById('lsEmptyArtist');
  emptyNoteEl = document.getElementById('lsEmptyNote');
  staticWrapEl = document.getElementById('lsStaticWrap');
  browsePillEl = document.getElementById('lsBrowsePill');

  return true;
}

export function isLyricStageOpen() {
  return Boolean(overlayEl && overlayEl.classList.contains('open'));
}

function clearLinePool() {
  lineNodes.clear();
  upcomingNodes.clear();
  if (canvasEl) canvasEl.replaceChildren();
  if (upcomingListEl) upcomingListEl.replaceChildren();
  if (upcomingEl) upcomingEl.classList.remove('visible');
  lastWindowCenter = -9999;
  lastLiveIndex = -9999;
  lastUpcomingStart = -9999;
}

function syncSongMeta() {
  const song = state.currentIndex >= 0 ? state.songs[state.currentIndex] : null;
  const title = song?.title || 'Dreamisle';
  const artist = song?.artist || t('app.waitingForMusic');

  if (emptyTitleEl) emptyTitleEl.textContent = title;
  if (emptyArtistEl) emptyArtistEl.textContent = artist;
}

function updateWatermark(lineIndex) {
  if (!watermarkEl) return;
  const lines = state.currentLyrics || [];
  const hasLine =
    lines.length > 0 && !lines[0]?.isStatic && lineIndex >= 0 && lineIndex < lines.length;

  watermarkEl.classList.toggle('visible', hasLine);
  if (hasLine) {
    watermarkEl.textContent = String(lineIndex + 1).padStart(2, '0');
  }
}

function clearBrowseMode() {
  browseTargetIndex = null;
  clearTimeout(browseResetTimer);
  browseResetTimer = null;
  if (browsePillEl) browsePillEl.classList.remove('visible');
}

function buildStaticLyrics(lines) {
  if (!staticWrapEl) return;
  const frag = document.createDocumentFragment();
  for (const line of lines) {
    const text = (line?.text || line?.translation || '').trim();
    if (!text) continue;
    const p = document.createElement('p');
    p.className = 'ls-static-line';
    p.textContent = text;
    frag.appendChild(p);
  }
  staticWrapEl.replaceChildren(frag);
  staticWrapEl.scrollTop = 0;
}

function syncLyricsSource() {
  if (!overlayEl) return;
  const lines = Array.isArray(state.currentLyrics) ? state.currentLyrics : [];
  lastRenderedLyricsRef = lines;
  lastRenderedTransState = state.showLyricsTranslation;

  clearBrowseMode();
  clearLinePool();

  if (lines.length === 0) {
    overlayEl.classList.add('is-empty');
    overlayEl.classList.remove('is-static');
    if (introEl) introEl.classList.remove('visible');
    if (emptyNoteEl) {
      const loadingText = t('lyrics.loading');
      const mainPlaceholder = document.querySelector('#lyricsScroll .lyric-line.placeholder');
      const isLoading =
        state.currentIndex !== -1 &&
        mainPlaceholder &&
        mainPlaceholder.textContent.trim() === loadingText;
      emptyNoteEl.textContent =
        state.currentIndex === -1
          ? t('app.waitingForMusic')
          : isLoading
            ? loadingText
            : t('lyrics.noLyrics');
    }
    updateWatermark(-1);
    return;
  }

  if (lines[0]?.isStatic) {
    overlayEl.classList.remove('is-empty');
    overlayEl.classList.add('is-static');
    if (introEl) introEl.classList.remove('visible');
    buildStaticLyrics(lines);
    updateWatermark(-1);
    return;
  }

  overlayEl.classList.remove('is-empty', 'is-static');
  if (staticWrapEl) staticWrapEl.replaceChildren();
  updateStageWindow((Number(audio.currentTime) || 0) * 1000, { immediate: true });
}

function createLineNode(index, line, initialOffset) {
  const el = document.createElement('div');
  el.className = 'ls-line entering';
  el.dataset.index = String(index);

  const mainText = line.text || line.translation || '';
  if (isLongLineText(mainText)) {
    el.classList.add('is-long');
  }

  const metaEl = document.createElement('span');
  metaEl.className = 'ls-line-meta';
  const timeLabel = formatLineTime(line.time);
  metaEl.textContent = `${String(index + 1).padStart(2, '0')}${timeLabel ? ` · ${timeLabel}` : ''}`;
  el.appendChild(metaEl);

  const textEl = document.createElement('span');
  textEl.className = 'ls-line-text';
  let wordSpans = [];
  let words = null;
  if (line.text && Array.isArray(line.words) && line.words.length > 0) {
    words = line.words;
    wordSpans = renderWordSpans(textEl, line.words, mainText);
  } else {
    textEl.textContent = mainText;
  }
  el.appendChild(textEl);

  let transEl = null;
  const footEl = document.createElement('div');
  footEl.className = 'ls-line-foot';

  const ruleEl = document.createElement('span');
  ruleEl.className = 'ls-line-rule';
  ruleEl.appendChild(document.createElement('i'));
  footEl.appendChild(ruleEl);

  if (state.showLyricsTranslation && line.text && line.translation) {
    transEl = document.createElement('span');
    transEl.className = 'ls-line-trans';
    transEl.textContent = line.translation;
    footEl.appendChild(transEl);
  }
  el.appendChild(footEl);

  el.addEventListener('click', (e) => {
    e.stopPropagation();
    clearBrowseMode();
    if (Number.isFinite(line.time)) {
      audio.currentTime = Math.max(0, line.time / 1000);
      if (audio.paused) {
        audio.play().catch(() => {});
        updatePlayButton(true);
      }
      updateStageWindow(audio.currentTime * 1000);
    }
  });

  el.style.setProperty('--offset', String(initialOffset));
  el.style.setProperty('--abs-offset', String(Math.abs(initialOffset)));
  el.style.setProperty('--scale', String(computeScale(initialOffset)));

  return { el, textEl, transEl, metaEl, wordSpans, words };
}

function applyNodeLayout(node, offset, yPx, isActive) {
  node.el.style.setProperty('--offset', String(offset));
  node.el.style.setProperty('--abs-offset', String(Math.abs(offset)));
  node.el.style.setProperty('--scale', String(computeScale(offset)));
  node.el.style.setProperty('--y', `${Math.round(yPx)}px`);
  node.el.classList.toggle('is-active', isActive);
  if (!isActive) {
    node.el.style.setProperty('--line-progress', '0');
  }
}

// 测量原文折行后最宽那一行的实际可见像素宽度（消除 text-wrap: balance 折行留白导致译文飘远的问题）
function syncNodeInkWidth(node) {
  const { el, textEl } = node;
  if (!textEl || textEl.offsetWidth <= 0) {
    el.style.removeProperty('--ink-w');
    return;
  }
  const elRect = textEl.getBoundingClientRect();
  if (elRect.width <= 0) {
    el.style.removeProperty('--ink-w');
    return;
  }
  const scaleX = elRect.width / textEl.offsetWidth;
  if (!Number.isFinite(scaleX) || scaleX <= 0.05) return;

  const range = document.createRange();
  range.selectNodeContents(textEl);
  let maxRight = elRect.left;
  for (const rect of range.getClientRects()) {
    if (rect.width > 0.5 && rect.right > maxRight) {
      maxRight = rect.right;
    }
  }
  const inkW = Math.ceil((maxRight - elRect.left) / scaleX);
  if (inkW > 0) {
    el.style.setProperty('--ink-w', `${inkW}px`);
  }
}

// 根据窗口内每行真实渲染高度与缩放系数动态累算纵坐标，彻底避免长句/双语行互相重叠
function computeDynamicYs(centerIndex, minIdx, maxIdx) {
  const heights = new Map();
  for (let idx = minIdx; idx <= maxIdx; idx++) {
    const node = lineNodes.get(idx);
    if (!node) continue;
    syncNodeInkWidth(node);
    const offset = idx - centerIndex;
    const rawH = node.el.offsetHeight || 72;
    heights.set(idx, rawH * computeScale(offset));
  }

  const ys = new Map();
  ys.set(centerIndex, 0);

  for (let idx = centerIndex + 1; idx <= maxIdx; idx++) {
    const prevY = ys.get(idx - 1) ?? 0;
    const prevH = heights.get(idx - 1) ?? 72;
    const curH = heights.get(idx) ?? 72;
    const gap = idx - 1 === centerIndex ? LINE_GAP_ACTIVE : LINE_GAP_NORMAL;
    ys.set(idx, prevY + prevH / 2 + curH / 2 + gap);
  }

  for (let idx = centerIndex - 1; idx >= minIdx; idx--) {
    const nextY = ys.get(idx + 1) ?? 0;
    const nextH = heights.get(idx + 1) ?? 72;
    const curH = heights.get(idx) ?? 72;
    const gap = idx + 1 === centerIndex ? LINE_GAP_ACTIVE : LINE_GAP_NORMAL;
    ys.set(idx, nextY - nextH / 2 - curH / 2 - gap);
  }

  return ys;
}

function relayoutVisibleLines() {
  const lines = state.currentLyrics || [];
  if (!isLyricStageOpen() || lastWindowCenter < 0 || lines.length === 0 || lines[0]?.isStatic) {
    return;
  }
  const minIdx = Math.max(0, lastWindowCenter - WINDOW_RADIUS);
  const maxIdx = Math.min(lines.length - 1, lastWindowCenter + WINDOW_RADIUS);
  const ys = computeDynamicYs(lastWindowCenter, minIdx, maxIdx);
  for (let idx = minIdx; idx <= maxIdx; idx++) {
    const node = lineNodes.get(idx);
    if (!node) continue;
    applyNodeLayout(node, idx - lastWindowCenter, ys.get(idx) ?? 0, idx === lastWindowCenter);
  }
}

function createUpcomingItem(index, line) {
  const item = document.createElement('div');
  item.className = 'ls-up-item entering';
  item.dataset.index = String(index);

  const meta = document.createElement('span');
  meta.className = 'ls-up-meta';
  const timeLabel = formatLineTime(line.time);
  meta.textContent = `${String(index + 1).padStart(2, '0')}${timeLabel ? ` · ${timeLabel}` : ''}`;
  item.appendChild(meta);

  const text = document.createElement('span');
  text.className = 'ls-up-text';
  text.textContent = line.text || line.translation || '';
  item.appendChild(text);

  if (state.showLyricsTranslation && line.text && line.translation) {
    const trans = document.createElement('span');
    trans.className = 'ls-up-trans';
    trans.textContent = line.translation;
    item.appendChild(trans);
  }

  item.addEventListener('click', (e) => {
    e.stopPropagation();
    clearBrowseMode();
    if (Number.isFinite(line.time)) {
      audio.currentTime = Math.max(0, line.time / 1000);
      if (audio.paused) {
        audio.play().catch(() => {});
        updatePlayButton(true);
      }
      updateStageWindow(audio.currentTime * 1000);
    }
  });

  return item;
}

// 宽屏右侧「将至」列：展示主云阶下游尚未唱到的数句歌词，支持点击直达
function updateUpcomingRail(centerIndex, { immediate = false } = {}) {
  if (!upcomingEl || !upcomingListEl) return;
  const lines = state.currentLyrics || [];
  if (lines.length === 0 || lines[0]?.isStatic) {
    upcomingEl.classList.remove('visible');
    return;
  }

  const startIdx = centerIndex < 0 ? 1 : centerIndex + UPCOMING_OFFSET_START;
  if (startIdx >= lines.length) {
    upcomingEl.classList.remove('visible');
    lastUpcomingStart = startIdx;
    return;
  }

  if (startIdx === lastUpcomingStart && upcomingNodes.size > 0) {
    upcomingEl.classList.add('visible');
    return;
  }

  const endIdx = Math.min(lines.length - 1, startIdx + UPCOMING_COUNT - 1);

  for (const [idx, item] of upcomingNodes.entries()) {
    if (idx < startIdx || idx > endIdx) {
      item.remove();
      upcomingNodes.delete(idx);
    }
  }

  const newlyAdded = [];
  let prevEl = null;
  for (let idx = startIdx; idx <= endIdx; idx++) {
    const rank = idx - startIdx;
    let item = upcomingNodes.get(idx);
    if (!item) {
      item = createUpcomingItem(idx, lines[idx]);
      if (immediate) item.classList.remove('entering');
      upcomingNodes.set(idx, item);
      newlyAdded.push(item);
    }
    item.dataset.rank = String(rank);
    item.style.setProperty('--rank', String(rank));

    const expectedNext = prevEl ? prevEl.nextSibling : upcomingListEl.firstChild;
    if (item !== expectedNext) {
      upcomingListEl.insertBefore(item, expectedNext);
    }
    prevEl = item;
  }

  if (newlyAdded.length > 0 && !immediate) {
    void upcomingListEl.offsetWidth;
    for (const item of newlyAdded) {
      item.classList.remove('entering');
    }
  }

  if (upcomingRangeEl) {
    upcomingRangeEl.textContent = `${String(startIdx + 1).padStart(2, '0')} — ${String(endIdx + 1).padStart(2, '0')}`;
  }
  upcomingEl.classList.add('visible');
  lastUpcomingStart = startIdx;
}

function updateStageWindow(timeMs, { immediate = false } = {}) {
  const lines = state.currentLyrics || [];
  if (lines.length === 0 || lines[0]?.isStatic || !canvasEl) return;

  const liveIndex = universalLyricParser.getCurrentIndex(lines, timeMs);
  const centerIndex = browseTargetIndex !== null ? browseTargetIndex : liveIndex;

  if (centerIndex < 0) {
    if (lastWindowCenter !== -1) {
      clearLinePool();
      lastWindowCenter = -1;
      lastLiveIndex = -1;
      updateWatermark(-1);
    }
    if (introEl) {
      introEl.classList.add('visible');
      if (introUpcomingEl) {
        introUpcomingEl.textContent = lines[0]?.text || lines[0]?.translation || '';
      }
    }
    updateUpcomingRail(-1, { immediate });
    return;
  }

  if (introEl) introEl.classList.remove('visible');

  const centerChanged = centerIndex !== lastWindowCenter || liveIndex !== lastLiveIndex;
  if (centerChanged) {
    const prevCenter = lastWindowCenter;
    const minIdx = Math.max(0, centerIndex - WINDOW_RADIUS);
    const maxIdx = Math.min(lines.length - 1, centerIndex + WINDOW_RADIUS);

    for (const [idx, node] of lineNodes.entries()) {
      if (idx < minIdx || idx > maxIdx) {
        node.el.remove();
        lineNodes.delete(idx);
      }
    }

    const newlyAdded = [];
    for (let idx = minIdx; idx <= maxIdx; idx++) {
      const targetOffset = idx - centerIndex;
      const isActive = idx === centerIndex;
      let node = lineNodes.get(idx);

      if (!node) {
        let spawnOffset = targetOffset;
        if (!immediate && prevCenter >= 0) {
          spawnOffset = targetOffset >= 0 ? targetOffset + 1 : targetOffset - 1;
        }
        node = createLineNode(idx, lines[idx], spawnOffset);
        canvasEl.appendChild(node.el);
        lineNodes.set(idx, node);
        newlyAdded.push({ idx, node, targetOffset, spawnOffset, isActive });
      }
    }

    // 先切换好 is-active（让目标当前行显示 .ls-line-rule 再测真实高度），随后一次性计算无重叠纵坐标
    for (let idx = minIdx; idx <= maxIdx; idx++) {
      const node = lineNodes.get(idx);
      if (node) node.el.classList.toggle('is-active', idx === centerIndex);
    }
    const ys = computeDynamicYs(centerIndex, minIdx, maxIdx);

    // 先把新进入节点放在目标外侧一点的位置，已存在节点直接更新到新位置
    const newlySet = new Set(newlyAdded.map((item) => item.idx));
    for (let idx = minIdx; idx <= maxIdx; idx++) {
      const node = lineNodes.get(idx);
      if (!node || newlySet.has(idx)) continue;
      applyNodeLayout(node, idx - centerIndex, ys.get(idx) ?? 0, idx === centerIndex);
    }

    if (newlyAdded.length > 0) {
      for (const item of newlyAdded) {
        const targetY = ys.get(item.idx) ?? 0;
        const spawnShift =
          !immediate && prevCenter >= 0 ? (item.targetOffset >= 0 ? 72 : -72) : 0;
        item.node.el.style.setProperty('--offset', String(item.spawnOffset));
        item.node.el.style.setProperty('--abs-offset', String(Math.abs(item.spawnOffset)));
        item.node.el.style.setProperty('--scale', String(computeScale(item.spawnOffset)));
        item.node.el.style.setProperty('--y', `${Math.round(targetY + spawnShift)}px`);
      }
      void canvasEl.offsetWidth;
      for (const item of newlyAdded) {
        item.node.el.classList.remove('entering');
        applyNodeLayout(item.node, item.targetOffset, ys.get(item.idx) ?? 0, item.isActive);
      }
    }

    lastWindowCenter = centerIndex;
    lastLiveIndex = liveIndex;
    updateWatermark(centerIndex);
    updateUpcomingRail(centerIndex, { immediate });
  }

  const activeNode = liveIndex >= 0 ? lineNodes.get(liveIndex) : null;
  if (activeNode) {
    const line = lines[liveIndex];
    const nextLine = lines[liveIndex + 1];
    const smooth = !isPerformanceMode();

    if (activeNode.words && activeNode.wordSpans.length > 0) {
      updateWordSpansProgress(activeNode.wordSpans, activeNode.words, timeMs, { smooth });
    }

    const startMs = Number(line.time) || 0;
    const endMs =
      nextLine && Number.isFinite(nextLine.time) && nextLine.time > startMs
        ? nextLine.time
        : Number.isFinite(audio.duration) && audio.duration * 1000 > startMs
          ? audio.duration * 1000
          : startMs + 4000;
    const progress = Math.min(
      1,
      Math.max(0, (timeMs - startMs) / Math.max(250, endMs - startMs))
    );
    activeNode.el.style.setProperty('--line-progress', progress.toFixed(4));
  }
}

function startLoop() {
  if (rafId || !isLyricStageOpen() || document.hidden) return;
  const tick = () => {
    rafId = 0;
    if (!isLyricStageOpen() || document.hidden) return;

    if (
      state.currentLyrics !== lastRenderedLyricsRef ||
      state.showLyricsTranslation !== lastRenderedTransState
    ) {
      syncLyricsSource();
    }

    updateStageWindow((Number(audio.currentTime) || 0) * 1000);
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}

function stopLoop() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

function stepBrowse(delta) {
  const lines = state.currentLyrics || [];
  if (lines.length === 0 || lines[0]?.isStatic) return;

  const base =
    browseTargetIndex !== null
      ? browseTargetIndex
      : Math.max(
          0,
          universalLyricParser.getCurrentIndex(lines, (Number(audio.currentTime) || 0) * 1000)
        );
  const next = Math.min(lines.length - 1, Math.max(0, base + delta));
  browseTargetIndex = next;

  if (browsePillEl) {
    browsePillEl.textContent = t('lyricStage.browseHint', {
      cur: next + 1,
      total: lines.length,
    });
    browsePillEl.classList.add('visible');
  }

  updateStageWindow((Number(audio.currentTime) || 0) * 1000);

  clearTimeout(browseResetTimer);
  browseResetTimer = setTimeout(() => {
    clearBrowseMode();
    if (isLyricStageOpen()) {
      updateStageWindow((Number(audio.currentTime) || 0) * 1000);
    }
  }, BROWSE_RESET_MS);
}

function seekRelativeLine(delta) {
  const lines = state.currentLyrics || [];
  if (lines.length === 0 || lines[0]?.isStatic) return;
  const curIdx = universalLyricParser.getCurrentIndex(
    lines,
    (Number(audio.currentTime) || 0) * 1000
  );
  const nextIdx = Math.min(lines.length - 1, Math.max(0, curIdx + delta));
  const target = lines[nextIdx];
  if (target && Number.isFinite(target.time)) {
    clearBrowseMode();
    audio.currentTime = Math.max(0, target.time / 1000);
    updateStageWindow(audio.currentTime * 1000);
  }
}

export function openLyricStage() {
  if (state.isMiniMode) return;
  if (!cacheElements()) return;

  clearTimeout(closeCleanupTimer);
  closeCleanupTimer = null;

  if (playlistDrawer) playlistDrawer.classList.remove('open');
  if (playlistsDrawer) playlistsDrawer.classList.remove('open');
  if (helpOverlayEl) helpOverlayEl.classList.remove('open');
  closeAlbums();
  closeOnlineExplore();
  closeSettings();
  closeStats();

  overlayEl.classList.add('open');
  overlayEl.setAttribute('aria-hidden', 'false');
  document.body.classList.add('lyric-stage-open');

  syncSongMeta();
  syncLyricsSource();
  startLoop();
}

export function closeLyricStage() {
  if (!overlayEl || !overlayEl.classList.contains('open')) return;

  stopLoop();
  clearBrowseMode();

  overlayEl.classList.remove('open');
  overlayEl.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('lyric-stage-open');

  clearTimeout(closeCleanupTimer);
  closeCleanupTimer = setTimeout(() => {
    closeCleanupTimer = null;
    if (isLyricStageOpen()) return;
    clearLinePool();
    if (staticWrapEl) staticWrapEl.replaceChildren();
    lastRenderedLyricsRef = null;
  }, 300);
}

export function toggleLyricStage() {
  if (isLyricStageOpen()) closeLyricStage();
  else openLyricStage();
}

export function handleLyricStageKeydown(e) {
  if (!isLyricStageOpen()) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;

  if (e.code === 'KeyT') {
    e.preventDefault();
    toggleLyricsTranslation();
    return true;
  }

  if (e.code === 'ArrowUp') {
    e.preventDefault();
    seekRelativeLine(-1);
    return true;
  }
  if (e.code === 'ArrowDown') {
    e.preventDefault();
    seekRelativeLine(1);
    return true;
  }

  return false;
}

export function bindLyricStageEvents() {
  if (eventsBound) return;
  if (!cacheElements()) return;
  eventsBound = true;

  overlayEl.addEventListener(
    'wheel',
    (e) => {
      if (!isLyricStageOpen()) return;
      const lines = state.currentLyrics || [];
      if (lines.length === 0 || lines[0]?.isStatic) return;
      e.preventDefault();
      const now = performance.now();
      if (now - lastWheelAt < 95) return;
      lastWheelAt = now;
      if (Math.abs(e.deltaY) < 4) return;
      stepBrowse(e.deltaY > 0 ? 1 : -1);
    },
    { passive: false }
  );

  window.addEventListener('dreamisle:song-changed', () => {
    if (!isLyricStageOpen()) return;
    syncSongMeta();
    syncLyricsSource();
  });

  window.addEventListener('dreamisle:lyrics-updated', () => {
    if (!isLyricStageOpen()) return;
    syncLyricsSource();
  });

  window.addEventListener('dreamisle:language-changed', () => {
    if (!isLyricStageOpen()) return;
    syncSongMeta();
    if (emptyNoteEl && (state.currentLyrics || []).length === 0) {
      emptyNoteEl.textContent =
        state.currentIndex === -1 ? t('app.waitingForMusic') : t('lyrics.noLyrics');
    }
  });

  audio.addEventListener('seeked', () => {
    if (!isLyricStageOpen()) return;
    clearBrowseMode();
    updateStageWindow((Number(audio.currentTime) || 0) * 1000);
  });

  document.addEventListener('visibilitychange', () => {
    if (!isLyricStageOpen()) return;
    if (document.hidden) stopLoop();
    else startLoop();
  });

  window.addEventListener('resize', relayoutVisibleLines);
}
