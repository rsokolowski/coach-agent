import net from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';

// SSRF guard for outbound fetches whose destination is influenced by user/LLM input
// (the `web_fetch` tool). The threat model mirrors the strict YouTube allowlist in
// video/validate.ts: a prompt-injectable model must not be able to reach loopback,
// the LAN, link-local/metadata, or other internal services.

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const octets = parts.map((p) => Number(p));
  if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return true;
  const a = octets[0]!;
  const b = octets[1]!;
  const c = octets[2]!;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 127) return true; // loopback
  if (a === 10) return true; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a >= 224) return true; // multicast 224/4, reserved 240/4, broadcast 255.255.255.255
  return false;
}

// Parse a (net.isIP-validated) IPv6 string into its 8 16-bit groups, expanding `::`
// and any trailing dotted-quad. Returns null if it can't be parsed into 8 groups.
function parseIpv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%'); // strip a scope/zone id (fe80::1%eth0)
  if (zone !== -1) s = s.slice(0, zone);

  const sides = s.split('::');
  if (sides.length > 2) return null;

  const toGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const piece of part.split(':')) {
      if (piece.includes('.')) {
        const q = piece.split('.').map(Number);
        if (q.length !== 4 || q.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
        out.push(((q[0]! << 8) | q[1]!) & 0xffff, ((q[2]! << 8) | q[3]!) & 0xffff);
      } else {
        const v = parseInt(piece, 16);
        if (Number.isNaN(v)) return null;
        out.push(v & 0xffff);
      }
    }
    return out;
  };

  const head = toGroups(sides[0]!);
  if (head === null) return null;
  if (sides.length === 1) return head.length === 8 ? head : null;

  const tail = toGroups(sides[1]!);
  if (tail === null) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  return [...head, ...new Array(missing).fill(0), ...tail];
}

function isBlockedIpv6(ip: string): boolean {
  const g = parseIpv6Groups(ip);
  if (!g || g.length !== 8) return true; // can't reason about it → block
  if (g.every((x) => x === 0)) return true; // :: unspecified
  const highZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  if (highZero && g[5] === 0 && g[6] === 0 && g[7] === 1) return true; // ::1 loopback
  // IPv4-mapped (::ffff:a.b.c.d, g[5]=0xffff) and deprecated IPv4-compatible (::a.b.c.d):
  // classify by the embedded v4 so a mapped internal address can't slip through.
  if (highZero && (g[5] === 0xffff || g[5] === 0)) {
    const a = (g[6]! >> 8) & 0xff;
    const b = g[6]! & 0xff;
    const c = (g[7]! >> 8) & 0xff;
    const d = g[7]! & 0xff;
    return isBlockedIpv4(`${a}.${b}.${c}.${d}`);
  }
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  const addr = ip.replace(/^\[|\]$/g, '').trim();
  const kind = net.isIP(addr);
  if (kind === 4) return isBlockedIpv4(addr);
  if (kind === 6) return isBlockedIpv6(addr);
  return true; // not a valid IP literal → block conservatively
}

type LookupFn = (host: string) => Promise<string[]>;

const defaultLookup: LookupFn = async (host) => {
  const results = await dnsLookup(host, { all: true });
  return results.map((r) => r.address);
};

// Throws SsrfError unless `rawUrl` is an http(s) URL whose host (literal IP, or every
// DNS-resolved address) is a public address. Call this before EVERY fetch hop — a
// public URL can redirect into an internal host.
export async function assertPublicUrl(
  rawUrl: string,
  opts: { lookup?: LookupFn } = {},
): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError(`invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfError(`unsupported protocol: ${url.protocol}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) {
    throw new SsrfError(`missing host: ${rawUrl}`);
  }

  if (net.isIP(host) !== 0) {
    if (isBlockedAddress(host)) {
      throw new SsrfError(`blocked internal address: ${host}`);
    }
    return;
  }

  const lookup = opts.lookup ?? defaultLookup;
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new SsrfError(`DNS resolution failed for: ${host}`);
  }
  if (addresses.length === 0) {
    throw new SsrfError(`no addresses for: ${host}`);
  }
  for (const addr of addresses) {
    if (isBlockedAddress(addr)) {
      throw new SsrfError(`host ${host} resolves to blocked address ${addr}`);
    }
  }
}
