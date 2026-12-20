// Windows 自定义托盘右键浮层菜单控制器：
// 替代 Electron/Win32 默认的旧式白底右键菜单，提供与 Dreamisle 同源的浅/深主题圆角卡片、
// 顶部迷你「正在播放」封面与切歌控制、以及桌面歌词 / 任务栏歌词实时开关。
// 仅在首次右键时懒创建无边框透明窗口，零冷启动开销。
import {
  app,
  BrowserWindow,
  ipcMain,
  nativeTheme,
  screen,
  type IpcMainEvent,
  type Point,
  type Rectangle,
} from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { t } from '../shared/i18n.js';
import type { Language, ThemeMode } from '../shared/types.js';
import { hardenWebContents } from './security.js';
import { getMainWindow } from './window.js';
import { getLanguage, getMusicFolders, getThemeMode } from './store.js';
import { readCoverThumbnail, type SongMetaInput } from './music-library.js';
import { isLyricsWindowVisible, toggleDesktopLyrics } from '../lyrics/lyrics-window.js';
import { isTaskbarLyricsEnabled, setTaskbarLyricsEnabled } from '../taskbar/taskbar-lyrics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TRAY_MENU_HTML_PATH = path.join(__dirname, '../tray/tray-menu.html');
const TRAY_MENU_PRELOAD_PATH = path.join(__dirname, '../preload/tray-menu-preload.js');
const EXPECTED_TRAY_MENU_PATH =
  process.platform === 'win32'
    ? path.resolve(TRAY_MENU_HTML_PATH).toLowerCase()
    : path.resolve(TRAY_MENU_HTML_PATH);

const SHADOW_PAD = 12;
const EDGE_GAP = 8;
const DEFAULT_CARD_WIDTH = 248;
const DEFAULT_CARD_HEIGHT = 276;
const BLUR_TOGGLE_DEBOUNCE_MS = 180;

interface PendingShow {
  seq: number;
  anchorBounds: Rectangle | null;
  anchorCursor: Point;
}

interface TrayTrackState {
  songPath: string | null;
  title: string;
  artist: string;
  album: string | null;
  duration: number | null;
  coverUrl: string | null;
  playing: boolean;
}

interface TrayMenuStatePayload {
  showSeq: number;
  themeMode: ThemeMode;
  lang: Language;
  labels: {
    playPause: string;
    play: string;
    pause: string;
    prev: string;
    next: string;
    desktopLyrics: string;
    taskbarLyrics: string;
    showWindow: string;
    hideWindow: string;
    quit: string;
    quitApp: string;
    idleTitle: string;
    idleSub: string;
  };
  track: {
    hasTrack: boolean;
    title: string;
    artist: string;
    coverUrl: string | null;
    playing: boolean;
  };
  desktopLyricsEnabled: boolean;
  taskbarLyricsEnabled: boolean;
  mainWindowVisible: boolean;
}

let menuWindow: BrowserWindow | null = null;
let windowLoaded = false;
let ipcBound = false;
let themeListenerBound = false;
let onReadyListener: ((event: IpcMainEvent, metrics: unknown) => void) | null = null;
let onActionListener: ((event: IpcMainEvent, action: unknown) => void) | null = null;
let onCloseListener: ((event: IpcMainEvent) => void) | null = null;
let onThemeUpdatedListener: (() => void) | null = null;
let showSeq = 0;
let pendingShow: PendingShow | null = null; // { seq, anchorBounds, anchorCursor }
let lastHiddenAt = 0;
let coverResolveToken = 0;

// 主进程侧轻量播放快照（直接复用现有歌词/封面同步链路，零额外轮询）
const trackState: TrayTrackState = {
  songPath: null,
  title: '',
  artist: '',
  album: null,
  duration: null,
  coverUrl: null,
  playing: false,
};

function normalizeFileUrlToPath(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'file:') return null;
    const resolved = path.resolve(fileURLToPath(parsed));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    return null;
  }
}

function isTrayMenuAlive(): boolean {
  return Boolean(menuWindow && !menuWindow.isDestroyed());
}

function isTrayMenuVisible(): boolean {
  return Boolean(menuWindow && !menuWindow.isDestroyed() && menuWindow.isVisible());
}

function isTrayMenuSender(event: IpcMainEvent | null | undefined): boolean {
  if (
    !menuWindow ||
    menuWindow.isDestroyed() ||
    menuWindow.webContents.isDestroyed() ||
    !event ||
    event.sender !== menuWindow.webContents
  ) {
    return false;
  }
  const frame = event.senderFrame;
  if (!frame || frame !== menuWindow.webContents.mainFrame) return false;
  return normalizeFileUrlToPath(frame.url) === EXPECTED_TRAY_MENU_PATH;
}

