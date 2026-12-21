// F6 沉浸歌词舞台（支持「云阶 / 占星钟」双排版，共享主界面 .ambient-bg 与底部 .player-bar）
// 通过 lazy-overlays.js 按需懒加载，冷启动零开销；关闭后立即停帧并释放节点。

import { t } from '../../shared/i18n.js';
import { state } from './state.js';
import { audio, playlistDrawer, playlistsDrawer, helpOverlayEl } from './dom.js';
import { toggleLyricsTranslation } from './lyrics.js';
import { resumeOrPlayCurrent } from './playback.js';
import { closeAlbums, closeOnlineExplore, closeSettings, closeStats } from './lazy-overlays.js';
import universalLyricParser from '../../shared/universal-lyric-parser.js';
import { renderWordSpans, updateWordSpansProgress } from '../../shared/lyric-word-dom.js';
import { AudioSmoothClock } from '../../shared/lyric-clock.js';
import type { AppLyricLine, LyricWordItem } from '../../shared/types.js';

type LyricStageMode = 'ladder' | 'clock';

interface AstroStar {
  x: number;
  y: number;
  r: number;
  four?: boolean;
  dur?: number;
  delay?: number;
}

interface OuterMote {
  deg: number;
  r: number;
  size: number;
  four?: boolean;
  dur: number;
  delay: number;
}

interface LineNode {
  el: HTMLDivElement;
  textEl: HTMLSpanElement;
  transEl: HTMLSpanElement | null;
  metaEl: HTMLSpanElement;
  wordSpans: HTMLSpanElement[];
  words: LyricWordItem[] | null;
}

interface LineMetrics {
  inkW: number;
  rawH: number;
  isActive: boolean;
}

interface NewlyAddedLadderLine {
  idx: number;
  node: LineNode;
  targetOffset: number;
  spawnOffset: number;
  isActive: boolean;
  isPreview: boolean;
}

const STORAGE_MODE_KEY = 'dreamisle.lyricStage.mode';
const MODES: readonly LyricStageMode[] = ['ladder', 'clock'];
const LADDER_RADIUS = 3;
const CLOCK_RADIUS = 4;
const UPCOMING_OFFSET_START = 3;
const UPCOMING_COUNT = 6;
const BROWSE_RESET_MS = 3500;
const LINE_GAP_ACTIVE = 34;
const LINE_GAP_NORMAL = 22;
const CLOCK_GAP_ACTIVE = 24;
const CLOCK_GAP_NORMAL = 16;
const CLOCK_SPRING_OMEGA = 5.4; // 临界阻尼弹簧固有角频率：约 0.75s 自然收束、零过冲
const CLOCK_ARC_CIRCUMFERENCE = 2 * Math.PI * 196;
const SVG_NS = 'http://www.w3.org/2000/svg';

// 黄道十二宫极细单线几何路径（-6..6 视口坐标，绝不回落为系统彩色 Emoji）
const ZODIAC_PATHS: readonly string[] = [
  'M-4.6,-2 C-4.6,-5.2 -1.4,-5.2 0,-1 C1.4,-5.2 4.6,-5.2 4.6,-2 M0,-1 L0,5.2',
  'M-4.2,-5.2 C-2.6,-2.4 2.6,-2.4 4.2,-5.2 M0,-2.4 A3.2,3.2 0 1,0 0,4.2 A3.2,3.2 0 1,0 0,-2.4',
  'M-4.6,-4.2 Q0,-2.6 4.6,-4.2 M-4.6,4.2 Q0,2.6 4.6,4.2 M-2,-3.5 L-2,3.5 M2,-3.5 L2,3.5',
  'M-3.8,-1.4 A1.9,1.9 0 1,0 -3.8,-1.39 M-3.8,-3.3 C0,-4.2 3.5,-2.8 4.6,-0.4 M3.8,1.4 A1.9,1.9 0 1,0 3.8,1.41 M3.8,3.3 C0,4.2 -3.5,2.8 -4.6,0.4',
  'M-3.3,2.3 A1.9,1.9 0 1,0 -3.3,2.29 M-1.5,1.6 C-1.5,-2.8 0,-4.6 2.2,-4.2 C4.2,-3.8 3.9,-0.5 2.6,1.5 C1.7,3 2.3,4.6 4.4,4.2',
  'M-4.6,-3.8 L-3.2,-3.8 L-3.2,2.8 M-3.2,-1.8 C-1.8,-4.2 -0.4,-3.8 -0.4,-0.8 L-0.4,2.8 M-0.4,-1.8 C1,-4.2 2.4,-3.8 2.4,-0.8 L2.4,4.5 M2.4,-0.8 C4.2,-2.2 4.9,0.5 2.4,2.3 L4.6,4.6',
  'M-4.6,3.8 L4.6,3.8 M-4.6,1.1 L-2,1.1 A2.4,2.4 0 1,1 2,1.1 L4.6,1.1',
  'M-4.6,-3.8 L-3.2,-3.8 L-3.2,2.8 M-3.2,-1.8 C-1.8,-4.2 -0.4,-3.8 -0.4,-0.8 L-0.4,2.8 M-0.4,-1.8 C1,-4.2 2.4,-3.8 2.4,-0.8 L2.4,3 C2.4,4.3 4,4.2 4.7,2.8 M3.4,2.4 L4.7,2.8 L4.3,4.2',
  'M-4.2,4.2 L4.2,-4.2 M0.6,-4.2 L4.2,-4.2 L4.2,-0.6 M-2.2,-0.4 L1.4,3.2',
  'M-4.6,-3.8 L-3.2,-3.8 L-2,2.6 L0,-3.2 C1.1,-3.2 1.7,-1.4 1.7,1.4 C1.7,3.8 4.2,4.2 4.5,2 C4.7,0.4 2.8,0.2 2,1.7 C1.5,3.2 0.5,4.6 -0.9,4.8',
  'M-4.6,-1.4 L-2.6,-3.5 L-0.5,-1.4 L1.5,-3.5 L3.5,-1.4 L4.8,-2.7 M-4.6,2.3 L-2.6,0.2 L-0.5,2.3 L1.5,0.2 L3.5,2.3 L4.8,1',
  'M-3.9,-4.5 C-1.3,-1.8 -1.3,1.8 -3.9,4.5 M3.9,-4.5 C1.3,-1.8 1.3,1.8 3.9,4.5 M-4.5,0 L4.5,0',
];

const ROMAN_HOURS: readonly string[] = [
  'XII',
  'I',
  'II',
  'III',
  'IV',
  'V',
  'VI',
  'VII',
  'VIII',
  'IX',
  'X',
  'XI',
];

// 星座微星与连线坐标（随偏心星盘缓缓旋动）
const ASTRO_STARS: readonly AstroStar[] = [
  { x: -64, y: -74, r: 1.5, four: true, dur: 3.7, delay: 0.2 },
  { x: 58, y: -88, r: 1.1 },
  { x: 92, y: -26, r: 1.4, four: true, dur: 4.9, delay: 1.1 },
  { x: 74, y: 42, r: 1.0 },
  { x: 18, y: 74, r: 1.3, four: true, dur: 4.3, delay: 2.3 },
  { x: -52, y: 58, r: 1.5, four: true, dur: 5.3, delay: 0.7 },
  { x: -94, y: 12, r: 1.0 },
  { x: -34, y: -112, r: 1.2 },
  { x: 26, y: -116, r: 1.4, four: true, dur: 3.9, delay: 1.8 },
  { x: 84, y: -64, r: 1.0 },
];

const CONSTELLATION_CHAINS: readonly (readonly number[])[] = [
  [0, 7, 8, 1, 9, 2],
  [2, 3, 4, 5, 6],
];

