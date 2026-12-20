// 插件网络权限与 SSRF 校验：限制仅放行 http(s)、按 manifest.permissions.network 匹配域名，
// 并默认阻断本机回环、局域网私有 IP 及各类 IPv6 嵌入/特殊前缀（除非声明 allowLocalNetwork: true）。
import net from 'node:net';
import {
  PluginError,
  type PluginPermissions,
} from '../../../packages/dreamisle-plugin-sdk/dist/index.js';

function normalizeHostname(rawHostname: unknown): string {
  if (typeof rawHostname !== 'string') return '';
  let host = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  // 仅对 IPv6 字面量去除 zone identifier（如 fe80::1%eth0 或 URL 编码的 %25eth0）
  if (host.includes(':')) {
    const zoneIdx = host.indexOf('%');
    if (zoneIdx !== -1) host = host.slice(0, zoneIdx);
  }
  // 去除 FQDN 尾随点（如 localhost. / foo.localhost.）
  host = host.replace(/\.+$/, '');
  return host;
}

export function isPrivateIpv4(ip: unknown): boolean {
  const parts = String(ip || '')
    .split('.')
    .map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // this-network / RFC1918 / loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  // 注意：不要拦截 198.18.0.0/15（RFC 2544），桌面代理工具（Clash / Mihomo / sing-box / Surge）
  // 的 TUN Fake-IP 模式普遍使用该网段映射所有公网域名，拦截会导致插件全部断网。
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast (224/4), reserved (240/4), broadcast
  return false;
}

/**
 * 将任意合法 IPv6 字符串（含 :: 缩写及尾随点分 IPv4）展开为 8 个 16-bit 无符号整数数组。
 * 解析失败返回 null（调用方应按私网保守拦截）。
 */
function parseIpv6ToHextets(rawIp: unknown): number[] | null {
  const ip = normalizeHostname(rawIp);
  if (!ip || net.isIPv6(ip) === false) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = tok.split('.').map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(doubleColonParts[0]);
  if (!left) return null;
  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(doubleColonParts[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateIpv6(rawIp: unknown): boolean {
  const h = parseIpv6ToHextets(rawIp);
  if (!h) return true; // 异常 IPv6 字符串保守拦截

  const allZeroPrefix =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  // :: (unspecified) & ::1 (loopback)
  if (allZeroPrefix && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
  // IPv4-compatible ::a.b.c.d / ::xxxx:yyyy
  if (allZeroPrefix) return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));

  // IPv4-mapped ::ffff:0:0/96（含 WHATWG URL 规范化后的十六进制形式 ::ffff:7f00:1）
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  }
  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  }
  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052)
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  }
  // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
  // Discard-Only 100::/64 (RFC 6666)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // 6to4 2002::/16：内嵌 IPv4 在 h[1], h[2]
  if (h[0] === 0x2002) {
    return isPrivateIpv4(hextetsToIpv4(h[1], h[2]));
  }
  // Teredo 2001:0000::/32：服务器 IPv4 在 h[2], h[3]，反码客户端 IPv4 在 h[6], h[7]
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    return (
      isPrivateIpv4(hextetsToIpv4(h[2], h[3])) ||
      isPrivateIpv4(hextetsToIpv4(h[6] ^ 0xffff, h[7] ^ 0xffff))
    );
  }
  // Benchmarking 2001:2::/48 (RFC 5180)
  if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0) return true;
  // ORCHID 2001:10::/28 (RFC 4843) & ORCHIDv2 2001:20::/28 (RFC 7343)
  if (h[0] === 0x2001 && ((h[1] & 0xfff0) === 0x0010 || (h[1] & 0xfff0) === 0x0020)) {
    return true;
  }

  // Unique Local fc00::/7
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 & deprecated site-local fec0::/10
  if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;

  return false;
}

export function isPrivateIp(rawIp: unknown): boolean {
  const ip = normalizeHostname(rawIp);
  if (!ip) return true;
  const ver = net.isIP(ip);
  if (ver === 4) return isPrivateIpv4(ip);
  if (ver === 6) return isPrivateIpv6(ip);
  return true;
}

export function isLocalOrPrivateHost(hostname: unknown): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'ip6-localhost' ||
    host === 'ip6-loopback'
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) return isPrivateIpv4(host);
  if (ipVer === 6) return isPrivateIpv6(host);
  return false;
}

export function matchesHostPattern(hostname: unknown, pattern: unknown): boolean {
  if (typeof hostname !== 'string' || typeof pattern !== 'string') return false;
  const host = normalizeHostname(hostname);
  const pat = normalizeHostname(pattern);
  if (!host || !pat) return false;
  if (pat === '*') return true;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(1); // '.example.com'
    return host.length > suffix.length && host.endsWith(suffix);
  }
  return host === pat;
}

/**
 * 严格校验插件发出的 HTTP 请求目标 URL 是否符合声明权限与防 SSRF 约束。
 */
export function assertUrlAllowed(
  urlString: unknown,
  permissions: PluginPermissions | null | undefined = {}
): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlString as string);
  } catch {
    throw new PluginError('PERMISSION_DENIED', `Invalid URL: ${String(urlString)}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PluginError(
      'PERMISSION_DENIED',
      `Protocol "${parsed.protocol}" is not allowed for plugins`
    );
  }

  const allowLocal = permissions?.allowLocalNetwork === true;
  const allowInsecureHttp = permissions?.allowInsecureHttp === true;
  const isLocalHost = isLocalOrPrivateHost(parsed.hostname);

  if (parsed.protocol === 'http:' && !allowInsecureHttp && !(allowLocal && isLocalHost)) {
    throw new PluginError(
      'PERMISSION_DENIED',
      isLocalHost
        ? `Plaintext HTTP URL "${parsed.origin}" requires allowLocalNetwork or allowInsecureHttp permission`
        : `Plaintext HTTP URL "${parsed.origin}" on public host requires allowInsecureHttp permission`
    );
  }

  if (!allowLocal && isLocalHost) {
    throw new PluginError(
      'PERMISSION_DENIED',
      `Access to local/private host "${parsed.hostname}" requires allowLocalNetwork permission`
    );
  }

  const patterns = Array.isArray(permissions?.network) ? permissions.network : [];
  if (patterns.length === 0) {
    throw new PluginError(
      'PERMISSION_DENIED',
      `Plugin has no network permission for host "${parsed.hostname}"`
    );
  }

  const allowed = patterns.some((pat) => matchesHostPattern(parsed.hostname, pat));
  if (!allowed) {
    throw new PluginError(
      'PERMISSION_DENIED',
      `Host "${parsed.hostname}" is not declared in permissions.network`
    );
  }

  return parsed;
}
