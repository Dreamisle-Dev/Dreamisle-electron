// 零依赖纯 Node.js ZIP 解压器：基于内置 node:zlib，跨平台（Win/macOS/Linux）、
// 零子进程命令注入风险，并严格防 Zip-Slip 路径穿越、超大归档与解压炸弹。
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const MAX_FILES = 500;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MB 归档体积上限（读入内存前校验）
const MAX_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MB 实际解压总字节上限

function findEndOfCentralDirectory(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  return -1;
}

function resolveSafeTarget(destRoot, rawEntryName) {
  const normalized = rawEntryName.replace(/\\/g, '/');
  if (
    !normalized ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new Error(`Unsafe zip entry path: ${rawEntryName}`);
  }
  const destAbs = path.resolve(destRoot);
  const fullAbs = path.resolve(destAbs, normalized);
  const rel = path.relative(destAbs, fullAbs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Zip-Slip path traversal blocked: ${rawEntryName}`);
  }
  return { fullAbs, isDir: normalized.endsWith('/') };
}

export async function extractZipArchive(zipFilePath, destDir) {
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

    const compression = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + commentLen > buf.length) {
      throw new Error('Truncated ZIP Central Directory entry');
    }

    const entryName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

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
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart < localHeaderOffset + 30 || dataEnd > buf.length) {
      throw new Error(`Truncated ZIP data for ${entryName}`);
    }

    const remainingQuota = MAX_TOTAL_BYTES - actualTotal;
    if (remainingQuota < 0) {
      throw new Error('ZIP archive exceeds maximum allowed uncompressed size (50MB)');
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let content;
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
        content = zlib.inflateRawSync(compressed, { maxOutputLength: remainingQuota });
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(String(err?.message))) {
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

    actualTotal += content.length;
    if (actualTotal > MAX_TOTAL_BYTES) {
      throw new Error('ZIP archive exceeds maximum allowed uncompressed size (50MB)');
    }

    await fs.mkdir(path.dirname(fullAbs), { recursive: true });
    await fs.writeFile(fullAbs, content);
  }
}
