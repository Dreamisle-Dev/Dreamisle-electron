import path from 'path';
import crypto from 'crypto';
import { pathToFileURL } from 'url';
import { app, nativeImage, protocol } from 'electron';
import fs from 'fs/promises';
import type { parseFile as MusicMetadataParseFile } from 'music-metadata';
import type { CoverBufferPayload, RawCoverResult } from '../shared/types.js';
import { AUDIO_EXTENSIONS, isPluginTrackUri, resolveAllowedLibraryFile } from './security.js';
import { decodeLyricsBuffer, repairMojibakeText } from '../shared/lyrics-decode.js';
import {
  fetchPluginArtworkBuffer,
  fetchPluginCoverBuffer,
  fetchPluginLyrics,
  hasEnabledMusicSourcePlugin,
  matchOnlineCoverForLocalTrack,
  matchOnlineLyricsForLocalTrack,
  transformLyricsWithPlugins,
} from './plugins/plugin-manager.js';

export interface LibrarySong {
  path: string;
  url: string;
  title: string;
  artist: string;
  album: string | null;
  trackNo: number | null;
  discNo: number | null;
  year: number | null;
  duration: number | null;
  bitrate: number | null;
  sampleRate: number | null;
  bitsPerSample: number | null;
  codec: string | null;
}

export interface SongMetaInput {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  duration?: number | null;
  [key: string]: unknown;
}

interface EncodedThumb {
  buffer: Buffer;
  ext: 'jpg' | 'png' | 'webp';
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
}

// 按需懒加载 music-metadata（冷导入 ~43ms）：常规冷启动命中曲库缓存与封面缩略图缓存时无需解析音频标签
let parseFilePromise: Promise<typeof MusicMetadataParseFile> | null = null;
function getParseFile(): Promise<typeof MusicMetadataParseFile> {
  if (!parseFilePromise) {
    parseFilePromise = import('music-metadata')
      .then((mod) => mod.parseFile)
      .catch((err: unknown) => {
        parseFilePromise = null;
        throw err;
      });
  }
  return parseFilePromise;
}

const MAX_LRC_BYTES = 2 * 1024 * 1024;
// 只存 58 字节的稳定协议 URL 字符串（dream-thumb://cover/<sha1>.jpg），800 条总计仅约 48KB 内存，零 Buffer 常驻
const MAX_COVER_THUMB_CACHE = 800;
// 主界面黑胶封面最大边长（即使 2x 高分屏圆标也清晰锐利，同时比原图 3000px PNG 解码快 15 倍以上）
const MAIN_COVER_MAX_SIZE = 768;
// 磁盘缩略图目录上限：超过高水位时按 mtime 淘汰最旧文件，避免改名/删歌后长期堆积孤儿文件
const MAX_DISK_THUMB_FILES = 1500;
const DISK_THUMB_KEEP_FILES = 1000;
const DISK_THUMB_TOUCH_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const VALID_THUMB_FILE_RE = /^[0-9a-f]{40}\.(jpg|png|webp)$/;
const VALID_THUMB_DISK_RE = /^[0-9a-f]{40}\.(jpg|png|webp|none)$/;