function sendToMainWindow(channel: string, ...args: unknown[]): void {
  const win = getMainWindow();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, ...args);
  }
}

function buildStatePayload(seq = showSeq): TrayMenuStatePayload {
  const mainWin = getMainWindow();
  const mainWindowVisible = Boolean(
    mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized()
  );

  return {
    showSeq: seq,
    themeMode: getThemeMode(),
    lang: getLanguage(),
    labels: {
      playPause: t('tray.playPause'),
      play: t('tray.play'),
      pause: t('tray.pause'),
      prev: t('tray.prev'),
      next: t('tray.next'),
      desktopLyrics: t('tray.desktopLyrics'),
      taskbarLyrics: t('tray.taskbarLyrics'),
      showWindow: t('tray.showWindow'),
      hideWindow: t('tray.hideWindow'),
      quit: t('tray.quit'),
      quitApp: t('tray.quitApp'),
      idleTitle: t('tray.idleTitle'),
      idleSub: t('tray.idleSub'),
    },
    track: {
      hasTrack: Boolean(trackState.songPath && trackState.title),
      title: trackState.title,
      artist: trackState.artist,
      coverUrl: trackState.coverUrl,
      playing: trackState.playing,
    },
    desktopLyricsEnabled: isLyricsWindowVisible(),
    taskbarLyricsEnabled: isTaskbarLyricsEnabled(),
    mainWindowVisible,
  };
}

function sendState(seq = showSeq): void {
  if (!menuWindow || menuWindow.isDestroyed() || !windowLoaded || menuWindow.webContents.isDestroyed()) {
    return;
  }
  try {
    menuWindow.webContents.send('tray-menu:state', buildStatePayload(seq));
  } catch {}
}

function computeMenuBounds(
  cardWidth: number | undefined,
  cardHeight: number | undefined,
  anchorBounds: Rectangle | null,
  anchorCursor: Point | null
): Rectangle {
  const cardW = Math.max(
    200,
    Math.min(340, Math.round(cardWidth ?? Number.NaN) || DEFAULT_CARD_WIDTH)
  );
  const cardH = Math.max(
    150,
    Math.min(520, Math.round(cardHeight ?? Number.NaN) || DEFAULT_CARD_HEIGHT)
  );
  const winW = cardW + SHADOW_PAD * 2;
  const winH = cardH + SHADOW_PAD * 2;

  const cursor = anchorCursor || screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const wa = display.workArea;
  const db = display.bounds;

  // Win11 折叠托盘溢出处 anchorBounds 可能为 0 或偏移较远，此时退回精确光标坐标
  const useTrayRect = Boolean(
    anchorBounds &&
      anchorBounds.width > 0 &&
      anchorBounds.height > 0 &&
      Math.abs(cursor.x - (anchorBounds.x + anchorBounds.width / 2)) < 90 &&
      Math.abs(cursor.y - (anchorBounds.y + anchorBounds.height / 2)) < 90
  );

  const ax = useTrayRect && anchorBounds ? anchorBounds.x + anchorBounds.width / 2 : cursor.x;
  const ayTop = useTrayRect && anchorBounds ? anchorBounds.y : cursor.y;
  const ayBottom = useTrayRect && anchorBounds ? anchorBounds.y + anchorBounds.height : cursor.y;

  const minCardX = wa.x + EDGE_GAP;
  const maxCardX = Math.max(minCardX, wa.x + wa.width - cardW - EDGE_GAP);
  const cardX = Math.min(maxCardX, Math.max(minCardX, Math.round(ax - cardW / 2)));

  const minCardY = wa.y + EDGE_GAP;
  const maxCardY = Math.max(minCardY, wa.y + wa.height - cardH - EDGE_GAP);
  const openAbove = cursor.y >= db.y + db.height / 2;
  const rawCardY = openAbove
    ? Math.min(ayTop - cardH - 6, maxCardY)
    : Math.max(ayBottom + 6, minCardY);
  const cardY = Math.min(maxCardY, Math.max(minCardY, Math.round(rawCardY)));

  return {
    x: cardX - SHADOW_PAD,
    y: cardY - SHADOW_PAD,
    width: winW,
    height: winH,
  };
}

