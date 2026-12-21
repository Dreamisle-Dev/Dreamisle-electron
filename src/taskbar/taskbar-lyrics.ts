// Dreamisle 任务栏歌词业务层：基于独立开源宿主 `packages/electron-taskbar-widget`，
// 负责歌词文档、播放进度、封面读取、样式设置同步、IPC 与失败提示。
import {
  dialog,
  ipcMain,
  nativeImage,
  type BrowserWindow,
  type IpcMainEvent,
  type MessageBoxOptions,
  type WebContents,
} from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { getMainWindow } from '../main/window.js';
import { readCover, type SongMetaInput } from '../main/music-library.js';
import { hardenWebContents } from '../main/security.js';
import {
  getLanguage,
  getLyricsTranslation,
  getMusicFolders,
  getPerformanceMode,
  getTaskbarLyricsSetting,
  getTaskbarLyricsStyle,
  setTaskbarLyricsSetting,
} from '../main/store.js';
import { t } from '../shared/i18n.js';
import type {
  TaskbarFontWeight,
  TaskbarLyricDocument,
  TaskbarLyricPlayback,
} from '../shared/types.js';
import {
  createTaskbarWidget,
  FIXED_STRIP_CSS,
} from '../../packages/electron-taskbar-widget/dist/index.js';
import { logTaskbar } from './taskbar-log.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const WIDTH_CHANNEL = 'taskbar:width';
const READY_CHANNEL = 'taskbar:ready';

export interface TaskbarLyricsRendererConfig {
  fontFamily: string;
  fontWeight: TaskbarFontWeight;
  textColor: string;
  translationVisible: boolean;
  performanceMode: boolean;
  verticalTaskbar: boolean;
  fixedLength: true;
  fixedAlign: 'start' | 'end';
  lightTaskbar: boolean;
  labels: {
    appName: string;
  };
}

let lastDoc: TaskbarLyricDocument | null = null;
let lastPlayback: TaskbarLyricPlayback | null = null;
let lastConfig: TaskbarLyricsRendererConfig | null = null;
// 任务栏左侧封面：按 songPath 去重读取，异步结果用 token 防串台
let lastCover: string | null = null;
let coverSongPath: string | null = null;
let coverToken = 0;
let ipcBound = false;

const widget = createTaskbarWidget({
  htmlPath: path.join(__dirname, 'taskbar-lyrics.html'),
  preload: path.join(__dirname, '../preload/taskbar-preload.js'),
  fixedLengthCss: FIXED_STRIP_CSS,
  initialWidthCss: 300,
  initialHasContent: false,
  getOwnerWindow: getMainWindow,
  hardenWindow: (webContents, htmlPath) => {
    if (htmlPath) hardenWebContents(webContents as WebContents, htmlPath);
  },
  logger: logTaskbar,
  onEmbedded: () => {
    pushAllStateToWindow();
  },
  onStateChange: () => {
    if (lastConfig) sendConfig();
  },
  onEnableFailed: (error, { notifyUser }) => {
    console.warn('[taskbar-lyrics] failed to enable taskbar lyrics', error);
    clearCachedCover();
    if (notifyUser) showEnableFailureDialog();
  },
});

function buildConfig(): TaskbarLyricsRendererConfig {
  const style = getTaskbarLyricsStyle();
  const lang = getLanguage();
  const hostState = widget.getState();
  return {
    fontFamily: style.fontFamily,
    fontWeight: style.fontWeight,
    textColor: style.textColor,
    translationVisible: getLyricsTranslation(),
    performanceMode: getPerformanceMode(),
    verticalTaskbar: hostState.vertical,
    fixedLength: true,
    fixedAlign: hostState.align,
    lightTaskbar: hostState.lightTaskbar,
    labels: {
      appName: lang === 'zh-CN' ? '音梦屿' : 'Dreamisle',
    },
  };
}

function sendConfig(): void {
  lastConfig = buildConfig();
  widget.send('taskbar:config', lastConfig);
}

