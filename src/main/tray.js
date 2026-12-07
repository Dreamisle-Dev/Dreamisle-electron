import { app, Menu, Tray, nativeImage, screen } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { t } from '../shared/i18n.js';
import { getMainWindow } from './window.js';
import {
  disposeWindowsTrayMenu,
  hideWindowsTrayMenu,
  refreshWindowsTrayMenu,
  toggleWindowsTrayMenu,
} from './tray-menu-window.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let tray = null;
let lastWindowsTrayPx = 0;
let trayDisplayMetricsHandler = null;
let trayDisplayTopologyHandler = null;

// 菜单栏歌词（macOS）由 menubar-lyrics 模块注册；托盘只负责展示开关，
// 不反向 import 该模块，避免 menubar → tray 的循环依赖。
let menubarLyricsControls = null;

function isTrayAlive() {
  return Boolean(tray && !tray.isDestroyed());
}

function sendToMainWindow(channel, ...args) {
  const win = getMainWindow();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, ...args);
  }
}

export function registerMenubarLyricsControls(controls) {
  menubarLyricsControls = controls;
}

// 菜单栏歌词文字：Tray.setTitle 仅 macOS 支持；调用时机可能早于托盘创建，需要容错。
export function setTrayTitle(title) {
  if (process.platform !== 'darwin' || !isTrayAlive()) return;
  tray.setTitle(typeof title === 'string' ? title : '');
}

export function getTrayTitle() {
  if (process.platform !== 'darwin' || !isTrayAlive()) return '';
  return tray.getTitle();
}

function buildTrayMenuTemplate() {
  const template = [
    {
      label: t('tray.playPause'),
      click: () => {
        sendToMainWindow('tray-play-pause');
      },
    },
    {
      label: t('tray.next'),
      click: () => {
        sendToMainWindow('tray-next');
      },
    },
    {
      label: t('tray.prev'),
      click: () => {
        sendToMainWindow('tray-prev');
      },
    },
    { type: 'separator' },
  ];

  // macOS 菜单栏歌词：文字显示在托盘图标旁，菜单里放开关和快捷键提示。
  if (process.platform === 'darwin' && menubarLyricsControls) {
    template.push(
      {
        type: 'checkbox',
        label: t('tray.menubarLyrics'),
        checked: menubarLyricsControls.isEnabled(),
        click: (item) => {
          const next = menubarLyricsControls.setEnabled(item.checked);
          sendToMainWindow('menubar-lyrics:changed', Boolean(next));
          rebuildTrayMenu();
        },
      },
      {
        label: t('tray.menubarLyricsHotkey'),
        enabled: false,
      }
    );
  }

  template.push(
    {
      label: t('tray.showWindow'),
      click: () => {
        const win = getMainWindow();
        if (win && !win.isDestroyed()) {
          if (process.platform === 'darwin') app.show();
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
      },
    },
    { type: 'separator' },
    {
      label: t('tray.quit'),
      click: () => {
        app.isQuitting = true;
        app.quit();
      },
    }
  );

  return template;
}

export function rebuildTrayMenu() {
  if (!isTrayAlive()) return;
  tray.setToolTip(t('tray.tooltip'));
  if (process.platform === 'win32') {
    refreshWindowsTrayMenu();
    return;
  }
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate()));
}

// Windows 托盘通知区始终位于主显示器，目标物理像素 = round(16 * primaryScaleFactor)
// （100%=16px、125%=20px、150%=24px、175%=28px、200%=32px...）。
// 避免将图标硬缩为 16×16 导致高分屏二次拉伸发虚，也兼容打包进 app.asar 后的高分缩放。
function getWindowsTrayIconPixelSize() {
  try {
    const scaleFactor = Number(screen.getPrimaryDisplay()?.scaleFactor) || 1;
    return Math.max(16, Math.min(64, Math.round(16 * scaleFactor)));
  } catch {
    return 16;
  }
}

// Electron/Chromium 在 Windows 上把非 .ico 的 NativeImage 转为 HICON（CreateHICONFromSkBitmap）时，
// 会把 SkBitmap 的预乘 Alpha BGRA 直接写入 hbmColor，而 Windows 任务栏托盘按未预乘（Straight Alpha）
// 渲染 HICON，导致白色圆角抗锯齿像素被二次乘 Alpha 压暗成四角黑点。
// 这里把最终尺寸的位图反预乘还原为 Straight Alpha，使生成的 HICON 与 Win32 原生 LoadImageW(.ico) 一致。
function toWin32StraightAlphaIcon(img) {
  if (!img || img.isEmpty()) return img;
  const { width, height } = img.getSize();
  if (width <= 0 || height <= 0) return img;
  const raw = Buffer.from(img.toBitmap());
  if (raw.length !== width * height * 4) return img;

  for (let i = 0; i < raw.length; i += 4) {
    const a = raw[i + 3];
    if (a === 0) {
      raw[i] = 0;
      raw[i + 1] = 0;
      raw[i + 2] = 0;
    } else if (a < 255) {
      raw[i] = Math.min(255, Math.round((raw[i] * 255) / a));
      raw[i + 1] = Math.min(255, Math.round((raw[i + 1] * 255) / a));
      raw[i + 2] = Math.min(255, Math.round((raw[i + 2] * 255) / a));
    }
  }
  return nativeImage.createFromBitmap(raw, { width, height });
}