// 最外圈漂浮星尘与微芒
const OUTER_MOTES: readonly OuterMote[] = [
  { deg: 12, r: 228, size: 3.4, four: true, dur: 5.4, delay: 0.2 },
  { deg: 44, r: 236, size: 1.5, dur: 4.6, delay: 1.1 },
  { deg: 76, r: 226, size: 2.8, four: true, dur: 6.2, delay: 2.0 },
  { deg: 112, r: 238, size: 1.4, dur: 5.0, delay: 0.6 },
  { deg: 146, r: 229, size: 3.2, four: true, dur: 5.8, delay: 2.7 },
  { deg: 182, r: 234, size: 1.5, dur: 4.4, delay: 1.4 },
  { deg: 218, r: 227, size: 2.9, four: true, dur: 6.4, delay: 0.9 },
  { deg: 254, r: 239, size: 1.4, dur: 4.8, delay: 2.2 },
  { deg: 288, r: 225, size: 3.6, four: true, dur: 5.2, delay: 1.6 },
  { deg: 322, r: 235, size: 1.6, dur: 6.0, delay: 0.4 },
  { deg: 348, r: 230, size: 2.6, four: true, dur: 4.9, delay: 2.9 },
];

function isLyricStageMode(value: string | null | undefined): value is LyricStageMode {
  return value === 'ladder' || value === 'clock';
}

function loadSavedMode(): LyricStageMode {
  try {
    const saved = localStorage.getItem(STORAGE_MODE_KEY);
    if (isLyricStageMode(saved)) return saved;
  } catch {}
  return 'ladder';
}

function saveMode(mode: LyricStageMode): void {
  try {
    localStorage.setItem(STORAGE_MODE_KEY, mode);
  } catch {}
}

function computeScale(offset: number, mode: LyricStageMode = currentMode): number {
  const abs = Math.abs(offset);
  if (mode === 'clock') {
    return Math.max(0.62, 1.02 - abs * 0.105);
  }
  if (abs === 0) return 1.03;
  return Math.max(0.62, 1 - abs * 0.13);
}

// 估算字符视觉宽度（中文按 2、拉丁按 1），超长句自动降一档字号避免折成三四行
function isLongLineText(text: string): boolean {
  if (!text) return false;
  let units = 0;
  for (const ch of text) {
    units += ch.charCodeAt(0) > 0x2e80 ? 2 : 1;
  }
  return units >= 34;
}

function byId<T extends Element = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

let overlayEl: HTMLElement | null = null;
let watermarkEl: HTMLElement | null = null;
let clockDialEl: HTMLElement | null = null;
let astroMotesEl: SVGElement | null = null;
let astroHaloEl: SVGElement | null = null;
let astroZodiacEl: SVGElement | null = null;
let astroSealEl: SVGElement | null = null;
let astroReteEl: SVGElement | null = null;
let astroMoonsEl: SVGElement | null = null;
let astroStarsEl: SVGElement | null = null;
let astroPlanetAEl: SVGElement | null = null;
let astroPlanetBEl: SVGElement | null = null;
let astroSunHandEl: SVGElement | null = null;
let astroMoonHandEl: SVGElement | null = null;
let clockArcEl: SVGElement | null = null;
let clockSecHandEl: SVGElement | null = null;
let canvasEl: HTMLElement | null = null;
let upcomingEl: HTMLElement | null = null;
let upcomingRangeEl: HTMLElement | null = null;
let upcomingListEl: HTMLElement | null = null;
let introEl: HTMLElement | null = null;
let introUpcomingEl: HTMLElement | null = null;
let emptyTitleEl: HTMLElement | null = null;
let emptyArtistEl: HTMLElement | null = null;
let emptyNoteEl: HTMLElement | null = null;
let staticWrapEl: HTMLElement | null = null;
let browsePillEl: HTMLElement | null = null;
let modeSwitchEl: HTMLElement | null = null;
let modeTabs: HTMLButtonElement[] = [];

let eventsBound = false;
let astrolabeBuilt = false;
let currentMode: LyricStageMode = loadSavedMode();
let rafId = 0;
let perfClockTimer: ReturnType<typeof setTimeout> | null = null;
let openSettleTimer: ReturnType<typeof setTimeout> | null = null;
let closeCleanupTimer: ReturnType<typeof setTimeout> | null = null;
let browseResetTimer: ReturnType<typeof setTimeout> | null = null;
let browseTargetIndex: number | null = null;
let lastWheelAt = 0;

let lastRenderedLyricsRef: AppLyricLine[] | null = null;
let lastRenderedTransState: boolean | null = null;
let lastWindowCenter = -9999;
let lastLiveIndex = -9999;
let lastUpcomingStart = -9999;

// 占星钟模式连续弹簧状态（每帧驱动丝滑无级滚动，彻底消除跳变）
let clockWheelPos = -1;
let clockWheelVel = 0;
let clockLastFrameMs = 0;
let clockInitialized = false;
let cachedClockPivotPx = 330;

const lineNodes = new Map<number, LineNode>();
const lineMetrics = new Map<number, LineMetrics>();
const upcomingNodes = new Map<number, HTMLDivElement>();
const stageAudioClock = new AudioSmoothClock();

function isPerformanceMode(): boolean {
  return document.body.classList.contains('performance-mode');
}

function formatTimeSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function formatLineTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  return formatTimeSec(ms / 1000);
}

function createFourStarPath(cx: number, cy: number, outerR: number, innerR: number): string {
  return `M${cx.toFixed(2)},${(cy - outerR).toFixed(2)} L${(cx + innerR).toFixed(2)},${(cy - innerR).toFixed(2)} L${(cx + outerR).toFixed(2)},${cy.toFixed(2)} L${(cx + innerR).toFixed(2)},${(cy + innerR).toFixed(2)} L${cx.toFixed(2)},${(cy + outerR).toFixed(2)} L${(cx - innerR).toFixed(2)},${(cy + innerR).toFixed(2)} L${(cx - outerR).toFixed(2)},${cy.toFixed(2)} L${(cx - innerR).toFixed(2)},${(cy - innerR).toFixed(2)} Z`;
}

// 渲染单个精雕月相徽记（phase: 0新月 .. 4满月 .. 7残月）
function createMoonPhaseGroup(cx: number, cy: number, r: number, phase: number): SVGGElement {
  const g = document.createElementNS(SVG_NS, 'g');
  g.setAttribute('transform', `translate(${cx.toFixed(2)}, ${cy.toFixed(2)})`);

  const rim = document.createElementNS(SVG_NS, 'circle');
  rim.setAttribute('class', 'ls-astro-moon-rim');
  rim.setAttribute('cx', '0');
  rim.setAttribute('cy', '0');
  rim.setAttribute('r', String(r));
  g.appendChild(rim);

  if (phase === 0) return g;

  if (phase === 4) {
    const full = document.createElementNS(SVG_NS, 'circle');
    full.setAttribute('class', 'ls-astro-moon-lit');
    full.setAttribute('cx', '0');
    full.setAttribute('cy', '0');
    full.setAttribute('r', String(r - 0.5));
    g.appendChild(full);
    return g;
  }

  const lit = document.createElementNS(SVG_NS, 'path');
  lit.setAttribute('class', 'ls-astro-moon-lit');
  const rr = r - 0.4;
  // 右半亮（盈月 1,2,3）或左半亮（亏月 5,6,7）
  let d = '';
  if (phase === 1) {
    d = `M0,${-rr} A${rr},${rr} 0 0,1 0,${rr} A${(rr * 0.55).toFixed(2)},${rr} 0 0,0 0,${-rr} Z`;
  } else if (phase === 2) {
    d = `M0,${-rr} A${rr},${rr} 0 0,1 0,${rr} Z`;
  } else if (phase === 3) {
    d = `M0,${-rr} A${rr},${rr} 0 0,1 0,${rr} A${(rr * 0.52).toFixed(2)},${rr} 0 0,1 0,${-rr} Z`;
  } else if (phase === 5) {
    d = `M0,${-rr} A${rr},${rr} 0 0,0 0,${rr} A${(rr * 0.52).toFixed(2)},${rr} 0 0,0 0,${-rr} Z`;
  } else if (phase === 6) {
    d = `M0,${-rr} A${rr},${rr} 0 0,0 0,${rr} Z`;
  } else if (phase === 7) {
    d = `M0,${-rr} A${rr},${rr} 0 0,0 0,${rr} A${(rr * 0.55).toFixed(2)},${rr} 0 0,1 0,${-rr} Z`;
  }
  lit.setAttribute('d', d);
  g.appendChild(lit);
  return g;
}

