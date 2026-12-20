import { app, BrowserWindow, nativeTheme, screen, type Rectangle } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { store } from './store.js';
import { hardenWebContents } from './security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_WIDTH = 1200;
const DEFAULT_HEIGHT = 760;
const MIN_WIDTH = 800;
const MIN_HEIGHT = 600;
const WINDOW_BOUNDS_KEY = 'mainWindowBounds';
const BOUNDS_SAVE_DELAY_MS = 500;
const skipTray = process.argv.includes('--no-tray');

interface SavedWindowBounds extends Rectangle {
  maximized: boolean;
}

export interface CreateWindowOptions {
  onFirstShow?: () => void;
}

let mainWindow: BrowserWindow | null = null;

// 窗口状态追踪
let isMiniMode = false;
let normalBounds: Rectangle | null = null;
let wasMaximized = false;
let boundsSaveTimer: ReturnType<typeof setTimeout> | null = null;

export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

// 保存的窗口位置可能来自已拔掉的显示器或已改变的分辨率。
// 只要左上角还能落在某个显示器工作区内（允许一点负偏移，便于把窗口拖回来），就恢复。
function resolveSavedBounds(saved: unknown): SavedWindowBounds | null {
  if (!saved || typeof saved !== 'object') return null;
  const raw = saved as Record<string, unknown>;
  if (
    !(['x', 'y', 'width', 'height'] as const).every(
      (key) => typeof raw[key] === 'number' && Number.isFinite(raw[key])
    )
  ) {
    return null;
  }
  const x = raw.x as number;
  const y = raw.y as number;
  const rawWidth = raw.width as number;
  const rawHeight = raw.height as number;
  if (rawWidth <= 0 || rawHeight <= 0) {
    return null;
  }

  const display = screen.getAllDisplays().find(({ workArea }) => {
    return (
      x >= workArea.x - 80 &&
      x < workArea.x + workArea.width - 80 &&
      y >= workArea.y - 10 &&
      y < workArea.y + workArea.height - 40
    );
  });
  if (!display) return null;

  // 窗口比当前显示器还大时收窄，并把窗口整体夹回工作区，
  // 同时保证不低于最小窗口尺寸，避免恢复出一个上下/左右都够不着或过小的窗口。
  const { workArea } = display;
  const minWidth = Math.min(MIN_WIDTH, workArea.width);
  const minHeight = Math.min(MIN_HEIGHT, workArea.height);
  const width = Math.min(Math.max(minWidth, Math.round(rawWidth)), workArea.width);
  const height = Math.min(Math.max(minHeight, Math.round(rawHeight)), workArea.height);
  return {
    x: Math.min(Math.max(Math.round(x), workArea.x), workArea.x + workArea.width - width),
    y: Math.min(Math.max(Math.round(y), workArea.y), workArea.y + workArea.height - height),
    width,
    height,
    maximized: raw.maximized === true,
  };
}

function persistBounds(bounds: Rectangle, maximized: boolean): void {
  try {
    store.set(WINDOW_BOUNDS_KEY, {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
      maximized: !!maximized,
    });
  } catch (error: unknown) {
    // 配置不可写时不能挡住关窗/退出
    console.warn('[Dreamisle] failed to save the window bounds', error);
  }
}

// 小窗与全屏模式的尺寸不是用户对普通窗口的期望，不能覆盖普通模式的记忆。
function saveBoundsNow(): void {
  if (!mainWindow || mainWindow.isDestroyed() || isMiniMode || mainWindow.isFullScreen()) return;
  persistBounds(mainWindow.getNormalBounds(), mainWindow.isMaximized());
}

function scheduleBoundsSave(): void {
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(() => {
    boundsSaveTimer = null;
    saveBoundsNow();
  }, BOUNDS_SAVE_DELAY_MS);
}

// 退出前把防抖中的最后一次改动落盘
export function flushWindowBounds(): void {
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = null;
  saveBoundsNow();
}

