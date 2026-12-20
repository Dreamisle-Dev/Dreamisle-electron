import { BrowserWindow, globalShortcut, screen } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { store, getDesktopLyricsClickThrough, getPerformanceMode } from '../main/store.js';
import { hardenWebContents } from '../main/security.js';
import { getMainWindow } from '../main/window.js';
import type {
  DesktopLyricsLines,
  Language,
  LyricsStyle,
  LyricWordItem,
} from '../shared/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const WINDOW_WIDTH = 760;
const WINDOW_HEIGHT = 72;
const WINDOW_HEIGHT_DOUBLE = 112; // 双行歌词（当前行 + 下一行）
const BOTTOM_MARGIN = 80; // 默认位置距任务栏上方的间距
// macOS 使用 Cmd+Option+L；其他平台保持 Ctrl+Alt+L。
const LYRICS_HOTKEY = process.platform === 'darwin' ? 'Command+Alt+L' : 'Control+Alt+L';

interface DesktopLyricsBounds {
  x: number;
  y: number;
  height?: number;
}

let lyricsWindow: BrowserWindow | null = null;
let lastText = '';
let lastSecondText = '';
let lastWords: LyricWordItem[] | null = null;
let lastSongPath: string | null = null;
let lastPlayback: Record<string, unknown> | null = null;
let lines: DesktopLyricsLines = 1; // 1 = 单行，2 = 双行
let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null;
let blurTimer: ReturnType<typeof setTimeout> | null = null;

function windowHeight(): number {
  return lines === 2 ? WINDOW_HEIGHT_DOUBLE : WINDOW_HEIGHT;
}

function sendToLyricsWindow(channel: string, payload: unknown): void {
  if (!lyricsWindow || lyricsWindow.isDestroyed()) return;
  try {
    lyricsWindow.webContents.send(channel, payload);
  } catch {
    // 渲染进程刚崩溃时 webContents 可能已不可用；崩溃处理会负责销毁重建
  }
}

function sendStyle(): void {
  if (isLyricsWindowVisible()) {
    sendToLyricsWindow('lyrics:style', {
      ...lastStyle,
      lines,
      performance: getPerformanceMode(),
    });
  }
}

// 性能模式切换时重发样式：桌面歌词窗是独立渲染进程，不会跟着主窗口的 body 类走
export function refreshLyricsStyle(): void {
  sendStyle();
}

export function isLyricsWindowVisible(): boolean {
  return lyricsWindow !== null && !lyricsWindow.isDestroyed();
}

// 设置页切换鼠标穿透时立即作用到已经打开的悬浮窗
export function setLyricsClickThrough(enabled: unknown): void {
  if (lyricsWindow && !lyricsWindow.isDestroyed()) {
    lyricsWindow.setIgnoreMouseEvents(!!enabled);
  }
}

function sanitizeWords(rawWords: unknown): LyricWordItem[] | null {
  if (!Array.isArray(rawWords) || rawWords.length === 0) return null;
  const cleaned: LyricWordItem[] = [];
  for (const w of rawWords) {
    if (!w || typeof w !== 'object') continue;
    const item = w as Record<string, unknown>;
    if (typeof item.text !== 'string') continue;
    const time = Number(item.time);
    const endTime = Number(item.endTime);
    if (!Number.isFinite(time)) continue;
    const safeTime = Math.max(0, time);
    cleaned.push({
      time: safeTime,
      endTime: Number.isFinite(endTime) ? Math.max(safeTime, endTime) : safeTime,
      text: item.text,
    });
  }
  return cleaned.length > 0 ? cleaned : null;
}

export function setLyricsContent(
  text: unknown,
  secondText: unknown = '',
  words: unknown = null,
  songPath: unknown = null
): void {
  lastText = typeof text === 'string' ? text : '';
  lastSecondText = typeof secondText === 'string' ? secondText : '';
  lastWords = sanitizeWords(words);
  lastSongPath = typeof songPath === 'string' ? songPath : null;
  if (isLyricsWindowVisible()) {
    sendToLyricsWindow('lyrics:text', {
      text: lastText,
      secondText: lastSecondText,
      words: lastWords,
      songPath: lastSongPath,
    });
  }
}

export function setDesktopLyricsPlayback(playback: unknown): void {
  lastPlayback =
    playback && typeof playback === 'object' ? (playback as Record<string, unknown>) : null;
  if (isLyricsWindowVisible()) {
    sendToLyricsWindow('lyrics:playback', lastPlayback);
  }
}