function buildAstrolabeDial(): void {
  if (astrolabeBuilt || !astroZodiacEl) return;
  astrolabeBuilt = true;

  // 1. 外缘星环符印（24 细芒 + 12 交替星月微徽）
  if (astroHaloEl) {
    const haloFrag = document.createDocumentFragment();
    for (let i = 0; i < 24; i++) {
      const deg = i * 15;
      const rad = ((deg - 90) * Math.PI) / 180;
      const ray = document.createElementNS(SVG_NS, 'line');
      ray.setAttribute('class', 'ls-astro-halo-ray');
      ray.setAttribute('x1', (Math.cos(rad) * 206).toFixed(2));
      ray.setAttribute('y1', (Math.sin(rad) * 206).toFixed(2));
      ray.setAttribute('x2', (Math.cos(rad) * 214).toFixed(2));
      ray.setAttribute('y2', (Math.sin(rad) * 214).toFixed(2));
      haloFrag.appendChild(ray);

      if (i % 2 === 0) {
        const sx = Math.cos(rad) * 214;
        const sy = Math.sin(rad) * 214;
        const sigil = document.createElementNS(SVG_NS, 'path');
        sigil.setAttribute('class', 'ls-astro-halo-sigil');
        sigil.setAttribute('d', createFourStarPath(sx, sy, 3.2, 0.9));
        haloFrag.appendChild(sigil);
      }
    }
    astroHaloEl.appendChild(haloFrag);
  }

  // 2. 黄道十二宫外环（72 刻度 + 12 宫尖拱花窗 + 十二宫矢量徽记 + 罗马数字章环）
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 72; i++) {
    const isHouse = i % 6 === 0;
    const rad = ((i * 5 - 90) * Math.PI) / 180;
    const rOuter = 196;
    const rInner = isHouse ? 166 : 191;
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('class', isHouse ? 'ls-astro-house-sep' : 'ls-astro-tick');
    line.setAttribute('x1', (Math.cos(rad) * rInner).toFixed(2));
    line.setAttribute('y1', (Math.sin(rad) * rInner).toFixed(2));
    line.setAttribute('x2', (Math.cos(rad) * rOuter).toFixed(2));
    line.setAttribute('y2', (Math.sin(rad) * rOuter).toFixed(2));
    frag.appendChild(line);
  }

  for (let i = 0; i < 12; i++) {
    const startRad = ((i * 30 - 90) * Math.PI) / 180;
    const endRad = (((i + 1) * 30 - 90) * Math.PI) / 180;
    const midDeg = i * 30 + 15;
    const midRad = ((midDeg - 90) * Math.PI) / 180;

    // 宫位内缘哥特星穹尖拱弧线
    const arch = document.createElementNS(SVG_NS, 'path');
    arch.setAttribute('class', 'ls-astro-arch');
    const ax1 = Math.cos(startRad) * 166;
    const ay1 = Math.sin(startRad) * 166;
    const ax2 = Math.cos(endRad) * 166;
    const ay2 = Math.sin(endRad) * 166;
    const cx = Math.cos(midRad) * 173;
    const cy = Math.sin(midRad) * 173;
    arch.setAttribute(
      'd',
      `M${ax1.toFixed(2)},${ay1.toFixed(2)} Q${cx.toFixed(2)},${cy.toFixed(2)} ${ax2.toFixed(2)},${ay2.toFixed(2)}`
    );
    frag.appendChild(arch);

    const gx = Math.cos(midRad) * 181.5;
    const gy = Math.sin(midRad) * 181.5;
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('transform', `translate(${gx.toFixed(2)}, ${gy.toFixed(2)}) rotate(${midDeg})`);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', 'ls-astro-glyph');
    path.setAttribute('d', ZODIAC_PATHS[i]);
    g.appendChild(path);
    frag.appendChild(g);

    const hrDeg = i * 30;
    const hrRad = ((hrDeg - 90) * Math.PI) / 180;
    const rx = Math.cos(hrRad) * 154;
    const ry = Math.sin(hrRad) * 154;
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('class', 'ls-astro-roman');
    text.setAttribute('x', rx.toFixed(2));
    text.setAttribute('y', ry.toFixed(2));
    text.setAttribute('transform', `rotate(${hrDeg}, ${rx.toFixed(2)}, ${ry.toFixed(2)})`);
    text.textContent = ROMAN_HOURS[i];
    frag.appendChild(text);
  }
  astroZodiacEl.replaceChildren(frag);

  // 3. 六芒星阵六顶点星钻微徽
  if (astroSealEl) {
    const gemFrag = document.createDocumentFragment();
    for (let i = 0; i < 6; i++) {
      const rad = ((i * 60 - 90) * Math.PI) / 180;
      const vx = Math.cos(rad) * 136;
      const vy = Math.sin(rad) * 136;
      const gem = document.createElementNS(SVG_NS, 'path');
      gem.setAttribute('class', 'ls-astro-seal-gem');
      gem.setAttribute('d', createFourStarPath(vx, vy, 3.8, 1.1));
      gemFrag.appendChild(gem);
    }
    astroSealEl.appendChild(gemFrag);
  }

  // 4. 偏心黄道环上的八相月轮（新月 → 盈月 → 满月 → 残月）
  if (astroMoonsEl) {
    const moonFrag = document.createDocumentFragment();
    for (let phase = 0; phase < 8; phase++) {
      const rad = ((phase * 45 - 90) * Math.PI) / 180;
      const mx = Math.cos(rad) * 102;
      const my = -18 + Math.sin(rad) * 102;
      moonFrag.appendChild(createMoonPhaseGroup(mx, my, 4.4, phase));
    }
    astroMoonsEl.replaceChildren(moonFrag);
  }

  // 5. 星座连线与闪烁星芒
  if (astroStarsEl) {
    const starFrag = document.createDocumentFragment();
    for (const chain of CONSTELLATION_CHAINS) {
      const pts = chain.map((idx) => `${ASTRO_STARS[idx].x},${ASTRO_STARS[idx].y}`).join(' ');
      const poly = document.createElementNS(SVG_NS, 'polyline');
      poly.setAttribute('class', 'ls-astro-constellation');
      poly.setAttribute('points', pts);
      starFrag.appendChild(poly);
    }
    for (const s of ASTRO_STARS) {
      if (s.four) {
        const star = document.createElementNS(SVG_NS, 'path');
        star.setAttribute('class', 'ls-astro-star-four');
        star.setAttribute('d', createFourStarPath(s.x, s.y, s.r * 2.8, s.r * 0.72));
        if (s.dur) star.style.setProperty('--tw-dur', `${s.dur}s`);
        if (s.delay) star.style.setProperty('--tw-delay', `${s.delay}s`);
        starFrag.appendChild(star);
      } else {
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('class', 'ls-astro-star-dot');
        dot.setAttribute('cx', String(s.x));
        dot.setAttribute('cy', String(s.y));
        dot.setAttribute('r', String(s.r));
        starFrag.appendChild(dot);
      }
    }
    astroStarsEl.replaceChildren(starFrag);
  }

  // 6. 最外圈漂浮星尘微粒
  if (astroMotesEl) {
    const moteFrag = document.createDocumentFragment();
    for (const m of OUTER_MOTES) {
      const rad = ((m.deg - 90) * Math.PI) / 180;
      const x = Math.cos(rad) * m.r;
      const y = Math.sin(rad) * m.r;
      let el: SVGPathElement | SVGCircleElement;
      if (m.four) {
        el = document.createElementNS(SVG_NS, 'path');
        el.setAttribute('d', createFourStarPath(x, y, m.size, m.size * 0.28));
      } else {
        el = document.createElementNS(SVG_NS, 'circle');
        el.setAttribute('cx', x.toFixed(2));
        el.setAttribute('cy', y.toFixed(2));
        el.setAttribute('r', String(m.size));
      }
      el.setAttribute('class', 'ls-astro-mote');
      el.style.setProperty('--m-dur', `${m.dur}s`);
      el.style.setProperty('--m-delay', `${m.delay}s`);
      moteFrag.appendChild(el);
    }
    astroMotesEl.replaceChildren(moteFrag);
  }

  if (clockArcEl) {
    clockArcEl.style.strokeDasharray = `${CLOCK_ARC_CIRCUMFERENCE.toFixed(2)}`;
    clockArcEl.style.strokeDashoffset = `${CLOCK_ARC_CIRCUMFERENCE.toFixed(2)}`;
  }
}