function detectRawImageFormat(
  buf: Buffer
): { ext: 'jpg' | 'png' | 'webp'; mime: 'image/jpeg' | 'image/png' | 'image/webp' } | null {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function encodeThumbBuffer(
  rawBuf: Buffer,
  targetSize: number,
  jpegQuality: number
): EncodedThumb | null {
  const img = nativeImage.createFromBuffer(rawBuf);
  if (!img.isEmpty()) {
    const { width, height } = img.getSize();
    let resized = img;
    if (width > targetSize || height > targetSize) {
      resized =
        width >= height
          ? img.resize({ width: targetSize, quality: 'good' })
          : img.resize({ height: targetSize, quality: 'good' });
    }
    const jpegBuf = resized.toJPEG(jpegQuality);
    if (jpegBuf && jpegBuf.length > 0) {
      return { buffer: jpegBuf, ext: 'jpg', mime: 'image/jpeg' };
    }
  }
  // 兼容 WebP 等 Electron nativeImage 不直接解码但 Chromium 原生支持的图片格式
  const raw = detectRawImageFormat(rawBuf);
  if (raw) {
    return { buffer: rawBuf, ext: raw.ext, mime: raw.mime };
  }
  return null;
}

let atomicWriteSeq = 0;
async function writeFileAtomic(destPath: string, data: Buffer | string): Promise<void> {
  const tmpPath = `${destPath}.tmp-${process.pid}-${++atomicWriteSeq}`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, destPath);
  } catch (err: unknown) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function findExistingDiskThumb(thumbDir: string, hash: string): Promise<string | null> {
  for (const ext of ['jpg', 'webp', 'png'] as const) {
    const full = path.join(thumbDir, `${hash}.${ext}`);
    try {
      const st = await fs.stat(full);
      if (!st.isFile() || st.size <= 0) continue;
      touchDiskThumbIfOld(full);
      return `dream-thumb://cover/${hash}.${ext}`;
    } catch {}
  }
  return null;
}

// 主进程封面缩略图 URL 映射缓存（含无封面的负缓存 null）
const coverThumbCache = new Map<string, string | null>();
const coverThumbInflight = new Map<string, Promise<RawCoverResult>>();
let thumbDirPromise: Promise<string | null> | null = null;
let diskThumbWriteCount = 0;
let diskThumbPruneInFlight = false;

function getThumbDir(): Promise<string | null> {
  if (!thumbDirPromise) {
    const dir = path.join(app.getPath('userData'), 'cover-thumbs');
    thumbDirPromise = fs
      .mkdir(dir, { recursive: true })
      .then(() => dir)
      .catch(() => {
        thumbDirPromise = null;
        return null;
      });
  }
  return thumbDirPromise;
}

// 后台按修改时间淘汰超限磁盘缩略图；只在写入累积一定次数后触发，不阻塞正常读图
function scheduleDiskThumbPrune(force = false): void {
  if (diskThumbPruneInFlight) return;
  if (!force && ++diskThumbWriteCount < 40) return;
  diskThumbWriteCount = 0;
  diskThumbPruneInFlight = true;

  (async () => {
    try {
      const thumbDir = await getThumbDir();
      if (!thumbDir) return;
      const entries = (await fs.readdir(thumbDir)).filter((name) => VALID_THUMB_DISK_RE.test(name));
      if (entries.length <= MAX_DISK_THUMB_FILES) return;

      const withMtime: Array<{ full: string; mtimeMs: number }> = [];
      for (const name of entries) {
        try {
          const full = path.join(thumbDir, name);
          const st = await fs.stat(full);
          withMtime.push({ full, mtimeMs: st.mtimeMs });
        } catch {}
      }
      if (withMtime.length <= MAX_DISK_THUMB_FILES) return;

      withMtime.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const deleteCount = Math.max(0, withMtime.length - DISK_THUMB_KEEP_FILES);
      for (let i = 0; i < deleteCount; i++) {
        await fs.unlink(withMtime[i].full).catch(() => {});
      }
    } catch {
    } finally {
      diskThumbPruneInFlight = false;
    }
  })();
}

function touchDiskThumbIfOld(filePath: string): void {
  fs.stat(filePath)
    .then((st) => {
      if (Date.now() - st.mtimeMs > DISK_THUMB_TOUCH_AGE_MS) {
        const now = new Date();
        return fs.utimes(filePath, now, now);
      }
      return undefined;
    })
    .catch(() => {});
}

