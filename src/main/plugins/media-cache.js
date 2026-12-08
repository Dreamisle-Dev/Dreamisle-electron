// 在线插件音频流分级预载与渐进式磁盘缓存引擎：
// 1. 当前播放曲目：从字节 0 起以全速向 <userData>/audio-cache/ 顺序落盘，同时通过活尾（live-tail）读取器
//    即时向 <audio> 吐流——零首包等待、彻底隔离弱网抖动、断流自动按 Range 续传、拖动/重播零网络开销；
// 2. 远端跳转（如拖到未下载尾部或 MP4 moov 探测）：自动走直连 Range 透传，不阻塞等待顺序缓冲；
// 3. 下一首预载：严格让位于当前曲目（仅在当前曲目为本地文件或已缓冲完毕后启动，单飞串行预载最多 2 首），
//    切歌命中已预载/预载中曲目时直接接管复用（0ms 衔接），切走时立即中止低优先级预载任务；
// 4. 容量治理：LRU 淘汰（上限 256MB / 12 首），插件改音质/停用/卸载/退出自动清理。
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseTrackUri } from '../../../packages/dreamisle-plugin-sdk/src/index.js';
import { scopedFetch } from './scoped-fetch.js';

export const MAX_CACHE_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_CACHE_ENTRIES = 12;
export const MAX_SINGLE_TRACK_BYTES = 150 * 1024 * 1024;
export const FAR_SEEK_BYPASS_THRESHOLD = 1024 * 1024; // 距已缓冲尾部超过 1MB 的跳转直接走上游 Range 透传
const READ_CHUNK_SIZE = 64 * 1024;
const IDLE_CHUNK_TIMEOUT_MS = 8000;
const UPSTREAM_CONNECT_TIMEOUT_MS = 12000;
export const PASSTHROUGH_IDLE_TIMEOUT_MS = 10000;
const MAX_RESUME_RETRIES = 4;
const RESUME_BACKOFF_MS = [350, 800, 1500, 2500];
const LOCAL_PRELOAD_DELAY_MS = 900;
const MAX_PRELOAD_UPCOMING = 2;
const FAILED_PRELOAD_COOLDOWN_MS = 60 * 1000;

/**
 * 解析 HTTP Range 请求头（支持 bytes=start-end、bytes=start-、bytes=-suffix）。
 */
export function parseByteRange(rangeHeader, totalLength) {
  if (!Number.isInteger(totalLength) || totalLength <= 0) return null;
  if (!rangeHeader || typeof rangeHeader !== 'string') {
    return { start: 0, end: totalLength - 1, isRange: false };
  }
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(rangeHeader);
  if (!m) return { invalid: true };

  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return { invalid: true };

  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalLength - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalLength) {
      return { invalid: true };
    }
    end = Math.min(end, totalLength - 1);
    if (end < start) return { invalid: true };
  }

  return { start, end, isRange: true };
}

/**
 * 规范化上游音频 MIME 类型，避免部分 CDN（如 QQ 音乐）返回非标准 audio/x-ogg 或通用流导致 Chromium 拒播。
 */
export function normalizeAudioContentType(upstreamType, fallbackMime) {
  const raw =
    typeof upstreamType === 'string' ? upstreamType.split(';')[0].trim().toLowerCase() : '';
  if (raw === 'audio/x-ogg' || raw === 'application/x-ogg') return 'audio/ogg';
  if (raw && raw !== 'application/octet-stream' && raw !== 'binary/octet-stream') {
    return upstreamType;
  }
  return fallbackMime || 'audio/mpeg';
}

function parseContentLengthHeader(res) {
  const cr = res.headers.get('content-range');
  if (cr) {
    const m = /\/(\d+)\s*$/.exec(cr);
    if (m) {
      const total = Number(m[1]);
      if (Number.isInteger(total) && total > 0) return total;
    }
  }
  const cl = res.headers.get('content-length');
  if (cl) {
    const n = Number(cl);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return null;
}

let fileSeq = 0;

function makeCacheKey(pluginId, trackId, quality) {
  return `${pluginId}:${trackId}:${quality || 'default'}`;
}

function makeFileName(cacheKey) {
  return `${crypto.createHash('sha1').update(cacheKey).digest('hex')}-${++fileSeq}.bin`;
}

async function readChunkWithIdleTimeout(reader, timeoutMs, onTimeout) {
  let timer = null;
  let timeoutErr = null;
  try {
    const result = await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timeoutErr = new Error(`Upstream audio chunk stalled (${timeoutMs}ms)`);
          timeoutErr.code = 'TIMEOUT';
          reject(timeoutErr);
          try {
            if (typeof onTimeout === 'function') onTimeout();
          } catch {}
        }, timeoutMs);
      }),
    ]);
    if (timeoutErr) throw timeoutErr;
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeAbortError() {
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

function waitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * 为透传模式（passthrough）的 Web ReadableStream 附加分片空闲超时，
 * 防止弱网 TCP 黑洞阻塞（无 RST/FIN）导致 <audio> 永久静默挂死。
 */
export function wrapStreamWithIdleTimeout(
  bodyStream,
  timeoutMs = PASSTHROUGH_IDLE_TIMEOUT_MS,
  { signal = null, onTimeout = null } = {}
) {
  if (!bodyStream || typeof bodyStream.getReader !== 'function' || !(timeoutMs > 0)) {
    return bodyStream;
  }
  const reader = bodyStream.getReader();
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    reader.cancel().catch(() => {});
  };
  return new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        cleanup();
        controller.close();
        return;
      }
      try {
        const { done, value } = await readChunkWithIdleTimeout(reader, timeoutMs, () => {
          cleanup();
          try {
            if (typeof onTimeout === 'function') onTimeout();
          } catch {}
        });
        if (done) {
          closed = true;
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) {
          controller.enqueue(value);
        }
      } catch (err) {
        cleanup();
        if (signal?.aborted) {
          controller.close();
          return;
        }
        controller.error(err);
      }
    },
    cancel() {
      cleanup();
    },
  });
}

/**
 * 创建在线音频缓存与预载调度器（依赖注入便于单元测试与 Electron 主进程解耦）。
 */