function pushAllStateToWindow(): void {
  sendConfig();
  widget.send('taskbar:document', lastDoc);
  widget.send('taskbar:playback', lastPlayback);
  widget.send('taskbar:cover', lastCover);
}

function showEnableFailureDialog(): void {
  const options: MessageBoxOptions = {
    type: 'warning',
    title: t('taskbarLyrics.failedTitle'),
    message: t('taskbarLyrics.failedTitle'),
    detail: t('taskbarLyrics.failedDetail'),
    buttons: [t('common.close')],
    noLink: true,
  };

  try {
    const mainWindow = getMainWindow();
    const pending =
      mainWindow && !mainWindow.isDestroyed()
        ? dialog.showMessageBox(mainWindow, options)
        : dialog.showMessageBox(options);
    pending.catch((error: unknown) => {
      console.warn('[taskbar-lyrics] failed to show the warning dialog', error);
    });
  } catch (error: unknown) {
    console.warn('[taskbar-lyrics] failed to show the warning dialog', error);
  }
}

function clearCachedCover(): void {
  coverToken++;
  coverSongPath = null;
  lastCover = null;
}

function buildDocSongMeta(doc: TaskbarLyricDocument | null): SongMetaInput | null {
  if (!doc?.title) return null;
  return {
    title: doc.title,
    artist: doc.artist || '',
    album: doc.album || null,
    duration:
      typeof doc.duration === 'number' && Number.isFinite(doc.duration) ? doc.duration : null,
  };
}

// 仅在任务栏歌词启用时按 songPath 去重读取封面，停用期间不做无谓解码与缓存滞留
function ensureCoverLoaded(): void {
  const songPath = lastDoc?.songPath || null;
  if (!widget.isEnabled()) {
    if (coverSongPath !== null || lastCover !== null) clearCachedCover();
    return;
  }
  if (songPath === coverSongPath) return;
  coverSongPath = songPath;
  coverToken++;
  if (songPath) {
    loadCover(songPath, buildDocSongMeta(lastDoc), coverToken);
  } else {
    lastCover = null;
    widget.send('taskbar:cover', null);
  }
}

// 复用主封面磁盘/内存缓存：优先直接下发稳定 dream-thumb:// URL；
// 仅在缩略图目录不可写退回原始 buffer 时再用 data URL 兜底。
async function loadCover(
  songPath: string,
  songMeta: SongMetaInput | null,
  token: number
): Promise<void> {
  try {
    const cover = await readCover(songPath, getMusicFolders(), songMeta);
    if (token !== coverToken || !widget.isEnabled()) return;
    if (typeof cover === 'string' && cover.length > 0) {
      lastCover = cover;
      widget.send('taskbar:cover', lastCover);
      return;
    }
    if (!cover || typeof cover === 'string' || !cover.buffer) {
      lastCover = null;
      widget.send('taskbar:cover', null);
      return;
    }
    const rawBuf = Buffer.isBuffer(cover.buffer) ? cover.buffer : Buffer.from(cover.buffer);
    const image = nativeImage.createFromBuffer(rawBuf);
    if (!image.isEmpty()) {
      lastCover = image.resize({ height: 72, quality: 'good' }).toDataURL();
      widget.send('taskbar:cover', lastCover);
      return;
    }
    const mime =
      typeof cover.format === 'string' && cover.format.startsWith('image/')
        ? cover.format
        : 'image/jpeg';
    lastCover = `data:${mime};base64,${rawBuf.toString('base64')}`;
    widget.send('taskbar:cover', lastCover);
  } catch (error: unknown) {
    if (token !== coverToken || !widget.isEnabled()) return;
    console.warn('[taskbar-lyrics] failed to read the cover', error);
    lastCover = null;
    widget.send('taskbar:cover', null);
  }
}