// 注册只读缩略图协议：严格限定 userData/cover-thumbs/ 下的 40 位 hex.jpg，零路径穿越、零二进制 IPC 拷贝
export function registerCoverThumbProtocol(): void {
  // 启动后延迟做一次磁盘缩略图上限巡检，不阻塞冷启动也不阻止进程退出
  setTimeout(() => scheduleDiskThumbPrune(true), 15000).unref();

  protocol.handle('dream-thumb', async (request) => {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405 });
      }
      const parsed = new URL(request.url);
      if (parsed.hostname !== 'cover') return new Response(null, { status: 400 });
      const fileName = parsed.pathname.replace(/^\/+/, '');
      if (!VALID_THUMB_FILE_RE.test(fileName)) return new Response(null, { status: 400 });
      const thumbDir = await getThumbDir();
      if (!thumbDir) return new Response(null, { status: 404 });
      const data = await fs.readFile(path.join(thumbDir, fileName));
      const contentType = fileName.endsWith('.webp')
        ? 'image/webp'
        : fileName.endsWith('.png')
          ? 'image/png'
          : 'image/jpeg';
      const body = request.method === 'HEAD' ? null : (data as unknown as BodyInit);
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(data.length),
          'Cache-Control': 'public, max-age=31536000, immutable',
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

// 旧版缓存只有 path/url/title/artist,判断是否需要迁移重扫补充音质规格字段
export function hasLegacyMetadata(playlist: readonly { album?: unknown }[]): boolean {
  return playlist.length > 0 && playlist.some((s) => s.album === undefined);
}

function normalizeScanPathKey(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

export interface ScanDirectoryError {
  dirPath: string;
  error: unknown;
}

export interface CollectDiskPathsResult {
  paths: string[];
  incompleteRoots: string[];
}

async function scanDirectory(
  dirPath: string,
  out: string[] = [],
  errors: ScanDirectoryError[] | null = null
): Promise<string[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        await scanDirectory(fullPath, out, errors);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (AUDIO_EXTENSIONS.includes(ext)) out.push(fullPath);
      }
    }
  } catch (err: unknown) {
    if (Array.isArray(errors)) errors.push({ dirPath, error: err });
    else console.error('Scan Error:', err);
  }
  return out;
}

export async function parseAudioFile(filePath: string): Promise<LibrarySong> {
  try {
    const parseFile = await getParseFile();
    const metadata = await parseFile(filePath, { skipCovers: true, skipPostHeaders: true });
    const format = metadata.format || {};
    const common = metadata.common || {};
    return {
      path: filePath,
      url: pathToFileURL(filePath).href,
      title: common.title || path.basename(filePath),
      artist: common.artist || 'Unknown',
      album: common.album || null,
      trackNo: common.trackNumber ?? null,
      discNo: common.discNumber ?? null,
      year: common.year || null,
      duration:
        typeof format.duration === 'number' && Number.isFinite(format.duration)
          ? Math.round(format.duration)
          : null,
      bitrate: format.bitrate || null,
      sampleRate: format.sampleRate || null,
      bitsPerSample: format.bitsPerSample || null,
      codec: format.codec || null,
    };
  } catch {
    return {
      path: filePath,
      url: pathToFileURL(filePath).href,
      title: path.basename(filePath),
      artist: 'Unknown',
      album: null,
      trackNo: null,
      discNo: null,
      year: null,
      duration: null,
      bitrate: null,
      sampleRate: null,
      bitsPerSample: null,
      codec: null,
    };
  }
}

// 合并扫描多个文件夹：跨文件夹按路径去重，逐个解析元数据
export async function scanAllFolders(folderPaths: readonly string[]): Promise<LibrarySong[]> {
  const seen = new Set<string>();
  const playlist: LibrarySong[] = [];
  for (const folderPath of folderPaths) {
    const files = await scanDirectory(folderPath); // 文件夹不存在时返回 []
    for (const filePath of files) {
      const key = normalizeScanPathKey(filePath);
      if (seen.has(key)) continue;
      seen.add(key);
      playlist.push(await parseAudioFile(filePath));
    }
  }
  return playlist;
}