function handleAction(action: string): void {
  const mainWin = getMainWindow();

  switch (action) {
    case 'play-pause':
      sendToMainWindow('tray-play-pause');
      if (trackState.songPath) {
        trackState.playing = !trackState.playing;
        sendState(showSeq);
      }
      break;

    case 'prev':
      sendToMainWindow('tray-prev');
      break;

    case 'next':
      sendToMainWindow('tray-next');
      break;

    case 'toggle-desktop-lyrics': {
      const next = toggleDesktopLyrics();
      sendToMainWindow('desktop-lyrics:changed', Boolean(next));
      sendState(showSeq);
      break;
    }

    case 'toggle-taskbar-lyrics': {
      const next = setTaskbarLyricsEnabled(!isTaskbarLyricsEnabled());
      sendToMainWindow('taskbar-lyrics:changed', Boolean(next));
      sendState(showSeq);
      break;
    }

    case 'toggle-window':
      hideWindowsTrayMenu();
      if (mainWin && !mainWin.isDestroyed()) {
        if (mainWin.isVisible() && !mainWin.isMinimized()) {
          mainWin.hide();
        } else {
          if (process.platform === 'darwin') app.show();
          if (mainWin.isMinimized()) mainWin.restore();
          mainWin.show();
          mainWin.focus();
        }
      }
      break;

    case 'quit':
      hideWindowsTrayMenu();
      app.isQuitting = true;
      app.quit();
      break;

    default:
      break;
  }
}

function bindIpcOnce(): void {
  if (ipcBound) return;
  ipcBound = true;

  onReadyListener = (event, rawMetrics) => {
    if (!isTrayMenuSender(event) || !menuWindow || menuWindow.isDestroyed()) return;
    const metrics =
      rawMetrics && typeof rawMetrics === 'object'
        ? (rawMetrics as Record<string, unknown>)
        : null;
    if (!pendingShow || metrics?.showSeq !== pendingShow.seq) return;
    const req = pendingShow;
    pendingShow = null;

    const bounds = computeMenuBounds(
      typeof metrics?.width === 'number' ? metrics.width : undefined,
      typeof metrics?.height === 'number' ? metrics.height : undefined,
      req.anchorBounds,
      req.anchorCursor
    );
    menuWindow.setBounds(bounds, false);
    menuWindow.setAlwaysOnTop(true, 'pop-up-menu');
    menuWindow.show();
    menuWindow.focus();
    if (!menuWindow.webContents.isDestroyed()) {
      try {
        menuWindow.webContents.send('tray-menu:shown', req.seq);
      } catch {}
    }
  };

  onActionListener = (event, action) => {
    if (!isTrayMenuSender(event)) return;
    if (typeof action === 'string') handleAction(action);
  };

  onCloseListener = (event) => {
    if (!isTrayMenuSender(event)) return;
    hideWindowsTrayMenu();
  };

  ipcMain.on('tray-menu:ready', onReadyListener);
  ipcMain.on('tray-menu:action', onActionListener);
  ipcMain.on('tray-menu:close', onCloseListener);
}

function bindThemeListenerOnce(): void {
  if (themeListenerBound) return;
  themeListenerBound = true;
  onThemeUpdatedListener = () => {
    if (isTrayMenuVisible()) sendState(showSeq);
  };
  nativeTheme.on('updated', onThemeUpdatedListener);
}

function ensureCoverForCurrentTrack(): void {
  const songPath = trackState.songPath;
  if (!songPath || trackState.coverUrl) return;
  const token = ++coverResolveToken;
  const songMeta: SongMetaInput | null = trackState.title
    ? {
        title: trackState.title,
        artist: trackState.artist || '',
        album: trackState.album || null,
        duration: trackState.duration,
      }
    : null;

  readCoverThumbnail(songPath, getMusicFolders(), 96, songMeta)
    .then((url) => {
      if (token !== coverResolveToken || trackState.songPath !== songPath) return;
      if (typeof url === 'string' && url.length > 0) {
        trackState.coverUrl = url;
        if (isTrayMenuVisible()) sendState(showSeq);
      }
    })
    .catch(() => {});
}