let lastStyle: LyricsStyle = { bgOpacity: 45, textOpacity: 100, textColor: '#ffffff', fontFamily: '' };
let lastLang: Language = 'zh-CN';

export function setLyricsStyle(style: Partial<LyricsStyle> | null | undefined): void {
  lastStyle = { ...lastStyle, ...(style || {}) };
  sendStyle();
}

// 切换单/双行：保持窗口底边位置不变，避免歌词条向上跳；若贴顶展开则夹回工作区顶部
export function setLyricsLines(value: unknown): void {
  lines = value === 2 ? 2 : 1;
  if (!lyricsWindow || lyricsWindow.isDestroyed()) return;

  const [x, y] = lyricsWindow.getPosition();
  const [width, height] = lyricsWindow.getSize();
  const nextHeight = windowHeight();
  if (height !== nextHeight) {
    const display = screen.getDisplayNearestPoint({
      x: Math.round(x + width / 2),
      y: Math.round(y + height / 2),
    });
    const workArea = display?.workArea || screen.getPrimaryDisplay().workArea;
    const nextY = Math.max(workArea.y, y + height - nextHeight);
    lyricsWindow.setBounds({ x, y: nextY, width, height: nextHeight });
  }
  sendStyle();
}

export function setLyricsLang(lang: unknown): void {
  if (lang !== 'zh-CN' && lang !== 'en') return;
  lastLang = lang;
  if (isLyricsWindowVisible()) {
    sendToLyricsWindow('lyrics:lang', lang);
  }
}

// 默认位置：主显示器工作区底部居中，任务栏上方 80px
function defaultBounds(): { x: number; y: number } {
  const { workArea } = screen.getPrimaryDisplay();
  return {
    x: Math.round(workArea.x + (workArea.width - WINDOW_WIDTH) / 2),
    y: Math.round(workArea.y + workArea.height - windowHeight() - BOTTOM_MARGIN),
  };
}

// 读取持久化位置；若不在任何显示器工作区内（显示器拔除等）则返回 null 走默认位置
function savedBounds(): DesktopLyricsBounds | null {
  const raw = store.get('desktopLyricsBounds');
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.x !== 'number' || typeof obj.y !== 'number') return null;
  if (!Number.isFinite(obj.x) || !Number.isFinite(obj.y)) return null;

  const saved: DesktopLyricsBounds = {
    x: obj.x,
    y: obj.y,
    ...(typeof obj.height === 'number' ? { height: obj.height } : {}),
  };

  const height =
    typeof saved.height === 'number' && Number.isFinite(saved.height) && saved.height > 0
      ? saved.height
      : windowHeight();
  const visible = screen.getAllDisplays().some((d) => {
    const { workArea } = d;
    return (
      saved.x >= workArea.x - 200 &&
      saved.x <= workArea.x + workArea.width - 100 &&
      saved.y >= workArea.y - Math.floor(height / 2) &&
      saved.y <= workArea.y + workArea.height - 50
    );
  });
  return visible ? saved : null;
}

function scheduleBoundsSave(): void {
  if (!lyricsWindow || lyricsWindow.isDestroyed()) return;
  const [x, y] = lyricsWindow.getPosition();
  const [, height] = lyricsWindow.getSize();
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(() => {
    store.set('desktopLyricsBounds', { x, y, height });
  }, 500); // 拖动期间防抖写入
}