// 收集所有文件夹下的磁盘文件路径：已删除的文件夹跳过。
// 返回 paths 与 incompleteRoots：根目录不可访问，或扫描过程中有子目录读取失败时，
// 该根目录会被标记为不完整，调用方必须保留它已有的缓存条目。
export async function collectDiskPaths(
  folderPaths: readonly string[]
): Promise<CollectDiskPathsResult> {
  const seen = new Set<string>();
  const diskPaths: string[] = [];
  const incompleteRoots = new Set<string>();
  for (const folderPath of folderPaths) {
    try {
      await fs.access(folderPath);
    } catch {
      incompleteRoots.add(folderPath);
      continue;
    }
    const errors: ScanDirectoryError[] = [];
    const files = await scanDirectory(folderPath, [], errors);
    if (errors.length > 0) incompleteRoots.add(folderPath);
    for (const filePath of files) {
      const key = normalizeScanPathKey(filePath);
      if (seen.has(key)) continue;
      seen.add(key);
      diskPaths.push(filePath);
    }
  }
  return { paths: diskPaths, incompleteRoots: [...incompleteRoots] };
}

// 主播放界面封面读取：复用磁盘 + 内存缓存与 dream-thumb:// 稳定协议 URL（768px 高清 JPEG），
// 避免每次切歌重扫大音频文件、跨 IPC 拷贝数 MB 原始图以及重复创建/销毁 Blob URL。
export async function readCover(
  filePath: unknown,
  allowedFolders: readonly string[],
  songMeta: SongMetaInput | null = null
): Promise<RawCoverResult> {
  return readCoverThumbnail(filePath, allowedFolders, MAIN_COVER_MAX_SIZE, songMeta);
}

function setCoverThumbCache(cacheKey: string, value: string | null): void {
  coverThumbCache.delete(cacheKey);
  coverThumbCache.set(cacheKey, value);
  if (coverThumbCache.size > MAX_COVER_THUMB_CACHE) {
    const oldestKey = coverThumbCache.keys().next().value;
    if (oldestKey !== undefined) {
      coverThumbCache.delete(oldestKey);
    }
  }
}

async function resolveLocalOnlineFallbackCover(
  songMeta: SongMetaInput | null | undefined,
  targetSize: number,
  jpegQuality: number
): Promise<RawCoverResult> {
  if (!songMeta?.title || !hasEnabledMusicSourcePlugin()) return null;
  const fallbackKey = `local-online-cover|${songMeta.title}|${songMeta.artist || ''}|${songMeta.album || ''}|${targetSize}`;
  if (coverThumbCache.has(fallbackKey)) {
    const hit = coverThumbCache.get(fallbackKey);
    if (hit) {
      setCoverThumbCache(fallbackKey, hit);
      return hit;
    }
  }
  const existingInflight = coverThumbInflight.get(fallbackKey);
  if (existingInflight) {
    return existingInflight;
  }

  const job: Promise<RawCoverResult> = (async () => {
    try {
      const thumbDir = await getThumbDir();
      const hash = crypto.createHash('sha1').update(fallbackKey).digest('hex');
      if (thumbDir) {
        const existing = await findExistingDiskThumb(thumbDir, hash);
        if (existing) {
          setCoverThumbCache(fallbackKey, existing);
          return existing;
        }
      }

      const fetched = await matchOnlineCoverForLocalTrack(songMeta);
      if (!fetched?.buffer) return null;
      const encoded = encodeThumbBuffer(fetched.buffer, targetSize, jpegQuality);
      if (!encoded) return null;

      if (thumbDir) {
        const diskPath = path.join(thumbDir, `${hash}.${encoded.ext}`);
        const thumbUrl = `dream-thumb://cover/${hash}.${encoded.ext}`;
        await writeFileAtomic(diskPath, encoded.buffer);
        scheduleDiskThumbPrune();
        setCoverThumbCache(fallbackKey, thumbUrl);
        return thumbUrl;
      }
      const payload: CoverBufferPayload = { buffer: encoded.buffer, format: encoded.mime };
      return payload;
    } catch {
      return null;
    } finally {
      coverThumbInflight.delete(fallbackKey);
    }
  })();

  coverThumbInflight.set(fallbackKey, job);
  return job;
}