function cacheElements(): boolean {
  if (overlayEl) return true;
  overlayEl = document.getElementById('lyricStageOverlay');
  if (!overlayEl) return false;

  watermarkEl = document.getElementById('lsWatermark');
  clockDialEl = document.getElementById('lsClockDial');
  astroMotesEl = byId<SVGElement>('lsAstroMotes');
  astroHaloEl = byId<SVGElement>('lsAstroHalo');
  astroZodiacEl = byId<SVGElement>('lsAstroZodiac');
  astroSealEl = byId<SVGElement>('lsAstroSeal');
  astroReteEl = byId<SVGElement>('lsAstroRete');
  astroMoonsEl = byId<SVGElement>('lsAstroMoons');
  astroStarsEl = byId<SVGElement>('lsAstroStars');
  astroPlanetAEl = byId<SVGElement>('lsAstroPlanetA');
  astroPlanetBEl = byId<SVGElement>('lsAstroPlanetB');
  astroSunHandEl = byId<SVGElement>('lsAstroSunHand');
  astroMoonHandEl = byId<SVGElement>('lsAstroMoonHand');
  clockArcEl = byId<SVGElement>('lsClockArc');
  clockSecHandEl = byId<SVGElement>('lsClockSecHand');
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
  modeSwitchEl = document.getElementById('lsModeSwitch');
  modeTabs = modeSwitchEl
    ? Array.from(modeSwitchEl.querySelectorAll<HTMLButtonElement>('.ls-mode-tab'))
    : [];

  buildAstrolabeDial();
  return true;
}

export function isLyricStageOpen(): boolean {
  return Boolean(overlayEl && overlayEl.classList.contains('open'));
}