function ensureMenuWindow(): BrowserWindow {
  if (menuWindow && !menuWindow.isDestroyed()) return menuWindow;
  bindIpcOnce();
  bindThemeListenerOnce();

  windowLoaded = false;
  const win = new BrowserWindow({
    width: DEFAULT_CARD_WIDTH + SHADOW_PAD * 2,
    height: DEFAULT_CARD_HEIGHT + SHADOW_PAD * 2,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: true,
    webPreferences: {
      preload: TRAY_MENU_PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  menuWindow = win;

  hardenWebContents(win.webContents, TRAY_MENU_HTML_PATH);
  win.setAlwaysOnTop(true, 'pop-up-menu');

  win.on('blur', () => {
    hideWindowsTrayMenu();
  });

  win.on('closed', () => {
    menuWindow = null;
    windowLoaded = false;
    pendingShow = null;
  });

  win.webContents.once('did-finish-load', () => {
    windowLoaded = true;
    if (pendingShow && isTrayMenuAlive()) {
      sendState(pendingShow.seq);
    }
  });

  win.webContents.on('render-process-gone', () => {
    windowLoaded = false;
    pendingShow = null;
    if (menuWindow && !menuWindow.isDestroyed()) {
      menuWindow.destroy();
    }
    menuWindow = null;
  });

  win.loadFile(TRAY_MENU_HTML_PATH).catch((err: unknown) => {
    windowLoaded = false;
    pendingShow = null;
    console.warn('[Dreamisle] failed to load tray menu window', err);
  });
  return win;
}

export function hideWindowsTrayMenu(): void {
  pendingShow = null;
  if (!menuWindow || menuWindow.isDestroyed()) return;
  if (menuWindow.isVisible()) {
    lastHiddenAt = Date.now();
    menuWindow.hide();
  }
}

export function toggleWindowsTrayMenu(anchorBounds: Rectangle | null = null): void {
  if (process.platform !== 'win32' || app.isQuitting) return;

  if (isTrayMenuVisible()) {
    hideWindowsTrayMenu();
    return;
  }
  // 右键托盘图标时 Windows 会先触发 blur 隐藏窗口再派发 right-click；短时间内忽略重开以实现平滑收起
  if (Date.now() - lastHiddenAt < BLUR_TOGGLE_DEBOUNCE_MS) return;

  const anchorCursor = screen.getCursorScreenPoint();
  const seq = ++showSeq;
  pendingShow = { seq, anchorBounds, anchorCursor };

  ensureMenuWindow();
  ensureCoverForCurrentTrack();
  if (windowLoaded) {
    sendState(seq);
  }
}

export function refreshWindowsTrayMenu(): void {
  if (isTrayMenuVisible()) {
    sendState(showSeq);
  }
}

export function updateTrayTrackDocument(doc: unknown): void {
  if (!doc || typeof doc !== 'object') {
    trackState.songPath = null;
    trackState.title = '';
    trackState.artist = '';
    trackState.album = null;
    trackState.duration = null;
    trackState.coverUrl = null;
    if (isTrayMenuVisible()) sendState(showSeq);
    return;
  }
  const src = doc as Record<string, unknown>;
  const nextPath = typeof src.songPath === 'string' ? src.songPath : null;
  if (nextPath !== trackState.songPath) {
    trackState.coverUrl = null;
    coverResolveToken++;
  }
  trackState.songPath = nextPath;
  trackState.title = typeof src.title === 'string' ? src.title : '';
  trackState.artist = typeof src.artist === 'string' ? src.artist : '';
  trackState.album = typeof src.album === 'string' ? src.album : null;
  trackState.duration =
    typeof src.duration === 'number' && Number.isFinite(src.duration) ? src.duration : null;

  if (isTrayMenuVisible()) {
    ensureCoverForCurrentTrack();
    sendState(showSeq);
  }
}

export function updateTrayPlayback(playback: unknown): void {
  if (!playback || typeof playback !== 'object') return;
  const src = playback as Record<string, unknown>;
  const nextPlaying = Boolean(src.playing);
  if (nextPlaying === trackState.playing) return;
  trackState.playing = nextPlaying;
  if (isTrayMenuVisible()) sendState(showSeq);
}

export function updateTrayTrackCover(songPath: unknown, coverUrl: unknown): void {
  if (typeof songPath !== 'string' || !songPath || typeof coverUrl !== 'string' || !coverUrl) return;
  if (trackState.songPath && trackState.songPath !== songPath) return;
  if (!trackState.songPath) trackState.songPath = songPath;
  if (trackState.coverUrl === coverUrl) return;
  trackState.coverUrl = coverUrl;
  if (isTrayMenuVisible()) sendState(showSeq);
}

export function getTrayMenuWindowForTest(): BrowserWindow | null {
  return menuWindow && !menuWindow.isDestroyed() ? menuWindow : null;
}

export function disposeWindowsTrayMenu(): void {
  pendingShow = null;
  coverResolveToken++;
  if (ipcBound) {
    if (onReadyListener) ipcMain.removeListener('tray-menu:ready', onReadyListener);
    if (onActionListener) ipcMain.removeListener('tray-menu:action', onActionListener);
    if (onCloseListener) ipcMain.removeListener('tray-menu:close', onCloseListener);
    onReadyListener = null;
    onActionListener = null;
    onCloseListener = null;
    ipcBound = false;
  }
  if (themeListenerBound) {
    if (onThemeUpdatedListener) nativeTheme.removeListener('updated', onThemeUpdatedListener);
    onThemeUpdatedListener = null;
    themeListenerBound = false;
  }
  if (menuWindow && !menuWindow.isDestroyed()) {
    menuWindow.destroy();
    menuWindow = null;
  }
  windowLoaded = false;
}