function buildWindowsTrayIcon(targetPx = getWindowsTrayIconPixelSize()) {
  const exactAsset = targetPx === 16 ? 'icon_16x16.png' : targetPx === 32 ? 'icon_32x32.png' : null;
  if (exactAsset) {
    const exactImg = nativeImage.createFromPath(path.join(__dirname, '../assets', exactAsset));
    if (!exactImg.isEmpty()) return toWin32StraightAlphaIcon(exactImg);
  }

  const hiResImg = nativeImage.createFromPath(path.join(__dirname, '../assets/icon_256x256.png'));
  if (!hiResImg.isEmpty()) {
    return toWin32StraightAlphaIcon(
      hiResImg.resize({ width: targetPx, height: targetPx, quality: 'best' })
    );
  }

  const fallbackIco = nativeImage.createFromPath(path.join(__dirname, '../assets/app_icon.ico'));
  return fallbackIco.isEmpty()
    ? fallbackIco
    : toWin32StraightAlphaIcon(
        fallbackIco.resize({ width: targetPx, height: targetPx, quality: 'best' })
      );
}

function refreshWindowsTrayIconIfNeeded() {
  if (process.platform !== 'win32' || !isTrayAlive()) return;
  const targetPx = getWindowsTrayIconPixelSize();
  if (targetPx === lastWindowsTrayPx) return;
  lastWindowsTrayPx = targetPx;
  tray.setImage(buildWindowsTrayIcon(targetPx));
}

function unbindTrayDisplayListeners() {
  if (trayDisplayMetricsHandler) {
    screen.removeListener('display-metrics-changed', trayDisplayMetricsHandler);
    trayDisplayMetricsHandler = null;
  }
  if (trayDisplayTopologyHandler) {
    screen.removeListener('display-added', trayDisplayTopologyHandler);
    screen.removeListener('display-removed', trayDisplayTopologyHandler);
    trayDisplayTopologyHandler = null;
  }
}

export function createTray() {
  let trayIcon;
  if (process.platform === 'win32') {
    lastWindowsTrayPx = getWindowsTrayIconPixelSize();
    trayIcon = buildWindowsTrayIcon(lastWindowsTrayPx);
  } else {
    const iconName = process.platform === 'darwin' ? 'trayTemplate.png' : 'icon_32x32.png';
    trayIcon = nativeImage.createFromPath(path.join(__dirname, '../assets', iconName));
    // macOS 使用黑色透明模板，系统会按菜单栏明暗自动反色。
    if (process.platform === 'darwin') trayIcon.setTemplateImage(true);
  }

  tray = new Tray(trayIcon);
  tray.setToolTip(t('tray.tooltip'));

  if (process.platform === 'win32') {
    // 切换显示器缩放比或主屏变更时同步刷新托盘图标物理分辨率
    unbindTrayDisplayListeners();
    trayDisplayMetricsHandler = (_event, _display, changedMetrics) => {
      if (Array.isArray(changedMetrics) && changedMetrics.includes('scaleFactor')) {
        refreshWindowsTrayIconIfNeeded();
      }
    };
    trayDisplayTopologyHandler = () => {
      refreshWindowsTrayIconIfNeeded();
    };
    screen.on('display-metrics-changed', trayDisplayMetricsHandler);
    screen.on('display-added', trayDisplayTopologyHandler);
    screen.on('display-removed', trayDisplayTopologyHandler);

    // Windows 使用自绘圆角主题菜单替代旧式 Win32 右键菜单；macOS/Linux 保持原生菜单体验
    tray.on('right-click', (_event, bounds) => {
      toggleWindowsTrayMenu(bounds);
    });
    tray.on('click', () => {
      hideWindowsTrayMenu();
    });
  } else {
    const contextMenu = Menu.buildFromTemplate(buildTrayMenuTemplate());
    tray.setContextMenu(contextMenu);
  }

  tray.on('double-click', () => {
    hideWindowsTrayMenu();
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      if (win.isVisible() && !win.isMinimized()) win.hide();
      else {
        if (process.platform === 'darwin') app.show();
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    }
  });
}

export function disposeTray() {
  unbindTrayDisplayListeners();
  lastWindowsTrayPx = 0;
  disposeWindowsTrayMenu();
  if (isTrayAlive()) {
    try {
      tray.destroy();
    } catch {}
  }
  tray = null;
}