function createLyricsWindow(): void {
  const saved = savedBounds();
  const height = windowHeight();
  // 底边对齐：旧版本保存的 bounds 没有 height 字段时按单行高度处理；单行切双行展开时夹回工作区顶部
  let bounds: { x: number; y: number };
  if (saved) {
    const savedHeight =
      typeof saved.height === 'number' && Number.isFinite(saved.height) && saved.height > 0
        ? saved.height
        : WINDOW_HEIGHT;
    const rawY = saved.y + savedHeight - height;
    const display = screen.getDisplayNearestPoint({
      x: Math.round(saved.x + WINDOW_WIDTH / 2),
      y: Math.round(saved.y + savedHeight / 2),
    });
    const workArea = display?.workArea || screen.getPrimaryDisplay().workArea;
    bounds = {
      x: saved.x,
      y: Math.max(workArea.y, rawY),
    };
  } else {
    bounds = defaultBounds();
  }

  const win = new BrowserWindow({
    width: WINDOW_WIDTH,
    height,
    x: bounds.x,
    y: bounds.y,
    frame: false,
    transparent: true,
    skipTaskbar: true,
    resizable: false,
    focusable: true, // 原生拖动需要可聚焦；点击抢焦点由下方 blur 回退处理
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/lyrics-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  lyricsWindow = win;

  const lyricsHtmlPath = path.join(__dirname, 'lyrics-window.html');
  hardenWebContents(win.webContents, lyricsHtmlPath);

  win.setAlwaysOnTop(true, 'screen-saver');
  // 默认让点击穿过歌词窗；要拖动时在设置里临时关闭
  win.setIgnoreMouseEvents(getDesktopLyricsClickThrough());

  // 记录最近一次窗口移动时间：原生拖动进行中不交还焦点，避免打断拖动
  let lastMoveAt = 0;

  // 点击悬浮窗会短暂激活窗口：用户已关闭鼠标穿透（显式解锁拖动）时不抢回焦点；
  // 穿透模式下延迟交还焦点，且一旦开始移动立即取消定时器。
  win.on('focus', () => {
    if (!getDesktopLyricsClickThrough()) return;
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (
        lyricsWindow &&
        !lyricsWindow.isDestroyed() &&
        getDesktopLyricsClickThrough() &&
        Date.now() - lastMoveAt > 300
      ) {
        lyricsWindow.blur();
      }
    }, 250);
  });

  win.loadFile(lyricsHtmlPath);

  // 渲染进程崩溃或页面加载失败时窗口会变成透明空白、还保持置顶；
  // 直接销毁并置空，用户可用热键/设置重新打开。不自动重建，避免崩溃循环。
  const handleWindowFailure = (reason: string): void => {
    console.warn('[Dreamisle] desktop lyrics window failed:', reason);
    if (!lyricsWindow || lyricsWindow.isDestroyed()) return;
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = null;
    lyricsWindow.destroy();
    lyricsWindow = null;
  };
  win.webContents.on('render-process-gone', (_event, details) => {
    handleWindowFailure(`renderer gone: ${details?.reason || 'unknown'}`);
  });
  win.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (isMainFrame) {
        handleWindowFailure(`load failed: ${errorCode} ${errorDescription || ''}`.trim());
      }
    }
  );

  win.webContents.on('did-finish-load', () => {
    sendToLyricsWindow('lyrics:lang', lastLang);
    sendStyle();
    sendToLyricsWindow('lyrics:text', {
      text: lastText,
      secondText: lastSecondText,
      words: lastWords,
      songPath: lastSongPath,
    });
    if (lastPlayback) {
      sendToLyricsWindow('lyrics:playback', lastPlayback);
    }
    if (lyricsWindow && !lyricsWindow.isDestroyed()) {
      lyricsWindow.showInactive(); // 显示但不获取焦点
    }
  });

  win.on('will-move', () => {
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = null;
    lastMoveAt = Date.now();
  });
  win.on('move', () => {
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = null;
    lastMoveAt = Date.now();
    scheduleBoundsSave();
  });
  win.on('closed', () => {
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = null;
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    lyricsWindow = null;
  });
}

function destroyLyricsWindow(): void {
  if (!lyricsWindow || lyricsWindow.isDestroyed()) return;
  const [x, y] = lyricsWindow.getPosition();
  const [, height] = lyricsWindow.getSize();
  store.set('desktopLyricsBounds', { x, y, height });
  if (blurTimer) clearTimeout(blurTimer);
  blurTimer = null;
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
  lyricsWindow.destroy();
  lyricsWindow = null;
}

export function toggleDesktopLyrics(): boolean {
  if (isLyricsWindowVisible()) {
    destroyLyricsWindow();
    return false;
  }
  createLyricsWindow();
  return true;
}

function toggleFromHotkey(): void {
  const next = toggleDesktopLyrics();
  const win = getMainWindow();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('desktop-lyrics:changed', next);
  }
}

export function registerLyricsHotkey(): void {
  const ok = globalShortcut.register(LYRICS_HOTKEY, toggleFromHotkey);
  if (!ok) {
    console.warn(`[Dreamisle] 全局快捷键 ${LYRICS_HOTKEY} 注册失败，桌面歌词功能不可用`);
  }
}

export function disposeLyrics(): void {
  if (blurTimer) clearTimeout(blurTimer);
  blurTimer = null;
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
  destroyLyricsWindow();
  globalShortcut.unregister(LYRICS_HOTKEY);
}