function applyModeUi(mode: LyricStageMode): void {
  if (overlayEl) overlayEl.dataset.mode = mode;
  modeTabs.forEach((btn) => {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function setMode(mode: string | undefined): void {
  if (!isLyricStageMode(mode) || !MODES.includes(mode) || mode === currentMode) return;
  currentMode = mode;
  saveMode(mode);
  applyModeUi(mode);

  lineMetrics.clear();
  clockInitialized = false;
  clockWheelVel = 0;

  if (isLyricStageOpen()) {
    stopLoop();
    refreshClockPivot();
    const timeSec = Number(audio.currentTime) || 0;
    if (mode === 'clock') {
      updateClockModeFrame(timeSec * 1000, performance.now(), { immediate: true });
      updateAstrolabeHands(timeSec, { force: true });
    } else {
      lastWindowCenter = -9999;
      updateLadderWindow(timeSec * 1000, { immediate: true });
    }
    startLoop();
  }
}

function clearLinePool(): void {
  lineNodes.clear();
  lineMetrics.clear();
  upcomingNodes.clear();
  if (canvasEl) canvasEl.replaceChildren();
  if (upcomingListEl) upcomingListEl.replaceChildren();
  if (upcomingEl) upcomingEl.classList.remove('visible');
  lastWindowCenter = -9999;
  lastLiveIndex = -9999;
  lastUpcomingStart = -9999;
  clockInitialized = false;
  clockWheelPos = -1;
  clockWheelVel = 0;
}

function syncSongMeta(): void {
  const song = state.currentIndex >= 0 ? state.songs[state.currentIndex] : null;
  const title = song?.title || 'Dreamisle';
  const artist = song?.artist || t('app.waitingForMusic');

  if (emptyTitleEl) emptyTitleEl.textContent = title;
  if (emptyArtistEl) emptyArtistEl.textContent = artist;
}

function updateWatermarkAndIndex(lineIndex: number): void {
  const lines = state.currentLyrics || [];
  const hasLine =
    lines.length > 0 && !lines[0]?.isStatic && lineIndex >= 0 && lineIndex < lines.length;

  if (watermarkEl) {
    watermarkEl.classList.toggle('visible', hasLine);
    if (hasLine) watermarkEl.textContent = String(lineIndex + 1).padStart(2, '0');
  }
}

function updateAstrolabeHands(timeSec: number, { force = false }: { force?: boolean } = {}): void {
  if (currentMode !== 'clock' && !force) return;

  const now = new Date();
  const hours = now.getHours();
  const minutes = now.getMinutes();
  const seconds = now.getSeconds();
  const ms = now.getMilliseconds();

  const smoothSec = isPerformanceMode() ? seconds : seconds + ms / 1000;
  const minuteAngle = (minutes + smoothSec / 60) * 6;
  const hourAngle = ((hours % 12) + minutes / 60 + smoothSec / 3600) * 30;
  const secAngle = smoothSec * 6;

  if (astroSunHandEl) {
    astroSunHandEl.setAttribute('transform', `rotate(${hourAngle.toFixed(2)})`);
  }
  if (astroMoonHandEl) {
    astroMoonHandEl.setAttribute('transform', `rotate(${minuteAngle.toFixed(2)})`);
  }
  if (clockSecHandEl) {
    clockSecHandEl.setAttribute('transform', `rotate(${secAngle.toFixed(2)})`);
  }

  // 五重星环和谐联动旋转（性能模式下停用自由漂移，仅保留歌词与指针角度）
  const perf = isPerformanceMode();
  const tNow = perf ? 0 : performance.now();
  const wheelAngle = clockWheelPos >= 0 ? -(clockWheelPos * 6) : 0;

  if (astroHaloEl) {
    astroHaloEl.setAttribute('transform', `rotate(${((tNow * 0.0022) % 360).toFixed(2)})`);
  }
  if (astroZodiacEl) {
    astroZodiacEl.setAttribute('transform', `rotate(${wheelAngle.toFixed(2)})`);
  }
  if (astroSealEl) {
    const sealDeg = -((tNow * 0.0042) % 360) - (clockWheelPos >= 0 ? clockWheelPos * 1.6 : 0);
    astroSealEl.setAttribute('transform', `rotate(${sealDeg.toFixed(2)})`);
  }
  if (astroReteEl) {
    const reteAngle = (clockWheelPos >= 0 ? clockWheelPos * 2.5 : 0) + ((tNow * 0.003) % 360);
    astroReteEl.setAttribute('transform', `rotate(${reteAngle.toFixed(2)})`);
  }
  if (astroPlanetAEl) {
    astroPlanetAEl.setAttribute('transform', `rotate(${((35 + tNow * 0.0085) % 360).toFixed(2)})`);
  }
  if (astroPlanetBEl) {
    astroPlanetBEl.setAttribute('transform', `rotate(${((140 - tNow * 0.014) % 360).toFixed(2)})`);
  }

  // 曲目播放进度外弧
  const dur = Number(audio.duration);
  const ratio = Number.isFinite(dur) && dur > 0 ? Math.min(1, Math.max(0, timeSec / dur)) : 0;
  if (clockArcEl) {
    const offset = CLOCK_ARC_CIRCUMFERENCE * (1 - ratio);
    clockArcEl.style.strokeDashoffset = `${offset.toFixed(2)}`;
  }
}

function clearBrowseMode(): void {
  browseTargetIndex = null;
  if (browseResetTimer !== null) clearTimeout(browseResetTimer);
  browseResetTimer = null;
  if (browsePillEl) browsePillEl.classList.remove('visible');
}

function buildStaticLyrics(lines: readonly AppLyricLine[]): void {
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

function isMainLyricsLoading(): boolean {
  if (state.currentIndex === -1) return false;
  const mainPlaceholder = document.querySelector<HTMLElement>(
    '#lyricsScroll .lyric-line.placeholder'
  );
  if (!mainPlaceholder) return false;
  if (mainPlaceholder.dataset?.placeholderKind === 'loading') return true;
  return (mainPlaceholder.textContent || '').trim() === t('lyrics.loading');
}

function updateEmptyNote(): void {
  if (!emptyNoteEl) return;
  if (state.currentIndex === -1) {
    emptyNoteEl.textContent = t('app.waitingForMusic');
  } else if (isMainLyricsLoading()) {
    emptyNoteEl.textContent = t('lyrics.loading');
  } else {
    emptyNoteEl.textContent = t('lyrics.noLyrics');
  }
}

function syncLyricsSource(): void {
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
    updateEmptyNote();
    updateWatermarkAndIndex(-1);
    if (currentMode === 'ladder') stopLoop();
    return;
  }

  if (lines[0]?.isStatic) {
    overlayEl.classList.remove('is-empty');
    overlayEl.classList.add('is-static');
    if (introEl) introEl.classList.remove('visible');
    buildStaticLyrics(lines);
    updateWatermarkAndIndex(-1);
    if (currentMode === 'ladder') stopLoop();
    return;
  }

  overlayEl.classList.remove('is-empty', 'is-static');
  if (staticWrapEl) staticWrapEl.replaceChildren();
  const timeMs = (Number(audio.currentTime) || 0) * 1000;
  if (currentMode === 'clock') {
    refreshClockPivot();
    updateClockModeFrame(timeMs, performance.now(), { immediate: true });
  } else {
    updateLadderWindow(timeMs, { immediate: true });
  }
  startLoop();
}

function createLineNode(index: number, line: AppLyricLine, initialOffset: number): LineNode {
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
  let wordSpans: HTMLSpanElement[] = [];
  let words: LyricWordItem[] | null = null;
  if (line.text && Array.isArray(line.words) && line.words.length > 0) {
    words = line.words;
    wordSpans = renderWordSpans(textEl, line.words, mainText);
  } else {
    textEl.textContent = mainText;
  }
  el.appendChild(textEl);

  let transEl: HTMLSpanElement | null = null;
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

  el.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    clearBrowseMode();
    if (Number.isFinite(line.time)) {
      const targetSec = Math.max(0, line.time / 1000);
      if (audio.paused) {
        resumeOrPlayCurrent({ seekToSec: targetSec });
      } else {
        audio.currentTime = targetSec;
      }
      const timeMs = targetSec * 1000;
      if (currentMode === 'clock') updateClockModeFrame(timeMs, performance.now());
      else updateLadderWindow(timeMs);
      startLoop();
    }
  });

  el.style.setProperty('--offset', String(initialOffset));
  el.style.setProperty('--abs-offset', String(Math.abs(initialOffset)));
  el.style.setProperty('--scale', String(computeScale(initialOffset)));

  return { el, textEl, transEl, metaEl, wordSpans, words };
}

// 测量并缓存单行无旋转时的可见墨迹宽度与高度（使用 .is-measuring 类禁用过渡；
// .is-active 变化会切换 .ls-line-foot 显示状态，变化时自动重测 rawH）
function ensureLineMetrics(index: number, node: LineNode): LineMetrics {
  const { el, textEl } = node;
  const isActive = el.classList.contains('is-active');
  const cached = lineMetrics.get(index);
  if (cached && cached.isActive === isActive) return cached;

  const prevTransform = el.style.transform;
  el.classList.add('is-measuring');
  el.style.transform = 'none';

  let inkW = cached ? cached.inkW : 0;
  if (!cached || inkW <= 0) {
    if (textEl && textEl.offsetWidth > 0) {
      const elRect = textEl.getBoundingClientRect();
      if (elRect.width > 0) {
        const range = document.createRange();
        range.selectNodeContents(textEl);
        let maxRight = elRect.left;
        for (const rect of range.getClientRects()) {
          if (rect.width > 0.5 && rect.right > maxRight) {
            maxRight = rect.right;
          }
        }
        inkW = Math.ceil(maxRight - elRect.left);
      }
    }

    if (inkW > 0) {
      el.style.setProperty('--ink-w', `${inkW}px`);
    } else {
      el.style.removeProperty('--ink-w');
    }
  }

  const rawH = el.offsetHeight || 72;

  el.style.transform = prevTransform;
  el.classList.remove('is-measuring');

  const metrics: LineMetrics = { inkW, rawH, isActive };
  lineMetrics.set(index, metrics);
  return metrics;
}

function refreshClockPivot(): void {
  if (!clockDialEl) return;
  const dialCenterX = parseFloat(getComputedStyle(clockDialEl).left);
  const sample = lineNodes.values().next().value;
  if (sample) {
    const lineLeft = parseFloat(getComputedStyle(sample.el).left);
    if (Number.isFinite(lineLeft) && Number.isFinite(dialCenterX) && lineLeft - dialCenterX > 120) {
      cachedClockPivotPx = lineLeft - dialCenterX;
      return;
    }
  }
  const dialR = clockDialEl.offsetWidth > 0 ? clockDialEl.offsetWidth / 2 : 260;
  const gap = window.innerWidth <= 820 ? 24 : Math.min(56, Math.max(32, window.innerWidth * 0.036));
  cachedClockPivotPx = Math.max(180, dialR + gap);
}

function syncActiveLineProgress(
  lines: readonly AppLyricLine[],
  liveIndex: number,
  timeMs: number,
  immediate = false
): void {
  const activeNode = liveIndex >= 0 ? lineNodes.get(liveIndex) : null;
  if (!activeNode || !activeNode.el.classList.contains('is-active')) return;

  const line = lines[liveIndex];
  const nextLine = lines[liveIndex + 1];
  const smooth = !isPerformanceMode();

  if (activeNode.words && activeNode.wordSpans.length > 0) {
    updateWordSpansProgress(activeNode.wordSpans, activeNode.words, timeMs, {
      smooth,
      lift: true,
      immediate,
    });
  }

  const startMs = Number(line.time) || 0;
  const fallbackEndMs =
    nextLine && Number.isFinite(nextLine.time) && nextLine.time > startMs
      ? nextLine.time
      : Number.isFinite(audio.duration) && audio.duration * 1000 > startMs
        ? audio.duration * 1000
        : startMs + 4000;
  const lastWordEnd =
    activeNode.words && activeNode.words.length > 0
      ? activeNode.words[activeNode.words.length - 1].endTime
      : NaN;
  const endMs =
    Number.isFinite(lastWordEnd) && lastWordEnd > startMs
      ? Math.min(fallbackEndMs, lastWordEnd)
      : fallbackEndMs;
  const progress = Math.min(1, Math.max(0, (timeMs - startMs) / Math.max(250, endMs - startMs)));
  activeNode.el.style.setProperty('--line-progress', progress.toFixed(4));
}

// 占星钟模式：60fps 临界阻尼弹簧连续径向滚动引擎
function getPairStepDeg(idxA: number, idxB: number, centerFloat: number): number {
  const mA = lineMetrics.get(idxA);
  const mB = lineMetrics.get(idxB);
  const hA = (mA ? mA.rawH : 74) * computeScale(idxA - centerFloat, 'clock');
  const hB = (mB ? mB.rawH : 74) * computeScale(idxB - centerFloat, 'clock');
  const nearActive = Math.min(Math.abs(idxA - centerFloat), Math.abs(idxB - centerFloat)) < 0.75;
  const gap = nearActive ? CLOCK_GAP_ACTIVE : CLOCK_GAP_NORMAL;
  const radToDeg = 180 / Math.PI;
  return Math.max(11.5, ((hA / 2 + hB / 2 + gap) / cachedClockPivotPx) * radToDeg);
}

function updateClockModeFrame(
  timeMs: number,
  nowMs: number,
  { immediate = false }: { immediate?: boolean } = {}
): void {
  const lines = state.currentLyrics || [];
  if (lines.length === 0 || lines[0]?.isStatic || !canvasEl) return;

  const liveIndex = universalLyricParser.getCurrentIndex(lines, timeMs);
  const targetIndex = browseTargetIndex !== null ? browseTargetIndex : liveIndex;

  if (targetIndex < 0) {
    if (lastWindowCenter !== -1) {
      clearLinePool();
      lastWindowCenter = -1;
      lastLiveIndex = -1;
      updateWatermarkAndIndex(-1);
    }
    if (introEl) {
      introEl.classList.add('visible');
      if (introUpcomingEl) {
        introUpcomingEl.textContent = lines[0]?.text || lines[0]?.translation || '';
      }
    }
    return;
  }

  if (introEl) introEl.classList.remove('visible');

  // 1. 推进连续浮点的钟盘位置 clockWheelPos（临界阻尼弹簧解析积分，零抖动、零过冲、任意刷新率稳定）
  if (!clockInitialized || immediate || isPerformanceMode()) {
    clockWheelPos = targetIndex;
    clockWheelVel = 0;
    clockInitialized = true;
    clockLastFrameMs = nowMs;
  } else {
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - (clockLastFrameMs || nowMs)) / 1000));
    clockLastFrameMs = nowMs;

    // 远距离拖拽/跳转时缩短起始距离，保持轻盈流畅的数行滑转而非疯狂连转几十圈
    const rawDiff = targetIndex - clockWheelPos;
    if (Math.abs(rawDiff) > 6) {
      clockWheelPos = targetIndex - Math.sign(rawDiff) * 3.2;
      clockWheelVel = 0;
    }

    const disp = clockWheelPos - targetIndex;
    if (Math.abs(disp) > 0.0004 || Math.abs(clockWheelVel) > 0.0004) {
      const f = Math.exp(-CLOCK_SPRING_OMEGA * dt);
      const nextDisp = (disp + (clockWheelVel + CLOCK_SPRING_OMEGA * disp) * dt) * f;
      clockWheelVel =
        (clockWheelVel - (clockWheelVel + CLOCK_SPRING_OMEGA * disp) * CLOCK_SPRING_OMEGA * dt) * f;
      clockWheelPos = targetIndex + nextDisp;
    } else {
      clockWheelPos = targetIndex;
      clockWheelVel = 0;
    }
  }

  // 2. 维护以当前连续轮位为中心的 ±4 滑动节点窗口
  const anchor = Math.round(clockWheelPos);
  const minIdx = Math.max(0, anchor - CLOCK_RADIUS);
  const maxIdx = Math.min(lines.length - 1, anchor + CLOCK_RADIUS);

  for (const [idx, node] of lineNodes.entries()) {
    if (idx < minIdx || idx > maxIdx) {
      node.el.remove();
      lineNodes.delete(idx);
    }
  }

  let addedAny = false;
  for (let idx = minIdx; idx <= maxIdx; idx++) {
    let node = lineNodes.get(idx);
    const isActive = idx === targetIndex && idx === liveIndex;
    const isPreview = idx === targetIndex && idx !== liveIndex;
    if (!node) {
      node = createLineNode(idx, lines[idx], idx - clockWheelPos);
      node.el.classList.remove('entering');
      node.el.classList.toggle('is-active', isActive);
      node.el.classList.toggle('is-preview', isPreview);
      canvasEl.appendChild(node.el);
      lineNodes.set(idx, node);
      ensureLineMetrics(idx, node);
      addedAny = true;
    } else {
      node.el.classList.toggle('is-active', isActive);
      node.el.classList.toggle('is-preview', isPreview);
      ensureLineMetrics(idx, node);
    }
  }

  if (addedAny) refreshClockPivot();

  // 3. C1 连续累加每句精确夹角（跨整数边界完全无跳点）
  const base = Math.min(lines.length - 1, Math.max(0, Math.floor(clockWheelPos)));
  const frac = clockWheelPos - base;
  const angles = new Map<number, number>();

  if (base < lines.length - 1) {
    const baseStep = getPairStepDeg(base, base + 1, clockWheelPos);
    angles.set(base, -frac * baseStep);
    angles.set(base + 1, (1 - frac) * baseStep);
  } else {
    angles.set(base, 0);
  }

  for (let idx = base + 2; idx <= maxIdx; idx++) {
    const prev = angles.get(idx - 1) ?? 0;
    angles.set(idx, prev + getPairStepDeg(idx - 1, idx, clockWheelPos));
  }
  for (let idx = base - 1; idx >= minIdx; idx--) {
    const next = angles.get(idx + 1) ?? 0;
    angles.set(idx, next - getPairStepDeg(idx, idx + 1, clockWheelPos));
  }

  // 4. 逐帧写入连续角度、缩放、透明度与微虚化
  for (let idx = minIdx; idx <= maxIdx; idx++) {
    const node = lineNodes.get(idx);
    if (!node) continue;
    const deg = angles.get(idx) ?? 0;
    const floatOffset = idx - clockWheelPos;
    const absOffset = Math.abs(floatOffset);
    const isActive = idx === targetIndex && idx === liveIndex;
    const scale = computeScale(floatOffset, 'clock');
    const absDeg = Math.abs(deg);
    const opacity = absDeg >= 58 ? 0 : Math.max(0, 1 - Math.pow(absDeg / 58, 1.28));
    const blurPx = isPerformanceMode() || absOffset < 0.08 ? 0 : Math.min(4.2, absOffset * 1.15);

    node.el.style.setProperty('--angle', `${deg.toFixed(3)}deg`);
    node.el.style.setProperty('--scale', scale.toFixed(4));
    node.el.style.setProperty('--clock-opacity', opacity.toFixed(3));
    node.el.style.setProperty('--clock-blur', `${blurPx.toFixed(2)}px`);
    if (!isActive) {
      node.el.style.setProperty('--line-progress', '0');
    }
  }

  if (targetIndex !== lastWindowCenter || liveIndex !== lastLiveIndex) {
    lastWindowCenter = targetIndex;
    lastLiveIndex = liveIndex;
    updateWatermarkAndIndex(targetIndex);
  }

  syncActiveLineProgress(lines, liveIndex, timeMs, immediate);
}

