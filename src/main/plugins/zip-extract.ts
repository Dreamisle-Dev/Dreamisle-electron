// 零依赖纯 Node.js ZIP 解压器：基于内置 node:zlib，跨平台（Win/macOS/Linux）、
// 零子进程命令注入风险，并严格防 Zip-Slip 路径穿越、超大归档与解压炸弹。
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const inflateRawAsync = promisify(zlib.inflateRaw);

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const MAX_FILES = 500;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MB 归档体积上限（读入内存前校验）
const MAX_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MB 实际解压总字节上限
const WIN_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function findEndOfCentralDirectory(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  return -1;
}

function resolveSafeTarget(
  destRoot: string,
  rawEntryName: string
): { fullAbs: string; isDir: boolean } {
  const normalized = rawEntryName.replace(/\\/g, '/');
  if (
    !normalized ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new Error(`Unsafe zip entry path: ${rawEntryName}`);
  }
  const isDir = normalized.endsWith('/');
  const trimmed = normalized.replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error(`Unsafe zip entry path: ${rawEntryName}`);
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (
      !seg ||
      seg === '.' ||
      seg === '..' ||
      /[ .]$/.test(seg) ||
      WIN_RESERVED_NAME_RE.test(seg)
    ) {
      throw new Error(`Unsafe zip entry path: ${rawEntryName}`);
    }
  }
  const destAbs = path.resolve(destRoot);
  const fullAbs = path.resolve(destAbs, trimmed);
  const rel = path.relative(destAbs, fullAbs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Zip-Slip path traversal blocked: ${rawEntryName}`);
  }
  return { fullAbs, isDir };
}

export async function extractZipArchive(zipFilePath: string, destDir: string): Promise<void> {
  const st = await fs.stat(zipFilePath);
  if (!st.isFile()) {
    throw new Error('ZIP archive path is not a regular file');
  }
  if (st.size > MAX_ARCHIVE_BYTES) {
    throw new Error('ZIP archive exceeds maximum allowed file size (50MB)');
  }

  const buf = await fs.readFile(zipFilePath);
  const eocdOffset = findEndOfCentralDirectory(buf);
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory not found');
  }

  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount !== diskEntries) {
    throw new Error('Unsupported multi-disk or malformed ZIP archive');
  }
  if (entryCount > MAX_FILES) {
    throw new Error(`ZIP archive contains too many entries (max ${MAX_FILES})`);
  }

  await fs.mkdir(destDir, { recursive: true });

  let cursor = cdOffset;
  let declaredTotal = 0;
  let actualTotal = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('Corrupt ZIP Central Directory header');
    }

    const flags = buf.readUInt16LE(cursor + 8);
    const compression = buf.readUInt16LE(cursor + 10);
    const expectedCrc32 = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const extAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + commentLen > buf.length) {
      throw new Error('Truncated ZIP Central Directory entry');
    }

    const entryName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    // 拒绝加密条目与 Unix 符号链接条目
    if ((flags & 0x01) !== 0) {
      throw new Error(`Encrypted ZIP entry is not supported: ${entryName}`);
    }
    if (((extAttr >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`ZIP symlink entry is not allowed: ${entryName}`);
    }

    // 拒绝 ZIP64 哨兵值与超过声明上限的归档
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error(`Unsupported ZIP64 entry: ${entryName}`);
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > MAX_TOTAL_BYTES) {
      throw new Error('ZIP archive exceeds maximum allowed uncompressed size (50MB)');
    }

    const { fullAbs, isDir } = resolveSafeTarget(destDir, entryName);
    if (isDir) {
      await fs.mkdir(fullAbs, { recursive: true });
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== LOCAL_SIG) {
      throw new Error(`Corrupt local file header for ${entryName}`);
    }
    const localFlags = buf.readUInt16LE(localHeaderOffset + 6);
    if ((localFlags & 0x01) !== 0) {
      throw new Error(`Encrypted ZIP entry is not supported: ${entryName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart < localHeaderOffset + 30 || dataEnd > buf.length) {
      throw new Error(`Truncated ZIP data for ${entryName}`);
    }

    const remainingQuota = MAX_TOTAL_BYTES - actualTotal;
    if (remainingQuota < 0 || uncompressedSize > remainingQuota) {
      throw new Error('ZIP archive exceeds maximum allowed uncompressed size (50MB)');
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (compression === 0) {
      if (compressed.length !== uncompressedSize) {
        throw new Error(`ZIP stored entry size mismatch for ${entryName}`);
      }
      if (compressed.length > remainingQuota) {
        throw new Error('ZIP archive exceeds maximum allowed uncompressed size (50MB)');
      }
      content = compressed;
    } else if (compression === 8) {
      try {
        // Node zlib maxOutputLength 要求 >= 1；对于 0 字节 deflated 条目（或 remainingQuota === 0）
        // 使用至少 1 字节上限，并紧接着校验 content.length === uncompressedSize
        content = await inflateRawAsync(compressed, {
          maxOutputLength: Math.max(1, remainingQuota),
        });
      } catch (err: unknown) {
        const nodeErr = err as NodeJS.ErrnoException | null;
        if (
          nodeErr?.code === 'ERR_BUFFER_TOO_LARGE' ||
          /maxOutputLength/i.test(String(nodeErr?.message))
        ) {
          throw new Error('ZIP archive exceeds maximum allowed uncompressed size (50MB)');
        }
        throw err;
      }
      // 中央目录声明大小与真实解压字节必须完全一致，阻断伪造声明大小的解压炸弹
      if (content.length !== uncompressedSize) {
        throw new Error(
          `ZIP entry size mismatch for ${entryName} (declared ${uncompressedSize}, actual ${content.length})`
        );
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${compression} for ${entryName}`);
    }

    if (typeof zlib.crc32 === 'function') {
      const actualCrc32 = zlib.crc32(content) >>> 0;
      if (actualCrc32 !== expectedCrc32) {
        throw new Error(
          `ZIP CRC-32 mismatch for ${entryName} (expected ${expectedCrc32.toString(16)}, actual ${actualCrc32.toString(16)})`
        );
      }
    }

    actualTotal += content.length;
    if (actualTotal > MAX_TOTAL_BYTES) {
      throw new Error('ZIP archive exceeds maximum allowed uncompressed size (50MB)');
    }

    await fs.mkdir(path.dirname(fullAbs), { recursive: true });
    await fs.writeFile(fullAbs, content);
  }
}
