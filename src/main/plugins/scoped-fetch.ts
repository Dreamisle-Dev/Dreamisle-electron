// 插件统一受限 HTTP 客户端：基于 Node 原生 http/https（支持自定义 Cookie/Referer/User-Agent 与完整 Set-Cookie，
// 避免 Electron Chromium net.fetch 拦截 Cookie 或混用宿主会话），并具备三层安全防护：
// 1. 逐跳校验 URL 权限与本地/私网黑名单；
// 2. 非 allowLocalNetwork 场景通过自定义 DNS lookup 钩子在建连前拦截所有解析到回环/私网 IP 的域名（防 DNS rebinding）；
// 3. 跨源重定向时按 Fetch 规范剥离 Cookie / Authorization / Proxy-Authorization / Referer / Origin 敏感头。
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import {
  PluginError,
  type PluginPermissions,
} from '../../../packages/dreamisle-plugin-sdk/dist/index.js';
import { assertUrlAllowed, isPrivateIp } from './permissions.js';

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NO_BODY_STATUSES = new Set([101, 204, 205, 304]);
const CROSS_ORIGIN_STRIP_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'referer',
  'origin',
  'host',
]);
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'host',
  'transfer-encoding',
  'connection',
  'upgrade',
  'proxy-authorization',
  'te',
  'keep-alive',
  'proxy-connection',
]);

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number
) => void;

type FlexibleLookupFunction = (
  hostname: string,
  options: dns.LookupOptions | LookupCallback,
  callback?: LookupCallback
) => void;

interface RedirectHopResult {
  status: number;
  ok: false;
  statusText: string;
  headers: Headers;
  body: null;
}

interface SingleHopOptions {
  method: string;
  headers: Record<string, string>;
  bodyBuf: Buffer | undefined;
  allowLocal: boolean;
  signal: AbortSignal;
  lookup: LookupFunction | undefined;
  onStreamClose: () => void;
}

export interface ReadResponseBufferOptions {
  timeoutMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal | null;
}

export interface ScopedFetchOptions {
  method?: string;
  headers?: Record<string, unknown>;
  body?: unknown;
  signal?: AbortSignal | null;
  timeoutMs?: number;
  lookup?: FlexibleLookupFunction;
}

function normalizeRequestHeaders(rawHeaders: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const seenLower = new Map<string, string>();
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (typeof k !== 'string' || v === undefined || v === null) continue;
    const key = k.trim();
    if (!key || /[\r\n]/.test(key)) continue;
    const val = String(v);
    if (/[\r\n]/.test(val)) continue;
    const lower = key.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(lower)) continue;
    const prevKey = seenLower.get(lower);
    if (prevKey !== undefined) {
      delete out[prevKey];
    }
    seenLower.set(lower, key);
    out[key] = val;
  }
  return out;
}

/**
 * 在 TCP 建连前校验 DNS 解析出的全部 IP，阻断指向回环/私网/链路本地/CGNAT 等地址的域名与 DNS rebinding。
 */
const safePublicLookup: LookupFunction = (hostname, options, callback) => {
  let cb: LookupCallback = callback;
  let opts: dns.LookupOptions | undefined = options;
  if (typeof opts === 'function') {
    cb = opts as unknown as LookupCallback;
    opts = {};
  }
  const wantAll = Boolean(opts && opts.all);
  const family = opts && (opts.family === 4 || opts.family === 6) ? opts.family : 0;

  dns.lookup(hostname, { family, all: true, verbatim: true }, (err, addresses) => {
    if (err) {
      cb(err, '');
      return;
    }
    const list = Array.isArray(addresses) ? addresses : [];
    if (list.length === 0) {
      cb(
        new PluginError(
          'NETWORK_ERROR',
          `DNS lookup returned no addresses for "${hostname}"`
        ) as unknown as NodeJS.ErrnoException,
        ''
      );
      return;
    }
    const allowedList = list.filter((entry) => !isPrivateIp(entry.address));
    if (allowedList.length === 0) {
      cb(
        new PluginError(
          'PERMISSION_DENIED',
          `Host "${hostname}" resolved to blocked local/private IP "${list[0].address}"`
        ) as unknown as NodeJS.ErrnoException,
        ''
      );
      return;
    }
    if (wantAll) {
      cb(null, allowedList);
    } else {
      cb(null, allowedList[0].address, allowedList[0].family);
    }
  });
};