// 云阶模式：动态高度无重叠阶梯排布 + 宽屏右侧「将至」列
function applyLadderNodeLayout(
  node: LineNode,
  offset: number,
  yPx: number,
  isActive: boolean,
  isPreview = false
): void {
  node.el.style.setProperty('--offset', String(offset));
  node.el.style.setProperty('--abs-offset', String(Math.abs(offset)));
  node.el.style.setProperty('--scale', String(computeScale(offset, 'ladder')));
  node.el.style.setProperty('--y', `${Math.round(yPx)}px`);
  node.el.classList.toggle('is-active', isActive);
  node.el.classList.toggle('is-preview', isPreview);
  if (!isActive) {
    node.el.style.setProperty('--line-progress', '0');
  }
}

function computeLadderYs(centerIndex: number, minIdx: number, maxIdx: number): Map<number, number> {
  const heights = new Map<number, number>();
  for (let idx = minIdx; idx <= maxIdx; idx++) {
    const node = lineNodes.get(idx);
    if (!node) continue;
    const m = ensureLineMetrics(idx, node);
    const offset = idx - centerIndex;
    heights.set(idx, m.rawH * computeScale(offset, 'ladder'));
  }

  const ys = new Map<number, number>();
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

function createUpcomingItem(index: number, line: AppLyricLine): HTMLDivElement {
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

  item.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    clearBrowseMode();
    if (Number.isFinite(line.time)) {
      const targetSec = Math.max(0, line.time / 1000);
      if (audio.paused) {
        resumeOrPlayCurrent({ seekToSec: targetSec });
      } else {
        audio.currentTime = targetSec;
      }
      updateLadderWindow(targetSec * 1000);
      startLoop();
    }
  });

  return item;
}

