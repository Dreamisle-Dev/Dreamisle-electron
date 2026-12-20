import {
  ipcMain,
  type Event as ElectronEvent,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getMainWindow } from './window.js';
import {
  isTrackUri,
  parseTrackUri,
  formatMediaUrl,
} from '../../packages/dreamisle-plugin-sdk/dist/index.js';

export { isTrackUri as isPluginTrackUri, parseTrackUri as parsePluginTrackUri };

export const AUDIO_EXTENSIONS: readonly string[] = [
  '.mp3',
  '.flac',
  '.wav',
  '.wave',
  '.ogg',
  '.oga',
  '.opus',
  '.m4a',
  '.m4b',
  '.aac',
  '.weba',
  '.mka',
];

const MAX_PATH_LENGTH = 4096;
const MAIN_HTML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../renderer/index.html'
);

function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeFileUrlToPath(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'file:') return null;
    return normalizePathForCompare(fileURLToPath(parsed));
  } catch {
    return null;
  }
}

/**
 * Harden a BrowserWindow's webContents against navigation to untrusted pages,
 * popup windows, and webview attachment.
 */
export function hardenWebContents(webContents: WebContents, allowedHtmlPath: string): void {
  const expectedPath = normalizePathForCompare(allowedHtmlPath);

  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const guardNavigation = (
    event: ElectronEvent & { url?: string },
    navigationUrl?: string
  ): void => {
    const rawUrl = typeof event?.url === 'string' ? event.url : navigationUrl;
    const targetPath = normalizeFileUrlToPath(rawUrl);
    if (targetPath !== expectedPath) {
      event.preventDefault();
    }
  };

  webContents.on('will-navigate', guardNavigation);
  webContents.on('will-frame-navigate', guardNavigation);
  webContents.on('will-redirect', guardNavigation);

  webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

/**
 * Verify that an IPC event originated from the main window's primary frame
 * running the expected renderer document.
 */
export function isMainRendererSender(
  event: IpcMainInvokeEvent | IpcMainEvent | null | undefined
): boolean {
  const main = getMainWindow();
  if (!main || main.isDestroyed() || !event || event.sender !== main.webContents) {
    return false;
  }
  const expectedPath = normalizePathForCompare(MAIN_HTML_PATH);
  const frame = event.senderFrame;
  if (!frame) return false;
  if (frame !== main.webContents.mainFrame) return false;
  if (normalizeFileUrlToPath(frame.url) !== expectedPath) return false;
  return true;
}

export function handleMainIpc<TArgs extends unknown[] = unknown[], TResult = unknown>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult
): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isMainRendererSender(event)) {
      throw new Error(`Unauthorized IPC sender for ${channel}`);
    }
    return handler(event, ...(args as TArgs));
  });
}

export function onMainIpc<TArgs extends unknown[] = unknown[]>(
  channel: string,
  handler: (event: IpcMainEvent, ...args: TArgs) => void
): void {
  ipcMain.on(channel, (event, ...args) => {
    if (!isMainRendererSender(event)) return;
    handler(event, ...(args as TArgs));
  });
}

/**
 * Reject non-strings, null bytes, relative paths, and network/UNC paths.
 */
export function isSafeLocalPath(targetPath: unknown): targetPath is string {
  if (
    typeof targetPath !== 'string' ||
    targetPath.length === 0 ||
    targetPath.length > MAX_PATH_LENGTH
  ) {
    return false;
  }
  if (targetPath.includes('\0')) return false;
  // Reject UNC / network shares and mixed-slash prefixes (\\, //, \/, /\)
  if (/^[\\/]{2}/.test(targetPath)) {
    return false;
  }
  // On Windows, require an explicit drive letter prefix to reject drive-relative rooted paths (\foo\bar)
  if (process.platform === 'win32' && !/^[a-zA-Z]:[\\/]/.test(targetPath)) {
    return false;
  }
  return path.isAbsolute(targetPath);
}

export function isWithinBaseDir(baseDir: string, candidate: string): boolean {
  const baseNorm = normalizePathForCompare(baseDir);
  const targetNorm = normalizePathForCompare(candidate);
  const rel = path.relative(baseNorm, targetNorm);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function isAllowedAudioPathSync(
  targetPath: unknown,
  musicFolders: readonly string[]
): targetPath is string {
  if (!isSafeLocalPath(targetPath)) return false;
  const ext = path.extname(targetPath).toLowerCase();
  if (!AUDIO_EXTENSIONS.includes(ext)) return false;
  if (!Array.isArray(musicFolders)) return false;

  return musicFolders.some(
    (folder) => isSafeLocalPath(folder) && isWithinBaseDir(folder, targetPath)
  );
}

/**
 * Check whether a song identifier is either an allowed local audio file or a valid `dream-track://` URI.
 */
export function isAllowedSongIdSync(
  songId: unknown,
  musicFolders: readonly string[]
): songId is string {
  if (isTrackUri(songId)) return parseTrackUri(songId) !== null;
  return isAllowedAudioPathSync(songId, musicFolders);
}

export function sanitizeSongUrl(songId: unknown): string {
  if (typeof songId !== 'string') return '';
  const parsed = parseTrackUri(songId);
  if (parsed) return formatMediaUrl(parsed.pluginId, parsed.trackId);
  return sanitizeAudioUrl(songId);
}

/**
 * Verify targetPath is an audio file within configured musicFolders and resolve
 * symlinks so a link inside a music folder cannot read outside files.
 */
export async function resolveAllowedLibraryFile(
  targetPath: unknown,
  musicFolders: readonly string[],
  { allowLrcSibling = false }: { allowLrcSibling?: boolean } = {}
): Promise<string | null> {
  if (!isSafeLocalPath(targetPath)) return null;
  const ext = path.extname(targetPath).toLowerCase();
  const validExt = allowLrcSibling
    ? ext === '.lrc' || AUDIO_EXTENSIONS.includes(ext)
    : AUDIO_EXTENSIONS.includes(ext);
  if (!validExt || !Array.isArray(musicFolders)) return null;

  const matchingFolders = musicFolders.filter(
    (folder) => isSafeLocalPath(folder) && isWithinBaseDir(folder, targetPath)
  );
  if (matchingFolders.length === 0) return null;

  let realTarget: string;
  try {
    realTarget = await fs.realpath(targetPath);
  } catch {
    return null;
  }

  const realExt = path.extname(realTarget).toLowerCase();
  const validRealExt = allowLrcSibling
    ? realExt === '.lrc' || AUDIO_EXTENSIONS.includes(realExt)
    : AUDIO_EXTENSIONS.includes(realExt);
  if (!validRealExt) return null;

  for (const folder of matchingFolders) {
    try {
      const realFolder = await fs.realpath(folder);
      if (isWithinBaseDir(realFolder, realTarget)) {
        return realTarget;
      }
    } catch {
      // Skip inaccessible folder
    }
  }
  return null;
}

export function sanitizeAudioUrl(audioPath: unknown): string {
  if (!isSafeLocalPath(audioPath)) return '';
  return pathToFileURL(path.resolve(audioPath)).href;
}