// 统一封面缩略图/主封面读取：支持本地音频与 dream-track:// 在线插件曲目，
// 返回稳定协议 URL（dream-thumb://cover/<sha1>.(jpg|webp|png)），零 Buffer 驻留、零 Blob 泄漏
export async function readCoverThumbnail(
  filePath: unknown,
  allowedFolders: readonly string[],
  maxSize: unknown = 320,
  songMeta: SongMetaInput | null = null
): Promise<RawCoverResult> {
  const targetSize = Math.max(128, Math.min(1024, Math.round(Number(maxSize) || 320)));
  const jpegQuality = targetSize >= 512 ? 88 : 82;

  if (isPluginTrackUri(filePath)) {
    const cacheKey = `${filePath}@${targetSize}`;
    if (coverThumbCache.has(cacheKey)) {
      const hit = coverThumbCache.get(cacheKey);
      if (hit) {
        setCoverThumbCache(cacheKey, hit);
        return hit;
      }
    }
    const existingInflight = coverThumbInflight.get(cacheKey);
    if (existingInflight) {
      return existingInflight;
    }

    const job: Promise<RawCoverResult> = (async () => {
      try {
        const thumbDir = await getThumbDir();
        const hash = crypto
          .createHash('sha1')
          .update(`plugin-cover|${filePath}|${targetSize}`)
          .digest('hex');
        if (thumbDir) {
          const existing = await findExistingDiskThumb(thumbDir, hash);
          if (existing) {
            setCoverThumbCache(cacheKey, existing);
            return existing;
          }
        }

        const fetched = await fetchPluginCoverBuffer(filePath);
        if (!fetched?.buffer) return null;

        const encoded = encodeThumbBuffer(fetched.buffer, targetSize, jpegQuality);
        if (!encoded) return null;

        if (thumbDir) {
          const diskPath = path.join(thumbDir, `${hash}.${encoded.ext}`);
          const thumbUrl = `dream-thumb://cover/${hash}.${encoded.ext}`;
          await writeFileAtomic(diskPath, encoded.buffer);
          scheduleDiskThumbPrune();
          setCoverThumbCache(cacheKey, thumbUrl);
          return thumbUrl;
        }
        const payload: CoverBufferPayload = { buffer: encoded.buffer, format: encoded.mime };
        return payload;
      } catch {
        return null;
      } finally {
        coverThumbInflight.delete(cacheKey);
      }
    })();

    coverThumbInflight.set(cacheKey, job);
    return job;
  }

  const safePath = await resolveAllowedLibraryFile(filePath, allowedFolders);
  if (!safePath) return null;

  const cacheKey = `${safePath}@${targetSize}`;

  if (coverThumbCache.has(cacheKey)) {
    const hit = coverThumbCache.get(cacheKey);
    if (hit) {
      setCoverThumbCache(cacheKey, hit);
      return hit;
    }
    // 本地文件确认无内嵌封面时，若启用了音源插件则尝试在线封面兜底
    if (songMeta?.title && hasEnabledMusicSourcePlugin()) {
      return resolveLocalOnlineFallbackCover(songMeta, targetSize, jpegQuality);
    }
    return null;
  }

  const withOnlineFallback = async (
    localPromise: Promise<RawCoverResult>
  ): Promise<RawCoverResult> => {
    const localResult = await localPromise;
    if (localResult) return localResult;
    if (songMeta?.title && hasEnabledMusicSourcePlugin()) {
      return resolveLocalOnlineFallbackCover(songMeta, targetSize, jpegQuality);
    }
    return null;
  };

  const existingInflight = coverThumbInflight.get(cacheKey);
  if (existingInflight) {
    return withOnlineFallback(existingInflight);
  }

  const job: Promise<RawCoverResult> = (async () => {
    try {
      let thumbHash: string | null = null;
      let diskNonePath: string | null = null;
      const thumbDir = await getThumbDir();
      if (thumbDir) {
        try {
          const st = await fs.stat(safePath);
          thumbHash = crypto
            .createHash('sha1')
            .update(`${safePath}|${st.mtimeMs}|${st.size}|${targetSize}`)
            .digest('hex');
          diskNonePath = path.join(thumbDir, `${thumbHash}.none`);

          const existing = await findExistingDiskThumb(thumbDir, thumbHash);
          if (existing) {
            setCoverThumbCache(cacheKey, existing);
            return existing;
          }

          try {
            await fs.access(diskNonePath);
            touchDiskThumbIfOld(diskNonePath);
            setCoverThumbCache(cacheKey, null);
            return null;
          } catch {}
        } catch {}
      }

      const parseFile = await getParseFile();
      const metadata = await parseFile(safePath, { skipCovers: false, skipPostHeaders: true });
      const pic = metadata.common.picture && metadata.common.picture[0];
      if (!pic || !pic.data) {
        setCoverThumbCache(cacheKey, null);
        if (diskNonePath) {
          writeFileAtomic(diskNonePath, '')
            .then(() => scheduleDiskThumbPrune())
            .catch(() => {});
        }
        return null;
      }

      const rawBuf = Buffer.isBuffer(pic.data) ? pic.data : Buffer.from(pic.data);
      const encoded = encodeThumbBuffer(rawBuf, targetSize, jpegQuality);
      if (!encoded) return null;

      if (thumbDir && thumbHash) {
        const diskPath = path.join(thumbDir, `${thumbHash}.${encoded.ext}`);
        const thumbUrl = `dream-thumb://cover/${thumbHash}.${encoded.ext}`;
        await writeFileAtomic(diskPath, encoded.buffer);
        scheduleDiskThumbPrune();
        setCoverThumbCache(cacheKey, thumbUrl);
        return thumbUrl;
      }

      const payload: CoverBufferPayload = { buffer: encoded.buffer, format: encoded.mime };
      return payload;
    } catch {
      return null;
    } finally {
      coverThumbInflight.delete(cacheKey);
    }
  })();

  coverThumbInflight.set(cacheKey, job);
  return withOnlineFallback(job);
}