function updateUpcomingRail(
  centerIndex: number,
  { immediate = false }: { immediate?: boolean } = {}
): void {
  if (!upcomingEl || !upcomingListEl) return;
  if (currentMode !== 'ladder') {
    upcomingEl.classList.remove('visible');
    return;
  }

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

  const newlyAdded: HTMLDivElement[] = [];
  let prevEl: HTMLDivElement | null = null;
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

    const expectedNext: ChildNode | null = prevEl ? prevEl.nextSibling : upcomingListEl.firstChild;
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

function updateLadderWindow(
  timeMs: number,
  { immediate = false }: { immediate?: boolean } = {}
): void {
  const lines = state.currentLyrics || [];
  if (lines.length === 0 || lines[0]?.isStatic || !canvasEl) return;

  const liveIndex = universalLyricParser.getCurrentIndex(lines, timeMs);
  const centerIndex = browseTargetIndex !== null ? browseTargetIndex : liveIndex;

  if (centerIndex < 0) {
    if (lastWindowCenter !== -1) {
      clearLinePool();
      lastWindowCenter = -1;
      lastLiveIndex = -1;
      updateWatermarkAndIndex(-1);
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
    const minIdx = Math.max(0, centerIndex - LADDER_RADIUS);
    const maxIdx = Math.min(lines.length - 1, centerIndex + LADDER_RADIUS);

    for (const [idx, node] of lineNodes.entries()) {
      if (idx < minIdx || idx > maxIdx) {
        node.el.remove();
        lineNodes.delete(idx);
      }
    }

    const newlyAdded: NewlyAddedLadderLine[] = [];
    for (let idx = minIdx; idx <= maxIdx; idx++) {
      const targetOffset = idx - centerIndex;
      const isActive = idx === centerIndex && idx === liveIndex;
      const isPreview = idx === centerIndex && idx !== liveIndex;
      let node = lineNodes.get(idx);

      if (!node) {
        let spawnOffset = targetOffset;
        if (!immediate && prevCenter >= 0) {
          spawnOffset = targetOffset >= 0 ? targetOffset + 1 : targetOffset - 1;
        }
        node = createLineNode(idx, lines[idx], spawnOffset);
        canvasEl.appendChild(node.el);
        lineNodes.set(idx, node);
        newlyAdded.push({ idx, node, targetOffset, spawnOffset, isActive, isPreview });
      }
    }

    for (let idx = minIdx; idx <= maxIdx; idx++) {
      const node = lineNodes.get(idx);
      if (!node) continue;
      node.el.classList.toggle('is-active', idx === centerIndex && idx === liveIndex);
      node.el.classList.toggle('is-preview', idx === centerIndex && idx !== liveIndex);
    }

    const ys = computeLadderYs(centerIndex, minIdx, maxIdx);
    const newlySet = new Set<number>(newlyAdded.map((item) => item.idx));

    for (let idx = minIdx; idx <= maxIdx; idx++) {
      const node = lineNodes.get(idx);
      if (!node || newlySet.has(idx)) continue;
      applyLadderNodeLayout(
        node,
        idx - centerIndex,
        ys.get(idx) ?? 0,
        idx === centerIndex && idx === liveIndex,
        idx === centerIndex && idx !== liveIndex
      );
    }

    if (newlyAdded.length > 0) {
      for (const item of newlyAdded) {
        const targetY = ys.get(item.idx) ?? 0;
        const spawnShift = !immediate && prevCenter >= 0 ? (item.targetOffset >= 0 ? 72 : -72) : 0;
        item.node.el.style.setProperty('--offset', String(item.spawnOffset));
        item.node.el.style.setProperty('--abs-offset', String(Math.abs(item.spawnOffset)));
        item.node.el.style.setProperty('--scale', String(computeScale(item.spawnOffset, 'ladder')));
        item.node.el.style.setProperty('--y', `${Math.round(targetY + spawnShift)}px`);
      }
      void canvasEl.offsetWidth;
      for (const item of newlyAdded) {
        item.node.el.classList.remove('entering');
        applyLadderNodeLayout(
          item.node,
          item.targetOffset,
          ys.get(item.idx) ?? 0,
          item.isActive,
          item.isPreview
        );
      }
    }

    lastWindowCenter = centerIndex;
    lastLiveIndex = liveIndex;
    updateWatermarkAndIndex(centerIndex);
    updateUpcomingRail(centerIndex, { immediate });
  }

  syncActiveLineProgress(lines, liveIndex, timeMs, immediate);
}

function handleResize(): void {
  if (!isLyricStageOpen()) return;
  lineMetrics.clear();
  refreshClockPivot();
  const timeMs = (Number(audio.currentTime) || 0) * 1000;
  if (currentMode === 'clock') {
    updateClockModeFrame(timeMs, performance.now(), { immediate: true });
  } else {
    lastWindowCenter = -9999;
    updateLadderWindow(timeMs, { immediate: true });
  }
}

function hasTimedLyrics(): boolean {
  const lines = state.currentLyrics || [];
  return lines.length > 0 && !lines[0]?.isStatic;
}

function shouldRunLadderLoop(): boolean {
  return currentMode === 'ladder' && hasTimedLyrics() && !audio.paused;
}

function schedulePerfClockTick(): void {
  if (perfClockTimer !== null || !isLyricStageOpen() || document.hidden) return;
  const delay = audio.paused ? 1000 : 200;
  perfClockTimer = setTimeout(() => {
    perfClockTimer = null;
    if (!isLyricStageOpen() || document.hidden || currentMode !== 'clock') return;
    if (!isPerformanceMode()) {
      startLoop();
      return;
    }

    if (
      state.currentLyrics !== lastRenderedLyricsRef ||
      state.showLyricsTranslation !== lastRenderedTransState
    ) {
      syncLyricsSource();
    }

    const timeSec = Number(audio.currentTime) || 0;
    updateClockModeFrame(timeSec * 1000, performance.now());
    updateAstrolabeHands(timeSec);
    schedulePerfClockTick();
  }, delay);
}

function startLoop(): void {
  if (!isLyricStageOpen() || document.hidden) return;

  if (currentMode === 'clock' && isPerformanceMode()) {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    schedulePerfClockTick();
    return;
  }

  if (perfClockTimer !== null) {
    clearTimeout(perfClockTimer);
    perfClockTimer = null;
  }

  // 云阶模式下暂停或无时轴歌词时无需空跑 60fps rAF
  if (currentMode === 'ladder' && !shouldRunLadderLoop()) {
    return;
  }

  if (rafId) return;
  clockLastFrameMs = performance.now();
  const tick = (nowMs: number): void => {
    rafId = 0;
    if (!isLyricStageOpen() || document.hidden) return;

    if (
      state.currentLyrics !== lastRenderedLyricsRef ||
      state.showLyricsTranslation !== lastRenderedTransState
    ) {
      syncLyricsSource();
    }

    const timeMs = isPerformanceMode()
      ? (Number(audio.currentTime) || 0) * 1000
      : stageAudioClock.getTimeMs(audio, nowMs);
    const timeSec = timeMs / 1000;
    if (currentMode === 'clock') {
      if (isPerformanceMode()) {
        updateClockModeFrame(timeMs, nowMs);
        updateAstrolabeHands(timeSec);
        schedulePerfClockTick();
        return;
      }
      updateClockModeFrame(timeMs, nowMs);
      updateAstrolabeHands(timeSec);
      rafId = requestAnimationFrame(tick);
      return;
    }

    updateLadderWindow(timeMs);
    if (shouldRunLadderLoop()) {
      rafId = requestAnimationFrame(tick);
    }
  };
  rafId = requestAnimationFrame(tick);
}

function stopLoop(): void {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  if (perfClockTimer !== null) {
    clearTimeout(perfClockTimer);
    perfClockTimer = null;
  }
}

function stepBrowse(delta: number): void {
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

  const timeMs = (Number(audio.currentTime) || 0) * 1000;
  if (currentMode === 'clock') updateClockModeFrame(timeMs, performance.now());
  else updateLadderWindow(timeMs);
  startLoop();

  if (browseResetTimer !== null) clearTimeout(browseResetTimer);
  browseResetTimer = setTimeout(() => {
    clearBrowseMode();
    if (isLyricStageOpen()) {
      const curMs = (Number(audio.currentTime) || 0) * 1000;
      if (currentMode === 'clock') updateClockModeFrame(curMs, performance.now());
      else updateLadderWindow(curMs);
      startLoop();
    }
  }, BROWSE_RESET_MS);
}

function seekRelativeLine(delta: number): void {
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
    const timeMs = audio.currentTime * 1000;
    if (currentMode === 'clock') updateClockModeFrame(timeMs, performance.now());
    else updateLadderWindow(timeMs);
    startLoop();
  }
}

function scheduleOpenRemeasure(): void {
  if (openSettleTimer !== null) clearTimeout(openSettleTimer);
  openSettleTimer = null;
  if (!overlayEl || isPerformanceMode()) return;

  const el = overlayEl;
  let settled = false;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    if (openSettleTimer !== null) clearTimeout(openSettleTimer);
    openSettleTimer = null;
    el.removeEventListener('transitionend', onEnd);
    if (!isLyricStageOpen()) return;
    lineMetrics.clear();
    refreshClockPivot();
    const timeMs = (Number(audio.currentTime) || 0) * 1000;
    if (currentMode === 'clock') {
      updateClockModeFrame(timeMs, performance.now(), { immediate: true });
    } else {
      lastWindowCenter = -9999;
      updateLadderWindow(timeMs, { immediate: true });
    }
  };
  const onEnd = (e: TransitionEvent): void => {
    if (e.target === el && e.propertyName === 'transform') finish();
  };
  el.addEventListener('transitionend', onEnd);
  openSettleTimer = setTimeout(finish, 320);
}