export function createWindow({ onFirstShow }: CreateWindowOptions = {}): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }

  // 窗口重置时清空状态
  isMiniMode = false;
  normalBounds = null;
  wasMaximized = false;

  const savedBounds = resolveSavedBounds(store.get(WINDOW_BOUNDS_KEY));
  // 默认窗口比旧版更高；小屏（如 768p）按工作区宽高收敛，避免超出屏幕
  const { workArea } = screen.getPrimaryDisplay();
  const minW = Math.min(MIN_WIDTH, workArea.width);
  const minH = Math.min(MIN_HEIGHT, workArea.height);
  const defaultWidth = Math.min(DEFAULT_WIDTH, Math.max(minW, workArea.width - 40));
  const defaultHeight = Math.min(DEFAULT_HEIGHT, Math.max(minH, workArea.height - 40));
  // 底色与 tokens.css 的 --base 对齐，避免浅色主题下首帧闪纯黑
  const backgroundColor = nativeTheme.shouldUseDarkColors ? '#301c34' : '#f3eef6';

  const win = new BrowserWindow({
    width: savedBounds ? savedBounds.width : defaultWidth,
    height: savedBounds ? savedBounds.height : defaultHeight,
    ...(savedBounds ? { x: savedBounds.x, y: savedBounds.y } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    titleBarStyle: 'hidden', // 隐藏默认系统标题栏；macOS 上保留红黄绿按钮
    backgroundColor,
    icon: path.join(
      __dirname,
      process.platform === 'win32' ? '../assets/app_icon.ico' : '../assets/icon_256x256.png'
    ),
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;

  const mainHtmlPath = path.join(__dirname, '../renderer/index.html');
  hardenWebContents(win.webContents, mainHtmlPath);

  let revealed = false;
  let revealFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  const revealWindow = (): void => {
    if (revealed || !mainWindow || mainWindow.isDestroyed()) return;
    revealed = true;
    if (revealFallbackTimer) clearTimeout(revealFallbackTimer);
    revealFallbackTimer = null;

    // 首次显示前再还原最大化，避免 Windows 上 maximize() 提前把未渲染的黑窗口弹出来；
    // 窗口几何变更监听也在还原之后再挂，防止启动还原触发一次多余的 bounds 写盘。
    if (savedBounds?.maximized) mainWindow.maximize();
    mainWindow.show();

    mainWindow.on('resize', scheduleBoundsSave);
    mainWindow.on('move', scheduleBoundsSave);
    mainWindow.on('maximize', scheduleBoundsSave);
    mainWindow.on('unmaximize', scheduleBoundsSave);

    if (typeof onFirstShow === 'function') onFirstShow();
  };

  win.once('ready-to-show', revealWindow);
  // 极端 GPU 驱动下若 ready-to-show 迟迟未到，1.5s 后兜底显示窗口
  revealFallbackTimer = setTimeout(revealWindow, 1500);

  win.loadFile(mainHtmlPath).catch((err: unknown) => {
    console.error('[Dreamisle] failed to load main window:', err);
  });

  win.on('close', (event) => {
    if (!app.isQuitting) {
      // 关窗只是隐藏到托盘，这里先把最后一次尺寸/位置落盘
      flushWindowBounds();
      // 非 macOS 且启用 --no-tray 时没有托盘可唤回，允许正常关窗退出
      if (skipTray && process.platform !== 'darwin') {
        return true;
      }
      event.preventDefault();
      // macOS 全屏态直接 hide 会留下黑屏空间，先退出全屏再隐藏
      if (process.platform === 'darwin' && mainWindow && mainWindow.isFullScreen()) {
        mainWindow.once('leave-full-screen', () => {
          if (mainWindow && !mainWindow.isDestroyed() && !app.isQuitting) {
            mainWindow.hide();
          }
        });
        mainWindow.setFullScreen(false);
        return false;
      }
      mainWindow?.hide();
      return false;
    }
    return true;
  });

  win.on('show', () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('window-visibility-changed', true);
    }
  });
  win.on('hide', () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('window-visibility-changed', false);
    }
  });
  win.on('enter-full-screen', () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('window-fullscreen-changed', true);
    }
  });
  win.on('leave-full-screen', () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('window-fullscreen-changed', false);
    }
  });
  win.on('closed', () => {
    if (revealFallbackTimer) clearTimeout(revealFallbackTimer);
    revealFallbackTimer = null;
    if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
    mainWindow = null;
  });

  return win;
}