export async function readPluginArtworkThumbnail(
  pluginId: unknown,
  artworkUrl: unknown,
  maxSize: unknown = 320
): Promise<RawCoverResult> {
  if (typeof pluginId !== 'string' || typeof artworkUrl !== 'string' || !artworkUrl) return null;
  const targetSize = Math.min(1024, Math.max(64, Math.round(Number(maxSize) || 320)));
  const jpegQuality = targetSize >= 480 ? 88 : 82;
  const cacheKey = `art:${pluginId}:${artworkUrl}@${targetSize}`;

  if (coverThumbCache.has(cacheKey)) {
    const hit = coverThumbCache.get(cacheKey);
    if (hit) {
      setCoverThumbCache(cacheKey, hit);
      return hit;
    }
  }
  const existingInflight = coverThumbInflight.get(cacheKey);
  if (existingInflight) {
    return existingInflight;
  }

  const job: Promise<RawCoverResult> = (async () => {
    try {
      const thumbDir = await getThumbDir();
      const hash = crypto
        .createHash('sha1')
        .update(`plugin-art|${pluginId}|${artworkUrl}|${targetSize}`)
        .digest('hex');
      if (thumbDir) {
        const existing = await findExistingDiskThumb(thumbDir, hash);
        if (existing) {
          setCoverThumbCache(cacheKey, existing);
          return existing;
        }
      }

      const fetched = await fetchPluginArtworkBuffer(pluginId, artworkUrl);
      if (!fetched?.buffer) return null;

      const encoded = encodeThumbBuffer(fetched.buffer, targetSize, jpegQuality);
      if (!encoded) return null;

      if (thumbDir) {
        const diskPath = path.join(thumbDir, `${hash}.${encoded.ext}`);
        const thumbUrl = `dream-thumb://cover/${hash}.${encoded.ext}`;
        await writeFileAtomic(diskPath, encoded.buffer);
        scheduleDiskThumbPrune();
        setCoverThumbCache(cacheKey, thumbUrl);
        return thumbUrl;
      }
      const payload: CoverBufferPayload = { buffer: encoded.buffer, format: encoded.mime };
      return payload;
    } catch {
      return null;
    } finally {
      coverThumbInflight.delete(cacheKey);
    }
  })();

  coverThumbInflight.set(cacheKey, job);
  return job;
}

