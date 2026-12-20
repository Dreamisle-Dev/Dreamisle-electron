// 主进程流媒体代理协议 dream-media://audio/<pluginId>/<encodedTrackId>：
// 结合 media-cache.js 实现渐进式落盘缓冲、弱网断流自动续传、远端拖动直连透传与下一首后台预载，
// 并统一附加 CORS 响应头使 Web Audio 实时 FFT 频谱与 10 段均衡器零污染工作。
import { app, protocol } from 'electron';
import path from 'node:path';
import {
  AUDIO_QUALITIES,
  formatTrackUri,
  parseMediaUrl,
} from '../../../packages/dreamisle-plugin-sdk/dist/index.js';
import {
  createMediaCacheManager,
  normalizeAudioContentType,
  parseByteRange,
  PASSTHROUGH_IDLE_TIMEOUT_MS,
  wrapStreamWithIdleTimeout,
  type MediaStreamError,
  type UpcomingSongInput,
} from './media-cache.js';
import {
  emitLifecycleTrackError,
  invalidatePluginStream,
  notifyRendererStreamError,
  notifyRendererStreamMeta,
  registerMediaCacheHooks,
  resolveFallbackPluginStream,
  resolvePluginStream,
} from './plugin-manager.js';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Cache-Control': 'no-store',
};

function errorStatusForCode(code: unknown): number {
  if (code === 'AUTH_REQUIRED') return 401;
  if (code === 'VIP_REQUIRED') return 402;
  if (code === 'GEO_BLOCKED' || code === 'PERMISSION_DENIED') return 403;
  if (code === 'NOT_FOUND') return 404;
  if (code === 'RATE_LIMITED') return 429;
  if (code === 'TIMEOUT') return 504;
  return 502;
}

const mediaCache = createMediaCacheManager({
  getCacheDir: () => path.join(app.getPath('userData'), 'audio-cache'),
  resolveStream: resolvePluginStream,
  resolveFallbackStream: resolveFallbackPluginStream,
  invalidateStream: invalidatePluginStream,
  onActiveStreamFailed: (songUri, err) => {
    notifyRendererStreamError(songUri, err);
    emitLifecycleTrackError(songUri, err);
  },
});

registerMediaCacheHooks({
  invalidatePlugin: (pluginId: string) => mediaCache.invalidatePlugin(pluginId),
  dispose: () => mediaCache.dispose(),
});

export function setPluginPrefetchQueue(
  currentSongUri: string | null | undefined,
  upcomingSongs?: UpcomingSongInput[]
): void {
  mediaCache.setPrefetchQueue(currentSongUri, upcomingSongs);
}

export function invalidatePluginMediaCache(pluginId: string): void {
  mediaCache.invalidatePlugin(pluginId);
}

export function disposePluginMediaCache(): Promise<void> {
  return mediaCache.dispose();
}

export function registerPluginMediaProtocol(): void {
  // 异步清理上次异常退出遗留的临时缓存，不阻塞启动主路径
  mediaCache.cleanupStaleFilesOnStartup().catch(() => {});

  protocol.handle('dream-media', async (request) => {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const parsed = parseMediaUrl(request.url);
    if (!parsed) {
      return new Response('Invalid media URL', { status: 400, headers: CORS_HEADERS });
    }
    let retryToken: string | null = null;
    try {
      const parsedUrlObj = new URL(request.url);
      const rawQuality = parsedUrlObj.searchParams.get('q');
      if (rawQuality && !(AUDIO_QUALITIES as readonly string[]).includes(rawQuality)) {
        return new Response('Invalid audio quality', { status: 400, headers: CORS_HEADERS });
      }
      const rawRetry = parsedUrlObj.searchParams.get('retry');
      if (rawRetry && rawRetry.length <= 32) {
        retryToken = rawRetry;
      }
    } catch {}

    const { pluginId, trackId, quality } = parsed;
    const songUri = formatTrackUri(pluginId, trackId);
    const rangeHeader = request.headers.get('range') || request.headers.get('Range') || null;
    const method = request.method === 'HEAD' ? 'HEAD' : 'GET';

    try {
      const acquired = await mediaCache.acquirePlaybackEntry({
        pluginId,
        trackId,
        songUri,
        quality,
        method,
        rangeHeader,
        signal: request.signal,
        retryToken,
      });

      if (acquired.mode === 'passthrough') {
        const { resolved, upstream } = acquired;
        const outHeaders = new Headers(CORS_HEADERS);
        outHeaders.set(
          'Content-Type',
          normalizeAudioContentType(upstream.headers.get('content-type'), resolved.stream.mimeType)
        );
        outHeaders.set('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
        const contentLength = upstream.headers.get('content-length');
        if (contentLength) outHeaders.set('Content-Length', contentLength);
        const contentRange = upstream.headers.get('content-range');
        if (contentRange) outHeaders.set('Content-Range', contentRange);

        if (method !== 'HEAD') {
          notifyRendererStreamMeta(songUri, resolved.stream);
        }

        if (method === 'HEAD') {
          try {
            upstream.body?.cancel?.();
          } catch {}
        }

        const guardedBody =
          method === 'HEAD'
            ? null
            : wrapStreamWithIdleTimeout(upstream.body, PASSTHROUGH_IDLE_TIMEOUT_MS, {
                signal: request.signal,
                onTimeout: () => {
                  const err: MediaStreamError = new Error('Upstream audio stream stalled');
                  err.code = 'TIMEOUT';
                  notifyRendererStreamError(songUri, err);
                  emitLifecycleTrackError(songUri, err);
                },
              });

        return new Response(guardedBody, {
          status: upstream.status,
          headers: outHeaders,
        });
      }

      const { entry } = acquired;
      const range = parseByteRange(rangeHeader, entry.totalLength);
      if (!range || range.invalid) {
        const errHeaders = new Headers(CORS_HEADERS);
        if (entry.totalLength) {
          errHeaders.set('Content-Range', `bytes */${entry.totalLength}`);
        }
        return new Response(null, { status: 416, headers: errHeaders });
      }

      const { start, end, isRange } = range;
      const chunkLen = end - start + 1;
      const outHeaders = new Headers(CORS_HEADERS);
      outHeaders.set('Content-Type', entry.contentType || entry.stream?.mimeType || 'audio/mpeg');
      outHeaders.set('Accept-Ranges', 'bytes');
      outHeaders.set('Content-Length', String(chunkLen));
      if (isRange) {
        outHeaders.set('Content-Range', `bytes ${start}-${end}/${entry.totalLength}`);
      }

      if (method !== 'HEAD' && entry.stream) {
        notifyRendererStreamMeta(songUri, entry.stream);
      }

      return new Response(
        method === 'HEAD'
          ? null
          : mediaCache.createEntryRangeBody(entry, start, end, request.signal),
        {
          status: isRange ? 206 : 200,
          headers: outHeaders,
        }
      );
    } catch (err: unknown) {
      const streamErr = err as
        | { name?: unknown; message?: unknown; status?: unknown; code?: unknown }
        | null
        | undefined;
      if (request.signal?.aborted || streamErr?.name === 'AbortError') {
        return new Response(null, { status: 499, headers: CORS_HEADERS });
      }
      notifyRendererStreamError(songUri, err);
      emitLifecycleTrackError(songUri, err);
      const status =
        typeof streamErr?.status === 'number' && streamErr.status >= 400 && streamErr.status < 600
          ? streamErr.status
          : errorStatusForCode(streamErr?.code);
      return new Response(String(streamErr?.message || 'Plugin stream failed'), {
        status,
        headers: CORS_HEADERS,
      });
    }
  });
}