// 小窗模式切换：置顶 + 固定尺寸 + 通知前端（全屏态下先退出全屏再进入小窗）
export function toggleMiniMode(): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (!isMiniMode && mainWindow.isFullScreen()) {
    if (process.platform === 'darwin') {
      mainWindow.once('leave-full-screen', () => {
        if (mainWindow && !mainWindow.isDestroyed() && !isMiniMode) toggleMiniMode();
      });
      mainWindow.setFullScreen(false);
      return false;
    }
    mainWindow.setFullScreen(false);
  }
  isMiniMode = !isMiniMode;

  if (isMiniMode) {
    // 记录原本的窗口状态
    wasMaximized = mainWindow.isMaximized();
    if (wasMaximized) {
      mainWindow.unmaximize();
    }
    normalBounds = mainWindow.getNormalBounds();
    // 小窗模式不写入 bounds 记忆；进入前先把普通模式的尺寸/位置落盘。
    if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
    persistBounds(normalBounds, wasMaximized);

    // 先清除原有尺寸限制
    mainWindow.setMinimumSize(100, 100);
    mainWindow.setMaximumSize(9999, 9999);

    // 启用置顶、缩放锁定和尺寸修改
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    mainWindow.setSize(300, 340);
    mainWindow.setResizable(false);

    // 通知前端进入小窗模式
    if (!mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('window-mode-changed', 'mini');
    }
  } else {
    // 退出小窗置顶
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setResizable(true);

    // 重新设回原有的普通模式尺寸限制
    mainWindow.setMinimumSize(MIN_WIDTH, MIN_HEIGHT);
    mainWindow.setMaximumSize(9999, 9999);

    // 还原普通模式大小及位置
    if (wasMaximized) {
      mainWindow.maximize();
    } else if (normalBounds) {
      mainWindow.setBounds(normalBounds);
    } else {
      mainWindow.setSize(DEFAULT_WIDTH, DEFAULT_HEIGHT);
    }
    // 刚调用 maximize/setBounds 时部分平台的状态还没同步，按进入小窗前
    // 记下的普通尺寸直接落盘，避免把 maximized 记错。
    if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
    if (normalBounds) persistBounds(normalBounds, wasMaximized);
    else saveBoundsNow();

    // 通知前端返回普通模式
    if (!mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('window-mode-changed', 'normal');
    }
  }

  // macOS 小窗没有自绘标题栏，隐藏红黄绿按钮，避免压在封面上；退出小窗再显示。
  if (process.platform === 'darwin' && mainWindow.setWindowButtonVisibility) {
    mainWindow.setWindowButtonVisibility(!isMiniMode);
  }

  return isMiniMode;
}

export function minimizeWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
}

export function maximizeWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isFullScreen()) {
    mainWindow.setFullScreen(false);
    return;
  }
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow.maximize();
  }
}

export function isFullscreen(): boolean {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen());
}

export function setFullscreen(enabled: unknown): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const next = Boolean(enabled);
  if (next) {
    // 小窗模式下开启全屏：先退出小窗恢复普通尺寸与可调整属性，避免全屏窗口被锁定在 300×340；
    // 退出小窗已持久化原始 normalBounds/wasMaximized，不再立即调用 flushWindowBounds 覆盖。
    if (isMiniMode) {
      toggleMiniMode();
    } else {
      flushWindowBounds();
    }
  }
  if (mainWindow.isFullScreen() !== next) {
    mainWindow.setFullScreen(next);
  }
  return next;
}

export function toggleFullscreen(): boolean {
  return setFullscreen(!isFullscreen());
}

export function closeWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
}