// 隔离公网与本地/私网连接池，防止 allowLocalNetwork 插件的 keep-alive 连接被普通插件复用
const publicHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 32,
  lookup: safePublicLookup,
});
const publicHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 32,
  lookup: safePublicLookup,
});
const localHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
const localHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32 });

function deleteHeaderCaseInsensitive(
  headerMap: Record<string, string>,
  lowerNameSet: ReadonlySet<string>
): void {
  for (const key of Object.keys(headerMap)) {
    if (lowerNameSet.has(key.toLowerCase())) {
      delete headerMap[key];
    }
  }
}

function normalizeRequestBody(body: unknown): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  return Buffer.from(String(body), 'utf8');
}

function buildWebHeaders(rawHeaders: string[] = []): Headers {
  const headers = new Headers();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const k = rawHeaders[i];
    const v = rawHeaders[i + 1];
    try {
      headers.append(k, v);
    } catch {}
  }
  return headers;
}

function wrapDecompressionStream(
  incoming: http.IncomingMessage,
  method: string,
  headers: Headers
): ReadableStream<Uint8Array> | null {
  const status = incoming.statusCode || 200;
  if (method === 'HEAD' || NO_BODY_STATUSES.has(status) || REDIRECT_STATUSES.has(status)) {
    incoming.resume();
    return null;
  }

  const rawEnc = (headers.get('content-encoding') || '').trim().toLowerCase();
  let stream: Readable = incoming;

  if (rawEnc === 'gzip' || rawEnc === 'x-gzip') {
    stream = incoming.pipe(zlib.createGunzip());
    headers.delete('content-encoding');
    headers.delete('content-length');
  } else if (rawEnc === 'deflate') {
    stream = incoming.pipe(zlib.createInflate());
    headers.delete('content-encoding');
    headers.delete('content-length');
  } else if (rawEnc === 'br') {
    stream = incoming.pipe(zlib.createBrotliDecompress());
    headers.delete('content-encoding');
    headers.delete('content-length');
  } else if (rawEnc === 'zstd' && typeof zlib.createZstdDecompress === 'function') {
    stream = incoming.pipe(zlib.createZstdDecompress());
    headers.delete('content-encoding');
    headers.delete('content-length');
  }

  // 若上游 incoming 异常或下游取消流，确保双向清理避免 socket 泄漏与未捕获 error
  if (stream !== incoming) {
    incoming.on('error', (err) => stream.destroy(err));
    stream.on('close', () => {
      if (!incoming.destroyed) incoming.destroy();
    });
  }

  return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
}