// 主窗口异步匹配到在线封面（例如插件刚启动或刚为本地无封面歌曲拉到封面）时，同步刷新任务栏封面
export function syncTaskbarLyricsCover(songPath: unknown, coverUrl: unknown): void {
  if (!widget.isEnabled()) return;
  if (typeof songPath !== 'string' || !songPath || typeof coverUrl !== 'string' || !coverUrl)
    return;
  if (lastDoc?.songPath !== songPath) return;
  if (lastCover === coverUrl) return;
  coverSongPath = songPath;
  coverToken++;
  lastCover = coverUrl;
  widget.send('taskbar:cover', lastCover);
}

function isWidgetSender(event: IpcMainEvent): boolean {
  const win = widget.getWindow() as BrowserWindow | null;
  return Boolean(win && !win.isDestroyed() && event.sender === win.webContents);
}

function bindIpcOnce(): void {
  if (ipcBound) return;
  ipcBound = true;

  ipcMain.on(WIDTH_CHANNEL, (event, px: unknown) => {
    if (!isWidgetSender(event)) return;
    widget.setContentWidth(Number(px));
  });

  ipcMain.on(READY_CHANNEL, (event) => {
    if (!isWidgetSender(event)) return;
    pushAllStateToWindow();
    widget.refresh();
  });
}

function enableRuntime({ notifyUser }: { notifyUser: boolean }): boolean {
  bindIpcOnce();
  const ok = widget.enable({ notifyUser });
  if (ok) ensureCoverLoaded();
  return ok;
}

function disableRuntime(): void {
  clearCachedCover();
  widget.disable();
}

export function bindTaskbarLyricsIpc(): void {
  bindIpcOnce();
}

export function initTaskbarLyrics(): void {
  try {
    bindIpcOnce();
    if (process.platform !== 'win32') return;
    if (!getTaskbarLyricsSetting()) return;
    if (widget.isRunning()) return;
    // 启动恢复：失败只记日志，保持持久化设置不变，也不弹窗
    enableRuntime({ notifyUser: false });
  } catch (error: unknown) {
    console.warn('[taskbar-lyrics] failed to initialize taskbar lyrics', error);
    clearCachedCover();
    widget.dispose();
  }
}

// 开关/托盘展示的是持久化偏好：本次运行启动失败不改写用户的选择。
export function isTaskbarLyricsEnabled(): boolean {
  return process.platform === 'win32' && getTaskbarLyricsSetting();
}

// 设置页区分「用户想开」和「本次运行实际在跑」
export function isTaskbarLyricsRunning(): boolean {
  return widget.isRunning();
}

export function setTaskbarLyricsEnabled(value: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const next = !!value;
  setTaskbarLyricsSetting(next);

  try {
    if (next) {
      if (!widget.isRunning()) enableRuntime({ notifyUser: true });
    } else {
      disableRuntime();
    }
  } catch (error: unknown) {
    console.warn('[taskbar-lyrics] failed to apply the taskbar lyrics setting', error);
    clearCachedCover();
    widget.dispose();
    if (next) showEnableFailureDialog();
  }

  return getTaskbarLyricsSetting();
}

export function updateTaskbarLyricsDocument(doc: unknown): void {
  lastDoc = doc && typeof doc === 'object' ? (doc as TaskbarLyricDocument) : null;
  ensureCoverLoaded();
  widget.send('taskbar:document', lastDoc);
  widget.setHasContent(!!lastDoc?.songPath);
}

export function updateTaskbarLyricsPlayback(state: unknown): void {
  lastPlayback = state && typeof state === 'object' ? (state as TaskbarLyricPlayback) : null;
  widget.send('taskbar:playback', lastPlayback);
}

export function updateTaskbarLyricsStyle(): TaskbarLyricsRendererConfig | null {
  sendConfig();
  return lastConfig;
}

export function updateTaskbarLyricsTranslation(visibleValue: unknown): void {
  lastConfig = { ...buildConfig(), translationVisible: !!visibleValue };
  widget.send('taskbar:config', lastConfig);
}

export function refreshTaskbarLyricsConfig(): TaskbarLyricsRendererConfig | null {
  sendConfig();
  return lastConfig;
}

export function disposeTaskbarLyrics(): void {
  clearCachedCover();
  widget.dispose();
}
