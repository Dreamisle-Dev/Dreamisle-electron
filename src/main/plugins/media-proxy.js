// 主进程流媒体代理协议 dream-media://audio/<pluginId>/<encodedTrackId>：
// 结合 media-cache.js 实现渐进式落盘缓冲、弱网断流自动续传、远端拖动直连透传与下一首后台预载，
// 并统一附加 CORS 响应头使 Web Audio 实时 FFT 频谱与 10 段均衡器零污染工作。
import { app, protocol } from 'electron';
import path from 'node:path';
import { formatTrackUri, parseMediaUrl } from '../../../packages/dreamisle-plugin-sdk/src/index.js';
import {
  createMediaCacheManager,
  normalizeAudioContentType,
  parseByteRange,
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
import { createResumableBody, parseContentRangeStart } from './resumable-body.js';
import { scopedFetch } from './scoped-fetch.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Cache-Control': 'no-store',
};

function errorStatusForCode(code) {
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
});

registerMediaCacheHooks({
  invalidatePlugin: (pluginId) => mediaCache.invalidatePlugin(pluginId),
  dispose: () => mediaCache.dispose(),
});

export function setPluginPrefetchQueue(currentSongUri, upcomingSongs) {
  mediaCache.setPrefetchQueue(currentSongUri, upcomingSongs);
}

export function invalidatePluginMediaCache(pluginId) {
  mediaCache.invalidatePlugin(pluginId);
}

export function disposePluginMediaCache() {
  return mediaCache.dispose();
}

export function registerPluginMediaProtocol() {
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
          return new Response(null, { status: upstream.status, headers: outHeaders });
        }

        // 无 Content-Length / 超大文件的透传路径同样要扛弱网：
        // 把上游体包成按 Range 续传的自愈流，断流后从已发出的字节处接着拉。
        let body = upstream.body;
        if (body && typeof body.getReader === 'function') {
          body = createResumableBody({
            initialUpstream: upstream,
            initialOffset: parseContentRangeStart(upstream.headers.get('content-range')),
            openUpstream: (range, signal) => {
              const headers = { ...(resolved.stream.headers || {}) };
              if (range) headers.Range = range;
              return scopedFetch(resolved.stream.url, resolved.permissions, {
                method: 'GET',
                headers,
                signal,
                timeoutMs: 25000,
              });
            },
            // 直链过期（403/410）：让插件重新解析一次，并把新 url/headers 写回闭包
            refreshUpstream: async () => {
              invalidatePluginStream(pluginId, trackId, quality);
              try {
                const refreshed = await resolvePluginStream(pluginId, trackId, {
                  quality,
                  forceRefresh: true,
                });
                if (!refreshed?.stream?.url) return false;
                // 换了编码/容器就不能按字节续传了，宁可失败也不拼出损坏音频
                const prevMime = resolved.stream?.mimeType;
                const nextMime = refreshed.stream.mimeType;
                if (prevMime && nextMime && prevMime !== nextMime) return false;
                resolved.stream = refreshed.stream;
                resolved.permissions = refreshed.permissions;
                notifyRendererStreamMeta(songUri, refreshed.stream);
                return true;
              } catch {
                return false;
              }
            },
            signal: request.signal,
          });
        }

        return new Response(body, { status: upstream.status, headers: outHeaders });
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
        method === 'HEAD' ? null : mediaCache.createEntryRangeBody(entry, start, end, request.signal),
        {
          status: isRange ? 206 : 200,
          headers: outHeaders,
        }
      );
    } catch (err) {
      if (request.signal?.aborted) {
        return new Response(null, { status: 499, headers: CORS_HEADERS });
      }
      notifyRendererStreamError(songUri, err);
      emitLifecycleTrackError(songUri, err);
      return new Response(err?.message || 'Plugin stream failed', {
        status: err?.status && err.status >= 400 && err.status < 600 ? err.status : errorStatusForCode(err?.code),
        headers: CORS_HEADERS,
      });
    }
  });
}