function normalizeEmbeddedLyrics(raw: unknown): unknown {
  if (!raw) return null;
  if (typeof raw === 'string') return repairMojibakeText(raw);
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return decodeLyricsBuffer(raw);
  if (typeof raw === 'object') {
    const src = raw as Record<string, unknown>;
    if (src.type === 'Buffer' && Array.isArray(src.data)) {
      return decodeLyricsBuffer(src.data as number[]);
    }
    const copy: Record<string, unknown> = { ...src };
    if (typeof copy.text === 'string') {
      copy.text = repairMojibakeText(copy.text);
    }
    if (Array.isArray(copy.syncText) && copy.syncText.length > 0) {
      copy.syncText = copy.syncText.map((item: unknown) => {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
          const itemObj = item as Record<string, unknown>;
          return { ...itemObj, text: repairMojibakeText(itemObj.text as string) };
        }
        return item;
      });
    }
    return copy;
  }
  return raw;
}

// 优先读取同目录同名 .lrc 文件（自动识别 UTF-8/UTF-16/GBK/GB18030/Big5/Shift_JIS/EUC-KR/Win1252），其次读取内嵌歌词；
// 插件曲目（dream-track://）路由到对应插件获取；本地无歌词时可选回退至已启用的在线歌词插件并缓存。
export async function readLyrics(
  audioPath: unknown,
  allowedFolders: readonly string[],
  songMeta: SongMetaInput | null = null
): Promise<unknown> {
  const finalize = (raw: unknown): Promise<unknown> | null =>
    raw ? transformLyricsWithPlugins(raw, { ...(songMeta || {}), uri: audioPath }) : null;

  if (isPluginTrackUri(audioPath)) {
    return finalize(await fetchPluginLyrics(audioPath));
  }

  const safeAudioPath = await resolveAllowedLibraryFile(audioPath, allowedFolders);
  if (!safeAudioPath) return null;

  try {
    const ext = path.extname(safeAudioPath);
    const lrcCandidate = safeAudioPath.slice(0, safeAudioPath.length - ext.length) + '.lrc';
    const safeLrcPath = await resolveAllowedLibraryFile(lrcCandidate, allowedFolders, {
      allowLrcSibling: true,
    });
    if (safeLrcPath) {
      const stat = await fs.stat(safeLrcPath);
      if (stat.isFile() && stat.size <= MAX_LRC_BYTES) {
        const rawBytes = await fs.readFile(safeLrcPath);
        return finalize(decodeLyricsBuffer(rawBytes));
      }
    }
  } catch {}

  try {
    const parseFile = await getParseFile();
    const metadata = await parseFile(safeAudioPath, { skipCovers: true });
    if (metadata.common && metadata.common.lyrics && metadata.common.lyrics.length > 0) {
      return finalize(normalizeEmbeddedLyrics(metadata.common.lyrics[0]));
    }
  } catch {}

  if (songMeta && songMeta.title) {
    return finalize(await matchOnlineLyricsForLocalTrack(songMeta));
  }
  return null;
}

// 对比缓存路径与磁盘路径，得到新增与消失的文件
export function diffPlaylistPaths(
  cachedPaths: readonly string[],
  diskPaths: readonly string[]
): { added: string[]; removed: string[] } {
  const cachedSet = new Set(cachedPaths);
  const diskSet = new Set(diskPaths);
  return {
    added: diskPaths.filter((p) => !cachedSet.has(p)),
    removed: cachedPaths.filter((p) => !diskSet.has(p)),
  };
}

// 将同步结果应用到缓存列表：移除消失的歌曲，末尾追加新歌曲
export function applySyncToPlaylist<T extends { path: string }>(
  cachedPlaylist: readonly T[],
  addedEntries: readonly T[],
  removedPaths: readonly string[]
): T[] {
  const removed = new Set(removedPaths);
  return cachedPlaylist.filter((s) => !removed.has(s.path)).concat(addedEntries);
}