export function createMediaCacheManager({
  getCacheDir,
  resolveStream,
  resolveFallbackStream,
  invalidateStream,
  onActiveStreamFailed,
  fetchFn = scopedFetch,
  maxTotalBytes = MAX_CACHE_TOTAL_BYTES,
  maxEntries = MAX_CACHE_ENTRIES,
  maxSingleTrackBytes = MAX_SINGLE_TRACK_BYTES,
  idleChunkTimeoutMs = IDLE_CHUNK_TIMEOUT_MS,
  connectTimeoutMs = UPSTREAM_CONNECT_TIMEOUT_MS,
} = {}) {
  const entries = new Map(); // cacheKey -> CacheEntry
  const pendingDeleteEntries = new Set(); // 等待 reader/writer 释放后删除的条目（计入磁盘配额）
  const failedPreloadUntil = new Map(); // cacheKey -> timestamp (避免无版权/VIP曲目后台死循环预载)
  let cacheDirReadyPromise = null;
  let activeKey = null;
  let activeSongUri = null;
  let upcomingTargets = []; // [{ songUri, pluginId, trackId, quality }]
  let preloadTimer = null;
  let preloadPumpRunning = false;
  let currentPreloadKey = null;
  let disposed = false;

  async function ensureCacheDir() {
    if (!cacheDirReadyPromise) {
      cacheDirReadyPromise = (async () => {
        const dir = getCacheDir();
        await fs.mkdir(dir, { recursive: true });
        return dir;
      })();
    }
    return cacheDirReadyPromise;
  }

  async function cleanupStaleFilesOnStartup() {
    try {
      const dir = await ensureCacheDir();
      const names = await fs.readdir(dir);
      const activeFiles = new Set([...entries.values()].map((e) => path.basename(e.filePath)));
      await Promise.allSettled(
        names
          .filter((name) => name.endsWith('.bin') && !activeFiles.has(name))
          .map((name) => fs.unlink(path.join(dir, name)).catch(() => {}))
      );
    } catch {}
  }

  function touchEntry(entry) {
    entry.lastAccessAt = Date.now();
    if (entries.get(entry.key) === entry) {
      entries.delete(entry.key);
      entries.set(entry.key, entry);
    }
  }

  function notifyWaiters(entry) {
    if (entry.waiters.size === 0) return;
    const list = [...entry.waiters];
    entry.waiters.clear();
    for (const fn of list) {
      try {
        fn();
      } catch {}
    }
  }

  function waitForEntryProgress(entry, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const onWake = () => {
        signal?.removeEventListener('abort', onWake);
        entry.waiters.delete(onWake);
        resolve();
      };
      entry.waiters.add(onWake);
      signal?.addEventListener('abort', onWake, { once: true });
    });
  }

  async function unlinkIfSafe(entry) {
    if (!entry.filePath) {
      pendingDeleteEntries.delete(entry);
      return;
    }
    if (entry.readerCount > 0 || entry.writerOpen) {
      entry.pendingDelete = true;
      pendingDeleteEntries.add(entry);
      return;
    }
    const target = entry.filePath;
    entry.filePath = null;
    pendingDeleteEntries.delete(entry);
    await fs.unlink(target).catch(() => {});
  }

  function abortEntryDownload(entry, reason = 'cancelled') {
    if (entry.abortController && !entry.abortController.signal.aborted) {
      entry.cancelReason = reason;
      try {
        entry.abortController.abort();
      } catch {}
    }
    notifyWaiters(entry);
  }

  function removeEntry(entry, reason = 'evicted') {
    if (entries.get(entry.key) === entry) {
      entries.delete(entry.key);
    }
    abortEntryDownload(entry, reason);
    entry.pendingDelete = true;
    void unlinkIfSafe(entry);
  }

  function evictIfNeeded(protectedKey = null) {
    const protectedSet = new Set([activeKey, currentPreloadKey, protectedKey].filter(Boolean));
    const calcTotalBytes = () => {
      let sum = 0;
      const counted = new Set();
      for (const e of entries.values()) {
        counted.add(e);
        sum += e.totalLength || e.downloadedBytes || 0;
      }
      for (const e of pendingDeleteEntries) {
        if (!counted.has(e) && e.filePath) {
          sum += e.downloadedBytes || e.totalLength || 0;
        }
      }
      return sum;
    };

    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries && calcTotalBytes() <= maxTotalBytes) break;
      if (protectedSet.has(key) || entry.readerCount > 0) continue;
      if (entry.state === 'downloading' && entry.priority === 'active') continue;
      removeEntry(entry, 'evicted');
    }
  }

  async function resolveStreamWithOptionalFallback(
    pluginId,
    trackId,
    songUri,
    quality,
    { forceRefresh = false, silent = false } = {}
  ) {
    try {
      const resolved = await resolveStream(pluginId, trackId, { quality, forceRefresh });
      return {
        stream: resolved.stream,
        permissions: resolved.permissions,
        streamPluginId: pluginId,
      };
    } catch (err) {
      if (typeof resolveFallbackStream === 'function') {
        const fb = await resolveFallbackStream(songUri, {
          failedPluginId: pluginId,
          errorCode: err?.code || 'INTERNAL_ERROR',
          quality,
        }).catch(() => null);
        if (fb?.stream?.url) {
          return {
            stream: fb.stream,
            permissions: fb.permissions,
            streamPluginId: fb.pluginId || pluginId,
            isFallback: true,
          };
        }
      }
      if (silent) return null;
      throw err;
    }
  }

  async function openUpstreamForRange(resolved, rangeHeader, signal, method = 'GET') {
    const headers = { ...(resolved.stream.headers || {}) };
    if (rangeHeader) headers.Range = rangeHeader;
    return fetchFn(resolved.stream.url, resolved.permissions, {
      method: method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      signal,
      timeoutMs: connectTimeoutMs,
    });
  }

  async function prepareEntryFile(entry) {
    const dir = await ensureCacheDir();
    const filePath = path.join(dir, makeFileName(entry.key));
    const fh = await fs.open(filePath, 'w+');
    entry.filePath = filePath;
    entry.writerOpen = true;
    return fh;
  }

  /**
   * 启动单曲顺序落盘下载任务：
   * - 文件句柄在调用前已就绪，确保 <audio> 活尾读取器零竞争即时起播；
   * - 后台继续拉满整首歌至磁盘缓存；
   * - 中途断流/超时自动按 Range 续传（403/410 自动刷新直链）。
   */
  function startBackgroundDownload(
    entry,
    initialResolved,
    initialUpstream,
    initialFh,
    initialReqAc = null
  ) {
    const ac = new AbortController();
    entry.abortController = ac;
    entry.state = 'downloading';
    entry.error = null;

    const run = async () => {
      let fh = initialFh;
      let currentResolved = initialResolved;
      let currentUpstream = initialUpstream;
      let currentReqAc = initialReqAc;
      let retryCount = 0;

      try {
        while (!ac.signal.aborted && !disposed) {
          if (!currentUpstream) {
            const rangeHeader =
              entry.downloadedBytes > 0 ? `bytes=${entry.downloadedBytes}-` : undefined;
            const reqAc = new AbortController();
            const onOuterAbort = () => reqAc.abort();
            ac.signal.addEventListener('abort', onOuterAbort, { once: true });
            let shouldRetryConnect = false;
            try {
              // 连续重连第 2 次及以上时主动刷新一次直链，规避失效/黑洞 CDN 边缘节点
              if (retryCount >= 2 && !currentResolved.isFallback && !ac.signal.aborted) {
                if (typeof invalidateStream === 'function') {
                  invalidateStream(entry.pluginId, entry.trackId, entry.quality);
                }
                try {
                  const direct = await resolveStream(entry.pluginId, entry.trackId, {
                    quality: entry.quality,
                    forceRefresh: true,
                  });
                  if (direct?.stream?.url) {
                    currentResolved = {
                      stream: direct.stream,
                      permissions: direct.permissions,
                      streamPluginId: entry.pluginId,
                      isFallback: false,
                    };
                    entry.stream = direct.stream;
                    entry.permissions = direct.permissions;
                  }
                } catch {}
              }

              let res = await openUpstreamForRange(currentResolved, rangeHeader, reqAc.signal);
              // 直链中途过期（403/410）：仅从同一插件刷新直链续传，禁止把跨插件 fallback 字节拼接到半截缓存文件
              if ((res.status === 403 || res.status === 410) && !ac.signal.aborted) {
                try {
                  res.body?.cancel?.();
                } catch {}
                if (entry.downloadedBytes > 0 && currentResolved.isFallback) {
                  throw Object.assign(new Error('Fallback stream expired mid-download'), {
                    code: 'STREAM_EXPIRED',
                  });
                }
                if (typeof invalidateStream === 'function') {
                  invalidateStream(entry.pluginId, entry.trackId, entry.quality);
                }
                let refreshed = null;
                if (entry.downloadedBytes > 0) {
                  try {
                    const direct = await resolveStream(entry.pluginId, entry.trackId, {
                      quality: entry.quality,
                      forceRefresh: true,
                    });
                    if (direct?.stream?.url) {
                      refreshed = {
                        stream: direct.stream,
                        permissions: direct.permissions,
                        streamPluginId: entry.pluginId,
                        isFallback: false,
                      };
                    }
                  } catch {}
                } else {
                  refreshed = await resolveStreamWithOptionalFallback(
                    entry.pluginId,
                    entry.trackId,
                    entry.songUri,
                    entry.quality,
                    { forceRefresh: true, silent: entry.priority !== 'active' }
                  );
                }
                if (!refreshed) {
                  throw Object.assign(new Error('Failed to refresh expired stream'), {
                    code: 'STREAM_EXPIRED',
                  });
                }
                currentResolved = refreshed;
                entry.stream = refreshed.stream;
                entry.permissions = refreshed.permissions;
                res = await openUpstreamForRange(currentResolved, rangeHeader, reqAc.signal);
              }

              if (!res.ok && res.status !== 206) {
                try {
                  res.body?.cancel?.();
                } catch {}
                const err = new Error(`Upstream audio server responded ${res.status}`);
                err.code = res.status === 403 ? 'GEO_BLOCKED' : 'NETWORK_ERROR';
                err.status = res.status;
                throw err;
              }

              // 断点续传时若服务器忽略 Range 返回 200：
              // 若已有活跃读取器，直接失败中止以避免破坏播放中字节流；若无读取器，清空文件并同步重置长度。
              if (entry.downloadedBytes > 0 && res.status === 200) {
                if (entry.readerCount > 0) {
                  try {
                    res.body?.cancel?.();
                  } catch {}
                  const err = new Error('Upstream ignored Range header during active playback');
                  err.code = 'NETWORK_ERROR';
                  throw err;
                }
                const nextLen = parseContentLengthHeader(res);
                if (nextLen && nextLen > maxSingleTrackBytes) {
                  try {
                    res.body?.cancel?.();
                  } catch {}
                  const err = new Error('Audio stream exceeded cache size limit');
                  err.code = 'NETWORK_ERROR';
                  throw err;
                }
                await fh.truncate(0);
                entry.downloadedBytes = 0;
                entry.totalLength = nextLen || null;
              } else if (entry.downloadedBytes > 0 && res.status === 206 && entry.totalLength) {
                const rangeTotal = parseContentLengthHeader(res);
                if (rangeTotal && rangeTotal !== entry.totalLength) {
                  try {
                    res.body?.cancel?.();
                  } catch {}
                  const err = new Error('Upstream audio stream size changed during resume');
                  err.code = 'NETWORK_ERROR';
                  throw err;
                }
              }
              currentUpstream = res;
              currentReqAc = reqAc;
            } catch (connErr) {
              if (ac.signal.aborted || disposed) break;
              const isRetryableConn =
                connErr?.code === 'TIMEOUT' ||
                connErr?.code === 'NETWORK_ERROR' ||
                (connErr?.status >= 500 && connErr?.status < 600);
              if (isRetryableConn && retryCount < MAX_RESUME_RETRIES) {
                const delay = RESUME_BACKOFF_MS[Math.min(retryCount, RESUME_BACKOFF_MS.length - 1)];
                retryCount++;
                shouldRetryConnect = true;
                await sleepAbortable(delay, ac.signal);
              } else {
                throw connErr;
              }
            } finally {
              ac.signal.removeEventListener('abort', onOuterAbort);
            }
            if (shouldRetryConnect) continue;
          }

          const upstream = currentUpstream;
          const activeReqAc = currentReqAc;
          currentUpstream = null;
          currentReqAc = null;

          if (!entry.totalLength) {
            const len = parseContentLengthHeader(upstream);
            if (len && len <= maxSingleTrackBytes) {
              entry.totalLength = len;
            }
          }
          if (!entry.contentType) {
            entry.contentType = normalizeAudioContentType(
              upstream.headers.get('content-type'),
              currentResolved.stream.mimeType
            );
          }

          if (!upstream.body || typeof upstream.body.getReader !== 'function') {
            const ab = await upstream.arrayBuffer();
            const buf = Buffer.from(ab);
            if (entry.downloadedBytes + buf.byteLength > maxSingleTrackBytes) {
              const err = new Error('Audio stream exceeded cache size limit');
              err.code = 'NETWORK_ERROR';
              throw err;
            }
            if (buf.byteLength > 0) {
              await fh.write(buf, 0, buf.byteLength, entry.downloadedBytes);
              entry.downloadedBytes += buf.byteLength;
              notifyWaiters(entry);
            }
          } else {
            const reader = upstream.body.getReader();
            const abortUpstreamRead = () => {
              try {
                activeReqAc?.abort();
              } catch {}
              reader.cancel().catch(() => {});
            };
            ac.signal.addEventListener('abort', abortUpstreamRead, { once: true });

            try {
              while (!ac.signal.aborted && !disposed) {
                const { done, value } = await readChunkWithIdleTimeout(
                  reader,
                  idleChunkTimeoutMs,
                  abortUpstreamRead
                );
                if (done) break;
                if (!value || value.byteLength === 0) continue;

                const buf = Buffer.isBuffer(value)
                  ? value
                  : Buffer.from(value.buffer, value.byteOffset, value.byteLength);

                // 防止上游响应超出单曲体积上限导致磁盘膨胀
                if (entry.downloadedBytes + buf.byteLength > maxSingleTrackBytes) {
                  const err = new Error('Audio stream exceeded cache size limit');
                  err.code = 'NETWORK_ERROR';
                  throw err;
                }

                await fh.write(buf, 0, buf.byteLength, entry.downloadedBytes);
                entry.downloadedBytes += buf.byteLength;
                entry.lastProgressAt = Date.now();
                retryCount = 0;
                notifyWaiters(entry);
              }
            } catch (readErr) {
              abortUpstreamRead();
              if (ac.signal.aborted || disposed) break;

              // 弱网中途断流/超时：自动按已写入字节数断点续传
              if (
                entry.totalLength &&
                entry.downloadedBytes < entry.totalLength &&
                retryCount < MAX_RESUME_RETRIES
              ) {
                const delay = RESUME_BACKOFF_MS[Math.min(retryCount, RESUME_BACKOFF_MS.length - 1)];
                retryCount++;
                await sleepAbortable(delay, ac.signal);
                continue;
              }
              throw readErr;
            } finally {
              ac.signal.removeEventListener('abort', abortUpstreamRead);
            }
          }

          if (ac.signal.aborted || disposed) break;

          // 上游提前断流（未达到 Content-Length）：尝试 Range 续传
          if (entry.totalLength && entry.downloadedBytes < entry.totalLength) {
            if (retryCount < MAX_RESUME_RETRIES) {
              const delay = RESUME_BACKOFF_MS[Math.min(retryCount, RESUME_BACKOFF_MS.length - 1)];
              retryCount++;
              await sleepAbortable(delay, ac.signal);
              continue;
            }
            const err = new Error(
              `Incomplete audio stream (${entry.downloadedBytes}/${entry.totalLength})`
            );
            err.code = 'NETWORK_ERROR';
            throw err;
          }

          // 下载完成！
          if (!entry.totalLength) {
            entry.totalLength = entry.downloadedBytes;
          }
          entry.state = 'complete';
          entry.completedAt = Date.now();
          touchEntry(entry);
          notifyWaiters(entry);
          evictIfNeeded(entry.key);
          break;
        }

        if (ac.signal.aborted || disposed) {
          entry.state = 'aborted';
          entry.pendingDelete = true;
          notifyWaiters(entry);
        }
      } catch (err) {
        if (currentUpstream) {
          try {
            currentUpstream.body?.cancel?.();
          } catch {}
        }
        entry.state = 'failed';
        entry.error = err;
        entry.pendingDelete = true;
        if (entries.get(entry.key) === entry) {
          entries.delete(entry.key);
        }
        notifyWaiters(entry);
        // 正在播放的曲目中途下载彻底失败：主动向渲染层上报错误，避免 <audio> 静默卡死无提示
        if (
          entry.priority === 'active' &&
          !disposed &&
          !ac.signal.aborted &&
          typeof onActiveStreamFailed === 'function'
        ) {
          try {
            onActiveStreamFailed(entry.songUri, err);
          } catch {}
        }
      } finally {
        entry.writerOpen = false;
        if (fh) {
          await fh.close().catch(() => {});
        }
        if (entry.pendingDelete || entry.state !== 'complete') {
          if (entries.get(entry.key) === entry && entry.state !== 'complete') {
            entries.delete(entry.key);
          }
          await unlinkIfSafe(entry);
        }
        // 当前播放曲目下载完成后，立即唤醒下一首预载队列
        if (!disposed && entry.key === activeKey && entry.state === 'complete') {
          schedulePreloadPump(80);
        }
      }
    };

    entry.downloadPromise = run();
    return entry.downloadPromise;
  }

  /**
   * 创建指向缓存文件的活尾（live-tail）Web ReadableStream：
   * 已落盘部分直接零延迟读盘吐出；追上写入尾部时挂起等待新分片写入。
   */
  function createEntryRangeBody(entry, start, end, signal) {
    let cursor = start;
    let readerFh = null;
    let released = false;

    entry.readerCount++;

    const release = async () => {
      if (released) return;
      released = true;
      const fh = readerFh;
      readerFh = null;
      if (fh) await fh.close().catch(() => {});
      entry.readerCount = Math.max(0, entry.readerCount - 1);
      if (entry.readerCount === 0) {
        if (entry.pendingDelete) {
          void unlinkIfSafe(entry);
        } else {
          evictIfNeeded();
        }
      }
    };

    return new ReadableStream({
      async start() {
        if (!entry.filePath) {
          await release();
          throw new Error('Cached audio file is unavailable');
        }
        try {
          readerFh = await fs.open(entry.filePath, 'r');
        } catch (err) {
          await release();
          throw err;
        }
      },
      async pull(controller) {
        try {
          while (cursor <= end) {
            if (signal?.aborted) {
              await release();
              controller.close();
              return;
            }

            if (entry.downloadedBytes > cursor) {
              const available = Math.min(end - cursor + 1, entry.downloadedBytes - cursor);
              const toRead = Math.min(READ_CHUNK_SIZE, available);
              const buf = Buffer.allocUnsafe(toRead);
              const { bytesRead } = await readerFh.read(buf, 0, toRead, cursor);
              if (bytesRead > 0) {
                cursor += bytesRead;
                controller.enqueue(
                  bytesRead === toRead
                    ? new Uint8Array(buf.buffer, buf.byteOffset, bytesRead)
                    : new Uint8Array(buf.subarray(0, bytesRead))
                );
                return;
              }
            }

            if (entry.state === 'complete') {
              await release();
              controller.close();
              return;
            }
            if (entry.state === 'failed' || entry.state === 'aborted') {
              const err = entry.error || new Error('Audio download interrupted');
              await release();
              controller.error(err);
              return;
            }

            await waitForEntryProgress(entry, signal);
          }

          await release();
          controller.close();
        } catch (err) {
          await release();
          controller.error(err);
        }
      },
      async cancel() {
        await release();
      },
    });
  }

  /**
   * 停止与当前播放无关的所有进行中下载（含仍在首包初始化的旧曲目与低优先级预载），
   * 确保 100% 带宽优先保障当前曲目；已完整缓存的曲目仍保留在 LRU 中供切回瞬播。
   */
  function cancelOtherActiveDownloads(exceptKey = null) {
    if (preloadTimer) {
      clearTimeout(preloadTimer);
      preloadTimer = null;
    }
    for (const [key, entry] of [...entries]) {
      if (key === exceptKey) continue;
      if (entry.state === 'downloading' || entry.state === 'initializing') {
        removeEntry(entry, 'preempted');
      }
    }
  }

  async function tryFarSeekPassthrough(entry, rangeHeader, method, signal) {
    if (entry.state !== 'downloading' || !entry.totalLength || !rangeHeader || method === 'HEAD') {
      return null;
    }
    const parsedRange = parseByteRange(rangeHeader, entry.totalLength);
    if (
      !parsedRange ||
      parsedRange.invalid ||
      parsedRange.start <= entry.downloadedBytes + FAR_SEEK_BYPASS_THRESHOLD
    ) {
      return null;
    }
    const directRes = await openUpstreamForRange(
      { stream: entry.stream, permissions: entry.permissions },
      rangeHeader,
      signal,
      'GET'
    );
    if (directRes.ok || directRes.status === 206) {
      return {
        mode: 'passthrough',
        resolved: {
          stream: entry.stream,
          permissions: entry.permissions,
        },
        upstream: directRes,
      };
    }
    try {
      directRes.body?.cancel?.();
    } catch {}
    return null;
  }

  /**
   * 尝试为一个曲目准备（命中/提升/创建）缓存会话。
   * 返回：
   * - `{ mode: 'cached', entry }`：可直接走本地缓存/活尾吐流
   * - `{ mode: 'passthrough', resolved, upstream }`：无 Content-Length 或超大文件，直接透传
   */
  async function acquirePlaybackEntry({
    pluginId,
    trackId,
    songUri,
    quality,
    method,
    rangeHeader,
    signal,
    retryToken = null,
  }) {
    const key = makeCacheKey(pluginId, trackId, quality);
    activeKey = key;
    activeSongUri = songUri;
    failedPreloadUntil.delete(key);

    // 1. 已有缓存或正在预载/下载中：立即提升为 active 优先级并中止其他非当前下载
    let existing = entries.get(key);
    let forceRefreshStream = false;
    // 渲染层显式发起新一轮恢复重连（?retry=<新token>），或原下载条目长期无字节推进（假死）：
    // 已完整落盘的 complete 缓存直接复用；同一 retryToken 内的并发/seek Range 请求复用刚建好的新条目；
    // 不同 retryToken 的未完成/初始化中条目一律淘汰重拉并刷新直链，避免继续挂在死 socket 上。
    if (existing && existing.state !== 'complete') {
      const isNewRetry = Boolean(retryToken && existing.retryToken !== retryToken);
      const stalledTooLong =
        existing.state === 'downloading' &&
        Date.now() - (existing.lastProgressAt || existing.lastAccessAt || 0) >
          idleChunkTimeoutMs * 2;
      if (isNewRetry || stalledTooLong) {
        removeEntry(existing, isNewRetry ? 'retry' : 'stalled');
        if (typeof invalidateStream === 'function') {
          invalidateStream(pluginId, trackId, quality);
        }
        existing = null;
        forceRefreshStream = true;
      }
    } else if (!existing && retryToken) {
      forceRefreshStream = true;
    }

    if (existing && (existing.state === 'complete' || existing.state === 'downloading')) {
      existing.priority = 'active';
      touchEntry(existing);
      cancelOtherActiveDownloads(key);

      // 若仍在下载中且请求的是远端区间（如用户直接拖到后半段或 MP4 moov 探测），直接透传该 Range 避免等待
      const farSeek = await tryFarSeekPassthrough(existing, rangeHeader, method, signal);
      if (farSeek) return farSeek;

      // 若已完整缓存，直接触发后续曲目预载
      if (existing.state === 'complete') {
        schedulePreloadPump(120);
      }

      return { mode: 'cached', entry: existing };
    }

    // 2. 新曲目未缓存：立即中止其他下载任务，把全部带宽让给当前曲目
    cancelOtherActiveDownloads(key);

    // 合并同一首曲目并发首包初始化（含刚启动的预载或 Chromium 并行 HEAD/GET/远端 moov 探测）
    if (existing && existing.initPromise) {
      await waitWithSignal(existing.initPromise, signal).catch(() => {});
      if (signal?.aborted) throw makeAbortError();
      const settled = entries.get(key);
      if (settled && (settled.state === 'complete' || settled.state === 'downloading')) {
        settled.priority = 'active';
        touchEntry(settled);
        const farSeek = await tryFarSeekPassthrough(settled, rangeHeader, method, signal);
        if (farSeek) return farSeek;
        if (settled.state === 'complete') {
          schedulePreloadPump(120);
        }
        return { mode: 'cached', entry: settled };
      }
    }

    // 使用条目专属 AbortController 与单个短生命周期 HTTP Range 请求解耦，
    // 防止 Chromium 探测首包后立即取消第一次请求误杀整首曲目的后台渐进缓存流。
    const initAc = new AbortController();
    const entry = {
      key,
      pluginId,
      trackId,
      songUri,
      quality,
      priority: 'active',
      state: 'initializing',
      stream: null,
      permissions: null,
      contentType: null,
      totalLength: null,
      downloadedBytes: 0,
      filePath: null,
      writerOpen: false,
      readerCount: 0,
      pendingDelete: false,
      abortController: initAc,
      downloadPromise: null,
      initPromise: null,
      waiters: new Set(),
      error: null,
      lastAccessAt: Date.now(),
      lastProgressAt: Date.now(),
      retryToken: retryToken || null,
      completedAt: 0,
    };
    entries.set(key, entry);

    let passthroughResult = null;
    let callerAbandoned = false;
    const isStale = () => disposed || entries.get(key) !== entry || initAc.signal.aborted;

    const initJob = (async () => {
      try {
        let resolved = await resolveStreamWithOptionalFallback(
          pluginId,
          trackId,
          songUri,
          quality,
          {
            forceRefresh: forceRefreshStream,
            silent: false,
          }
        );
        if (isStale()) throw makeAbortError();

        let upstream = await openUpstreamForRange(resolved, undefined, initAc.signal, 'GET');

        // 403 / 410：直链过期，失效缓存重拉一次
        if ((upstream.status === 403 || upstream.status === 410) && !isStale()) {
          try {
            upstream.body?.cancel?.();
          } catch {}
          if (typeof invalidateStream === 'function') {
            invalidateStream(pluginId, trackId, quality);
          }
          resolved = await resolveStreamWithOptionalFallback(pluginId, trackId, songUri, quality, {
            forceRefresh: true,
            silent: false,
          });
          if (isStale()) throw makeAbortError();
          upstream = await openUpstreamForRange(resolved, undefined, initAc.signal, 'GET');
        }

        if (isStale()) {
          try {
            upstream.body?.cancel?.();
          } catch {}
          throw makeAbortError();
        }

        if (!upstream.ok && upstream.status !== 206) {
          const errCode = upstream.status === 403 ? 'GEO_BLOCKED' : 'NETWORK_ERROR';
          const errStatus = upstream.status;
          try {
            upstream.body?.cancel?.();
          } catch {}

          // 若尚未走过 fallback，尝试跨插件兜底音源
          if (!resolved.isFallback && typeof resolveFallbackStream === 'function' && !isStale()) {
            const fb = await resolveFallbackStream(songUri, {
              failedPluginId: pluginId,
              errorCode: errCode,
              quality,
            }).catch(() => null);
            if (fb?.stream?.url && !isStale()) {
              const fbUpstream = await openUpstreamForRange(fb, undefined, initAc.signal, 'GET');
              if (fbUpstream.ok || fbUpstream.status === 206) {
                resolved = {
                  stream: fb.stream,
                  permissions: fb.permissions,
                  streamPluginId: fb.pluginId || pluginId,
                  isFallback: true,
                };
                upstream = fbUpstream;
              } else {
                try {
                  fbUpstream.body?.cancel?.();
                } catch {}
              }
            }
          }

          if (isStale()) {
            try {
              upstream.body?.cancel?.();
            } catch {}
            throw makeAbortError();
          }

          if (!upstream.ok && upstream.status !== 206) {
            const err = new Error(`Upstream audio server responded ${errStatus}`);
            err.code = errCode;
            err.status = errStatus;
            throw err;
          }
        }

        const totalLength = parseContentLengthHeader(upstream);
        const contentType = normalizeAudioContentType(
          upstream.headers.get('content-type'),
          resolved.stream.mimeType
        );

        // 无已知 Content-Length 或体积超过单曲上限：不写盘，直接透传给 <audio>
        if (!totalLength || totalLength > maxSingleTrackBytes) {
          if (entries.get(key) === entry) entries.delete(key);
          if (callerAbandoned) {
            try {
              upstream.body?.cancel?.();
            } catch {}
            return;
          }
          passthroughResult = { mode: 'passthrough', resolved, upstream };
          return;
        }

        entry.stream = resolved.stream;
        entry.permissions = resolved.permissions;
        entry.totalLength = totalLength;
        entry.contentType = contentType;
        evictIfNeeded(key);
        const fh = await prepareEntryFile(entry);
        if (isStale()) {
          try {
            upstream.body?.cancel?.();
          } catch {}
          entry.writerOpen = false;
          await fh.close().catch(() => {});
          await unlinkIfSafe(entry);
          throw makeAbortError();
        }
        startBackgroundDownload(entry, resolved, upstream, fh, initAc);
      } catch (err) {
        if (isStale()) throw makeAbortError();
        throw err;
      }
    })();

    // 由 initJob 自身管理失败清理与 initPromise 收尾，避免调用方提前 abort 导致条目残留或未捕获拒绝
    entry.initPromise = initJob;
    initJob
      .catch(() => {
        if (entries.get(key) === entry && entry.state === 'initializing') {
          entries.delete(key);
        }
      })
      .finally(() => {
        if (entry.initPromise === initJob) entry.initPromise = null;
      });

    try {
      await waitWithSignal(initJob, signal);
    } catch (err) {
      if (signal?.aborted) {
        callerAbandoned = true;
        if (passthroughResult?.upstream?.body) {
          try {
            passthroughResult.upstream.body.cancel?.();
          } catch {}
          passthroughResult = null;
        }
      }
      throw err;
    }

    if (passthroughResult) {
      return passthroughResult;
    }

    // 初始化完成后，如果此次请求恰好是远端 Range（例如初始化与远端探测并发），再检查一次远端透传
    const farSeek = await tryFarSeekPassthrough(entry, rangeHeader, method, signal);
    if (farSeek) return farSeek;

    return { mode: 'cached', entry };
  }

  /**
   * 后台静默预载单首即将播放的在线曲目（严格低优先级，失败静默忽略，绝不弹窗或打断播放）。
   */
  async function preloadSingleTarget(target) {
    const { pluginId, trackId, songUri, quality } = target;
    const key = makeCacheKey(pluginId, trackId, quality);

    const existing = entries.get(key);
    if (
      existing &&
      (existing.state === 'complete' ||
        existing.state === 'downloading' ||
        existing.state === 'initializing')
    ) {
      if (existing.downloadPromise) {
        await existing.downloadPromise.catch(() => {});
      }
      return;
    }

    // 确认当前曲目已经不再占用下载带宽
    if (activeKey && activeKey !== key) {
      const cur = entries.get(activeKey);
      if (cur && (cur.state === 'downloading' || cur.state === 'initializing')) {
        return;
      }
    }

    const preloadAc = new AbortController();
    const entry = {
      key,
      pluginId,
      trackId,
      songUri,
      quality,
      priority: 'preload',
      state: 'initializing',
      stream: null,
      permissions: null,
      contentType: null,
      totalLength: null,
      downloadedBytes: 0,
      filePath: null,
      writerOpen: false,
      readerCount: 0,
      pendingDelete: false,
      abortController: preloadAc,
      downloadPromise: null,
      initPromise: null,
      waiters: new Set(),
      error: null,
      lastAccessAt: Date.now(),
      completedAt: 0,
    };
    entries.set(key, entry);
    currentPreloadKey = key;

    let downloadReady = false;
    entry.initPromise = (async () => {
      const resolved = await resolveStreamWithOptionalFallback(
        pluginId,
        trackId,
        songUri,
        quality,
        { forceRefresh: false, silent: true }
      );
      if (!resolved || disposed || entries.get(key) !== entry || preloadAc.signal.aborted) {
        if (!resolved && !preloadAc.signal.aborted && !disposed) {
          failedPreloadUntil.set(key, Date.now() + FAILED_PRELOAD_COOLDOWN_MS);
        }
        if (entries.get(key) === entry) entries.delete(key);
        return;
      }

      // 再次确认未被用户新切歌抢占
      if (activeKey && activeKey !== key) {
        const cur = entries.get(activeKey);
        if (cur && (cur.state === 'downloading' || cur.state === 'initializing')) {
          if (entries.get(key) === entry) entries.delete(key);
          return;
        }
      }

      const upstream = await openUpstreamForRange(resolved, undefined, preloadAc.signal, 'GET');
      if (
        (!upstream.ok && upstream.status !== 206) ||
        preloadAc.signal.aborted ||
        disposed ||
        entries.get(key) !== entry
      ) {
        try {
          upstream.body?.cancel?.();
        } catch {}
        if (!preloadAc.signal.aborted && !disposed) {
          failedPreloadUntil.set(key, Date.now() + FAILED_PRELOAD_COOLDOWN_MS);
        }
        if (entries.get(key) === entry) entries.delete(key);
        return;
      }

      const totalLength = parseContentLengthHeader(upstream);
      if (!totalLength || totalLength > maxSingleTrackBytes) {
        try {
          upstream.body?.cancel?.();
        } catch {}
        failedPreloadUntil.set(key, Date.now() + FAILED_PRELOAD_COOLDOWN_MS);
        if (entries.get(key) === entry) entries.delete(key);
        return;
      }

      entry.stream = resolved.stream;
      entry.permissions = resolved.permissions;
      entry.totalLength = totalLength;
      entry.contentType = normalizeAudioContentType(
        upstream.headers.get('content-type'),
        resolved.stream.mimeType
      );
      evictIfNeeded(key);
      const fh = await prepareEntryFile(entry);
      if (disposed || entries.get(key) !== entry || preloadAc.signal.aborted) {
        try {
          upstream.body?.cancel?.();
        } catch {}
        entry.writerOpen = false;
        await fh.close().catch(() => {});
        await unlinkIfSafe(entry);
        return;
      }
      startBackgroundDownload(entry, resolved, upstream, fh, preloadAc);
      downloadReady = true;
    })();

    try {
      await entry.initPromise;
      entry.initPromise = null;
      if (downloadReady && entry.downloadPromise) {
        await entry.downloadPromise;
        if (entry.state === 'failed' && !preloadAc.signal.aborted) {
          failedPreloadUntil.set(key, Date.now() + FAILED_PRELOAD_COOLDOWN_MS);
        }
      }
    } catch (err) {
      // 主动取消（切歌/改队列/关闭）不计入失败冷却，避免误封有效曲目预载
      if (!preloadAc.signal.aborted && err?.name !== 'AbortError' && !disposed) {
        failedPreloadUntil.set(key, Date.now() + FAILED_PRELOAD_COOLDOWN_MS);
      }
      if (entries.get(key) === entry && entry.state !== 'complete') {
        entries.delete(key);
      }
    } finally {
      entry.initPromise = null;
      if (currentPreloadKey === key) currentPreloadKey = null;
    }
  }

  function schedulePreloadPump(delayMs = 150) {
    if (disposed) return;
    if (preloadTimer) clearTimeout(preloadTimer);
    preloadTimer = setTimeout(() => {
      preloadTimer = null;
      void runPreloadPump();
    }, delayMs);
  }

  async function runPreloadPump() {
    if (preloadPumpRunning || disposed) return;
    preloadPumpRunning = true;
    const attempted = new Set();
    try {
      while (!disposed) {
        // 若当前播放的在线曲目尚未下完，暂停预载把全部带宽留给当前曲目
        if (activeKey) {
          const cur = entries.get(activeKey);
          if (cur && (cur.state === 'downloading' || cur.state === 'initializing')) {
            break;
          }
        }

        const now = Date.now();
        // 找出下一首尚未缓存且未处于失败冷却期的待预载曲目
        const nextTarget = upcomingTargets.find((t) => {
          const k = makeCacheKey(t.pluginId, t.trackId, t.quality);
          if (attempted.has(k)) return false;
          const cooldown = failedPreloadUntil.get(k);
          if (cooldown && cooldown > now) return false;
          if (cooldown) failedPreloadUntil.delete(k);
          const e = entries.get(k);
          return (
            !e ||
            (e.state !== 'complete' && e.state !== 'downloading' && e.state !== 'initializing')
          );
        });
        if (!nextTarget) break;

        attempted.add(makeCacheKey(nextTarget.pluginId, nextTarget.trackId, nextTarget.quality));
        await preloadSingleTarget(nextTarget);
      }
    } finally {
      preloadPumpRunning = false;
    }
  }

  /**
   * 渲染进程同步当前曲目与即将播放的下一首列表（支持顺序/循环/随机/单曲循环）。
   */
  function setPrefetchQueue(currentSongUri, upcomingSongs = []) {
    if (disposed) return;
    const prevSongUri = activeSongUri;
    activeSongUri = typeof currentSongUri === 'string' && currentSongUri ? currentSongUri : null;

    const parsedCur = activeSongUri ? parseTrackUri(activeSongUri) : null;
    if (parsedCur) {
      const defaultKey = makeCacheKey(parsedCur.pluginId, parsedCur.trackId, 'default');
      const existingActive = activeKey ? entries.get(activeKey) : null;
      if (
        existingActive &&
        existingActive.pluginId === parsedCur.pluginId &&
        existingActive.trackId === parsedCur.trackId
      ) {
        // 保留当前播放条目实际使用的音质 key，不被 'default' 覆盖
      } else {
        let matchedKey = null;
        for (const [k, e] of entries) {
          if (
            e.pluginId === parsedCur.pluginId &&
            e.trackId === parsedCur.trackId &&
            (e.state === 'downloading' || e.state === 'initializing' || e.state === 'complete')
          ) {
            matchedKey = k;
            break;
          }
        }
        activeKey = matchedKey || defaultKey;
      }
    } else {
      activeKey = null;
    }

    const nextList = [];
    const seen = new Set(activeSongUri ? [activeSongUri] : []);
    for (const song of Array.isArray(upcomingSongs) ? upcomingSongs : []) {
      if (nextList.length >= MAX_PRELOAD_UPCOMING) break;
      const uri = typeof song === 'string' ? song : song?.path || song?.uri || '';
      if (!uri || seen.has(uri)) continue;
      const parsed = parseTrackUri(uri);
      if (!parsed) continue;
      seen.add(uri);
      nextList.push({
        songUri: uri,
        pluginId: parsed.pluginId,
        trackId: parsed.trackId,
        quality: 'default',
      });
    }
    upcomingTargets = nextList;

    // 若队列中的预载目标变更且正在预载（含首包初始化阶段）一首不在新列表里的曲目，立即中止旧预载
    if (currentPreloadKey && currentPreloadKey !== activeKey) {
      const stillNeeded = upcomingTargets.some(
        (t) => makeCacheKey(t.pluginId, t.trackId, t.quality) === currentPreloadKey
      );
      if (!stillNeeded) {
        const stale = entries.get(currentPreloadKey);
        if (
          stale &&
          (stale.state === 'downloading' || stale.state === 'initializing') &&
          stale.priority === 'preload'
        ) {
          removeEntry(stale, 'queue-changed');
        }
      }
    }

    if (upcomingTargets.length === 0) return;

    // 若当前是本地曲目（不占在线带宽）或当前在线曲目已缓存完成，立即排程预载下一首
    if (!activeKey) {
      schedulePreloadPump(prevSongUri === activeSongUri ? 200 : LOCAL_PRELOAD_DELAY_MS);
    } else {
      const cur = entries.get(activeKey);
      if (cur && cur.state === 'complete') {
        schedulePreloadPump(120);
      }
    }
  }

  function invalidatePlugin(pluginId) {
    if (!pluginId) return;
    const prefix = `${pluginId}:`;
    for (const k of [...failedPreloadUntil.keys()]) {
      if (k.startsWith(prefix)) failedPreloadUntil.delete(k);
    }
    for (const [key, entry] of [...entries]) {
      if (key.startsWith(prefix)) {
        removeEntry(entry, 'plugin-invalidated');
      }
    }
  }

  function invalidateTrack(pluginId, trackId, quality) {
    const key = makeCacheKey(pluginId, trackId, quality);
    failedPreloadUntil.delete(key);
    const entry = entries.get(key);
    if (entry) removeEntry(entry, 'track-invalidated');
  }

  async function dispose() {
    disposed = true;
    if (preloadTimer) {
      clearTimeout(preloadTimer);
      preloadTimer = null;
    }
    upcomingTargets = [];
    activeKey = null;
    activeSongUri = null;
    const inflight = [];
    for (const entry of [...entries.values()]) {
      if (entry.downloadPromise) inflight.push(entry.downloadPromise);
      if (entry.initPromise) inflight.push(entry.initPromise);
      removeEntry(entry, 'disposed');
    }
    entries.clear();
    if (inflight.length > 0) {
      let timer = null;
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 1500);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    pendingDeleteEntries.clear();
    try {
      const dir = getCacheDir();
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    } catch {}
  }

  function getStats() {
    let totalBytes = 0;
    let completeCount = 0;
    let downloadingCount = 0;
    for (const e of entries.values()) {
      totalBytes += e.downloadedBytes || 0;
      if (e.state === 'complete') completeCount++;
      else if (e.state === 'downloading') downloadingCount++;
    }
    return {
      entryCount: entries.size,
      completeCount,
      downloadingCount,
      totalBytes,
      activeKey,
      upcomingCount: upcomingTargets.length,
    };
  }

  return {
    cleanupStaleFilesOnStartup,
    acquirePlaybackEntry,
    createEntryRangeBody,
    setPrefetchQueue,
    invalidatePlugin,
    invalidateTrack,
    dispose,
    getStats,
  };
}