function sendSingleHop(
  parsedUrl: URL,
  { method, headers, bodyBuf, allowLocal, signal, lookup, onStreamClose }: SingleHopOptions
): Promise<Response | RedirectHopResult> {
  return new Promise((resolve, reject) => {
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const defaultAgent = allowLocal
      ? isHttps
        ? localHttpsAgent
        : localHttpAgent
      : isHttps
        ? publicHttpsAgent
        : publicHttpAgent;

    const reqHeaders = normalizeRequestHeaders(headers);
    let hasAcceptEncoding = false;
    let hasContentLength = false;
    let hasRange = false;
    for (const k of Object.keys(reqHeaders)) {
      const lower = k.toLowerCase();
      if (lower === 'accept-encoding') hasAcceptEncoding = true;
      if (lower === 'content-length') hasContentLength = true;
      if (lower === 'range') hasRange = true;
    }
    if (!hasAcceptEncoding && !hasRange) {
      reqHeaders['Accept-Encoding'] = 'gzip, deflate, br';
    }
    if (bodyBuf !== undefined && method !== 'GET' && method !== 'HEAD' && !hasContentLength) {
      reqHeaders['Content-Length'] = String(bodyBuf.byteLength);
    }

    const reqOptions: https.RequestOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname.replace(/^\[|\]$/g, ''),
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers: reqHeaders,
      signal,
    };
    if (typeof lookup === 'function') {
      reqOptions.lookup = lookup;
      reqOptions.agent = false;
    } else {
      reqOptions.agent = defaultAgent;
    }

    let settled = false;
    const req = transport.request(reqOptions, (incoming) => {
      if (settled) {
        incoming.destroy();
        return;
      }
      settled = true;

      const status = incoming.statusCode || 200;
      const statusText = incoming.statusMessage || '';
      const webHeaders = buildWebHeaders(incoming.rawHeaders);
      const bodyStream = wrapDecompressionStream(incoming, method, webHeaders);

      // Node Web Response 构造器不允许 3xx 带 body 或非法状态码，3xx 在上层处理重定向
      if (REDIRECT_STATUSES.has(status)) {
        resolve({
          status,
          ok: false,
          statusText,
          headers: webHeaders,
          body: null,
        });
        return;
      }

      try {
        const res = new Response(bodyStream, { status, statusText, headers: webHeaders });
        if (typeof onStreamClose === 'function') {
          if (bodyStream && !incoming.destroyed && !incoming.closed && !incoming.complete) {
            incoming.once('close', onStreamClose);
          } else {
            onStreamClose();
          }
        }
        resolve(res);
      } catch (err) {
        incoming.destroy();
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    if (bodyBuf !== undefined && method !== 'GET' && method !== 'HEAD') {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

/**
 * 流式读取 Response 字节体并在超过 maxBytes 或超时时立即取消底层流，防止恶意大包导致主进程 OOM 或连接池永久卡死。
 */
export async function readResponseBufferWithLimit(
  res: Response | null | undefined,
  maxBytes: number,
  errorMessage = `HTTP response exceeded ${maxBytes} bytes limit`,
  { timeoutMs = 15000, idleTimeoutMs = 10000, signal = null }: ReadResponseBufferOptions = {}
): Promise<Buffer> {
  const rawCl = res?.headers?.get?.('content-length');
  if (rawCl) {
    const declared = Number(rawCl);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res?.body?.cancel?.();
      } catch {}
      throw new PluginError('NETWORK_ERROR', errorMessage);
    }
  }

  if (!res?.body) {
    return Buffer.alloc(0);
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;

  const readNext = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
      throw new PluginError('TIMEOUT', 'Request aborted');
    }
    let waitMs = idleTimeoutMs > 0 ? idleTimeoutMs : 0;
    if (deadline > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        throw new PluginError('TIMEOUT', 'HTTP response body read timed out');
      }
      waitMs = waitMs > 0 ? Math.min(waitMs, remaining) : remaining;
    }
    if (waitMs <= 0 && !signal) {
      return reader.read();
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    let abortErr: PluginError | null = null;
    try {
      const result = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          if (waitMs > 0) {
            timer = setTimeout(() => {
              abortErr = new PluginError('TIMEOUT', 'HTTP response body read timed out');
              reject(abortErr);
              reader.cancel().catch(() => {});
            }, waitMs);
          }
          if (signal) {
            onAbort = () => {
              abortErr = new PluginError('TIMEOUT', 'Request aborted');
              reject(abortErr);
              reader.cancel().catch(() => {});
            };
            signal.addEventListener('abort', onAbort, { once: true });
          }
        }),
      ]);
      if (abortErr) throw abortErr;
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  };

  try {
    while (true) {
      const { done, value } = await readNext();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PluginError('NETWORK_ERROR', errorMessage);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, total);
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

export async function scopedFetch(
  rawUrl: string,
  permissions: PluginPermissions | null | undefined,
  { method = 'GET', headers = {}, body, signal, timeoutMs = 15000, lookup }: ScopedFetchOptions = {}
): Promise<Response> {
  let currentParsed = assertUrlAllowed(rawUrl, permissions);
  let currentMethod = typeof method === 'string' ? method.toUpperCase() : 'GET';
  let currentBody = normalizeRequestBody(body);
  const baseHeaders = normalizeRequestHeaders(headers);
  const allowLocal = permissions?.allowLocalNetwork === true;

  // 若调用方传入自定义 lookup（如单测），非 allowLocalNetwork 仍需包裹公网 IP 校验
  const effectiveLookup: LookupFunction | undefined =
    typeof lookup === 'function'
      ? allowLocal
        ? (lookup as LookupFunction)
        : (hostname, opts, cb) => {
            let callback: LookupCallback = cb;
            let options: dns.LookupOptions | undefined = opts;
            if (typeof options === 'function') {
              callback = options as unknown as LookupCallback;
              options = {};
            }
            const wantAll = Boolean(options && options.all);
            lookup(hostname, options || {}, (err, addrOrList, family) => {
              if (err) return callback(err, '');
              const list: dns.LookupAddress[] = Array.isArray(addrOrList)
                ? addrOrList
                : [{ address: addrOrList, family: family ?? 4 }];
              const allowedList = list.filter((item) => !isPrivateIp(item.address));
              if (allowedList.length === 0) {
                return callback(
                  new PluginError(
                    'PERMISSION_DENIED',
                    `Host "${hostname}" resolved to blocked local/private IP "${list[0]?.address || ''}"`
                  ) as unknown as NodeJS.ErrnoException,
                  ''
                );
              }
              return wantAll
                ? callback(null, allowedList)
                : callback(null, allowedList[0].address, allowedList[0].family);
            });
          }
      : undefined;

  const ac = new AbortController();
  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          ac.abort();
        }, timeoutMs)
      : null;

  const onOuterAbort = (): void => ac.abort();
  let outerAbortAttached = false;
  const detachOuterAbort = (): void => {
    if (signal && outerAbortAttached) {
      outerAbortAttached = false;
      signal.removeEventListener('abort', onOuterAbort);
    }
  };
  if (signal) {
    if (signal.aborted) {
      if (timer) clearTimeout(timer);
      throw new PluginError('TIMEOUT', 'Request aborted');
    }
    signal.addEventListener('abort', onOuterAbort, { once: true });
    outerAbortAttached = true;
  }

  let headersReturned = false;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let res: Response | RedirectHopResult;
      try {
        res = await sendSingleHop(currentParsed, {
          method: currentMethod,
          headers: baseHeaders,
          bodyBuf: currentBody,
          allowLocal,
          signal: ac.signal,
          lookup: effectiveLookup,
          onStreamClose: detachOuterAbort,
        });
      } catch (err: unknown) {
        if (err instanceof PluginError) throw err;
        if (timedOut) {
          throw new PluginError('TIMEOUT', `HTTP request timed out (${timeoutMs}ms)`);
        }
        if (signal?.aborted) {
          throw new PluginError('TIMEOUT', 'Request aborted');
        }
        const nodeErr = err as NodeJS.ErrnoException | null;
        const causeDetails: { causeMessage?: string; causeCode?: string } = {};
        if (typeof nodeErr?.message === 'string' && nodeErr.message) {
          causeDetails.causeMessage = nodeErr.message;
        }
        if (typeof nodeErr?.code === 'string' && nodeErr.code) {
          causeDetails.causeCode = nodeErr.code;
        }
        throw new PluginError(
          'NETWORK_ERROR',
          nodeErr?.message || 'HTTP request failed',
          Object.keys(causeDetails).length > 0 ? causeDetails : undefined
        );
      }

      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get('location');
        if (!location) {
          detachOuterAbort();
          headersReturned = true;
          return new Response(null, {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
          });
        }
        if (hop === MAX_REDIRECTS) {
          throw new PluginError('NETWORK_ERROR', 'Too many redirects');
        }

        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentParsed.href).href;
        } catch {
          throw new PluginError('NETWORK_ERROR', `Invalid redirect location: ${location}`);
        }
        // 发起重定向请求之前即校验目标域名与私网限制，彻底阻断 SSRF
        const nextParsed = assertUrlAllowed(nextUrl, permissions);

        // 跨源（主机、端口或协议任一变化，含 HTTPS 降级）时剥离敏感头，防止凭据跨主机泄露
        if (nextParsed.origin !== currentParsed.origin) {
          deleteHeaderCaseInsensitive(baseHeaders, CROSS_ORIGIN_STRIP_HEADERS);
        } else {
          deleteHeaderCaseInsensitive(baseHeaders, new Set(['host']));
        }

        currentParsed = nextParsed;
        if (
          res.status === 303 ||
          ((res.status === 301 || res.status === 302) && currentMethod === 'POST')
        ) {
          currentMethod = 'GET';
          currentBody = undefined;
          deleteHeaderCaseInsensitive(baseHeaders, new Set(['content-type', 'content-length']));
        }
        continue;
      }

      headersReturned = true;
      return res as Response;
    }

    throw new PluginError('NETWORK_ERROR', 'Too many redirects');
  } finally {
    if (timer) clearTimeout(timer);
    // 若未返回可消费响应流，立即解绑 outer signal 防泄漏；返回流时由 incoming 'close' 解绑
    if (!headersReturned) {
      detachOuterAbort();
    }
  }
}