export function openLyricStage(): void {
  if (state.isMiniMode) return;
  if (!cacheElements() || !overlayEl) return;

  if (closeCleanupTimer !== null) clearTimeout(closeCleanupTimer);
  closeCleanupTimer = null;

  if (playlistDrawer) playlistDrawer.classList.remove('open');
  if (playlistsDrawer) playlistsDrawer.classList.remove('open');
  if (helpOverlayEl) helpOverlayEl.classList.remove('open');
  closeAlbums();
  closeOnlineExplore();
  closeSettings();
  closeStats();

  applyModeUi(currentMode);
  overlayEl.classList.add('open');
  overlayEl.setAttribute('aria-hidden', 'false');
  document.body.classList.add('lyric-stage-open');

  refreshClockPivot();
  stageAudioClock.reset((Number(audio.currentTime) || 0) * 1000);
  syncSongMeta();
  syncLyricsSource();
  updateAstrolabeHands(Number(audio.currentTime) || 0, { force: true });
  startLoop();
  scheduleOpenRemeasure();
}

export function closeLyricStage(): void {
  if (!overlayEl || !overlayEl.classList.contains('open')) return;

  stopLoop();
  clearBrowseMode();
  if (openSettleTimer !== null) clearTimeout(openSettleTimer);
  openSettleTimer = null;

  overlayEl.classList.remove('open');
  overlayEl.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('lyric-stage-open');

  if (closeCleanupTimer !== null) clearTimeout(closeCleanupTimer);
  closeCleanupTimer = setTimeout(() => {
    closeCleanupTimer = null;
    if (isLyricStageOpen()) return;
    clearLinePool();
    if (staticWrapEl) staticWrapEl.replaceChildren();
    lastRenderedLyricsRef = null;
  }, 300);
}

export function toggleLyricStage(): void {
  if (isLyricStageOpen()) closeLyricStage();
  else openLyricStage();
}

function isInteractiveFocus(el: Element | null): boolean {
  if (!el || el === document.body || el === document.documentElement) return false;
  return Boolean(
    el.matches?.('button, a, input, select, textarea, [tabindex]:not([tabindex="-1"])')
  );
}

export function handleLyricStageKeydown(e: KeyboardEvent): boolean {
  if (!isLyricStageOpen()) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;

  if (e.code === 'Tab') {
    if (e.shiftKey || isInteractiveFocus(document.activeElement)) return false;
    e.preventDefault();
    setMode(currentMode === 'ladder' ? 'clock' : 'ladder');
    return true;
  }

  if (e.key === '1') {
    e.preventDefault();
    setMode('ladder');
    return true;
  }
  if (e.key === '2') {
    e.preventDefault();
    setMode('clock');
    return true;
  }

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

export function bindLyricStageEvents(): void {
  if (eventsBound) return;
  if (!cacheElements() || !overlayEl) return;
  eventsBound = true;

  applyModeUi(currentMode);
  modeTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      setMode(btn.dataset.mode);
    });
  });

  overlayEl.addEventListener(
    'wheel',
    (e: WheelEvent) => {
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
    stageAudioClock.reset((Number(audio.currentTime) || 0) * 1000);
    syncSongMeta();
    syncLyricsSource();
    updateAstrolabeHands(Number(audio.currentTime) || 0, { force: true });
    startLoop();
  });

  window.addEventListener('dreamisle:lyrics-updated', () => {
    if (!isLyricStageOpen()) return;
    syncLyricsSource();
    startLoop();
  });

  window.addEventListener('dreamisle:language-changed', () => {
    if (!isLyricStageOpen()) return;
    syncSongMeta();
    if (browseTargetIndex !== null && browsePillEl && browsePillEl.classList.contains('visible')) {
      const lines = state.currentLyrics || [];
      browsePillEl.textContent = t('lyricStage.browseHint', {
        cur: browseTargetIndex + 1,
        total: lines.length,
      });
    }
    if ((state.currentLyrics || []).length === 0) {
      updateEmptyNote();
    }
  });

  audio.addEventListener('play', () => {
    if (!isLyricStageOpen()) return;
    stageAudioClock.reset((Number(audio.currentTime) || 0) * 1000);
    startLoop();
  });

  audio.addEventListener('pause', () => {
    if (!isLyricStageOpen()) return;
    const timeSec = Number(audio.currentTime) || 0;
    stageAudioClock.reset(timeSec * 1000);
    if (currentMode === 'clock') {
      updateClockModeFrame(timeSec * 1000, performance.now());
      updateAstrolabeHands(timeSec);
    } else {
      updateLadderWindow(timeSec * 1000);
      stopLoop();
    }
  });

  audio.addEventListener('seeked', () => {
    if (!isLyricStageOpen()) return;
    clearBrowseMode();
    const timeSec = Number(audio.currentTime) || 0;
    stageAudioClock.reset(timeSec * 1000);
    if (currentMode === 'clock') {
      updateClockModeFrame(timeSec * 1000, performance.now());
      updateAstrolabeHands(timeSec, { force: true });
    } else {
      updateLadderWindow(timeSec * 1000);
    }
    startLoop();
  });

  audio.addEventListener('ratechange', () => {
    stageAudioClock.reset((Number(audio.currentTime) || 0) * 1000);
  });

  document.addEventListener('visibilitychange', () => {
    if (!isLyricStageOpen()) return;
    if (document.hidden) {
      stopLoop();
    } else {
      const timeSec = Number(audio.currentTime) || 0;
      stageAudioClock.reset(timeSec * 1000);
      if (currentMode === 'clock') {
        updateClockModeFrame(timeSec * 1000, performance.now(), { immediate: true });
        updateAstrolabeHands(timeSec, { force: true });
      } else {
        updateLadderWindow(timeSec * 1000, { immediate: true });
      }
      startLoop();
    }
  });

  window.addEventListener('resize', handleResize);
}
