import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { IncomingMessage } from 'node:http';

/**
 * SSRF defence.
 *
 * Threat model: an authenticated (possibly low-privilege) user supplies a URL
 * that the **server** fetches — IPTV playlist sync and the IPTV logo image proxy.
 * Without validation that turns the backend into a proxy into the Docker network
 * (`http://redis:6379`, `http://169.254.169.254/latest/meta-data/`, `http://[::1]`,
 * ...).
 *
 * Defence in depth implemented here:
 * 1. protocol allow-list (`http:` / `https:` only — no `file:`, `gopher:`, `ftp:`);
 * 2. literal-IP and DNS resolution checks (`dns.lookup(..., { all: true })`) against
 *    loopback / private / link-local / CGNAT / multicast / reserved ranges for both
 *    IPv4 and IPv6 (`::1`, `fc00::/7`, `fe80::/10`, IPv4-mapped IPv6, ...);
 * 3. DNS-rebinding protection: the socket is **pinned** to the address that was
 *    validated via the `lookup` option, so a second resolution cannot swap in
 *    `127.0.0.1`;
 * 4. manual redirect handling — every hop is re-validated (a public URL that
 *    302s to `169.254.169.254` is rejected);
 * 5. response caps (bytes + content-type) enforced by {@link safeFetchBytes}.
 */

/* -------------------------------------------------------------------------- */
/* IPv4                                                                       */
/* -------------------------------------------------------------------------- */

interface Cidr4 {
  readonly label: string;
  readonly first: readonly [number, number, number, number];
  readonly bits: number;
}

const BLOCKED_IPV4: readonly Cidr4[] = [
  { label: 'this-network 0.0.0.0/8', first: [0, 0, 0, 0], bits: 8 },
  { label: 'private 10.0.0.0/8', first: [10, 0, 0, 0], bits: 8 },
  { label: 'CGNAT 100.64.0.0/10', first: [100, 64, 0, 0], bits: 10 },
  { label: 'loopback 127.0.0.0/8', first: [127, 0, 0, 0], bits: 8 },
  { label: 'link-local 169.254.0.0/16', first: [169, 254, 0, 0], bits: 16 },
  { label: 'private 172.16.0.0/12', first: [172, 16, 0, 0], bits: 12 },
  { label: 'private 192.168.0.0/16', first: [192, 168, 0, 0], bits: 16 },
  { label: 'IETF 192.0.0.0/24', first: [192, 0, 0, 0], bits: 24 },
  { label: 'TEST-NET-1 192.0.2.0/24', first: [192, 0, 2, 0], bits: 24 },
  { label: '6to4-relay 192.88.99.0/24', first: [192, 88, 99, 0], bits: 24 },
  { label: 'benchmark 198.18.0.0/15', first: [198, 18, 0, 0], bits: 15 },
  { label: 'TEST-NET-2 198.51.100.0/24', first: [198, 51, 100, 0], bits: 24 },
  { label: 'TEST-NET-3 203.0.113.0/24', first: [203, 0, 113, 0], bits: 24 },
  { label: 'multicast 224.0.0.0/4', first: [224, 0, 0, 0], bits: 4 },
  { label: 'reserved 240.0.0.0/4', first: [240, 0, 0, 0], bits: 4 },
];

function parseIpv4(value: string): [number, number, number, number] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function ipv4ToInt(octets: readonly [number, number, number, number]): number {
  return (
    ((octets[0] << 24) >>> 0) + ((octets[1] << 16) >>> 0) + ((octets[2] << 8) >>> 0) + octets[3]
  ) >>> 0;
}

function matchesCidr4(octets: readonly [number, number, number, number], cidr: Cidr4): boolean {
  const mask = cidr.bits === 0 ? 0 : (0xffffffff << (32 - cidr.bits)) >>> 0;
  return (ipv4ToInt(octets) & mask) >>> 0 === (ipv4ToInt(cidr.first) & mask) >>> 0;
}

/** Returns the reason an IPv4 address is refused, or `null` when it is public. */
export function blockedIpv4Reason(value: string): string | null {
  const octets = parseIpv4(value);
  if (!octets) return 'not a valid IPv4 address';
  for (const cidr of BLOCKED_IPV4) {
    if (matchesCidr4(octets, cidr)) return cidr.label;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* IPv6                                                                       */
/* -------------------------------------------------------------------------- */

/** Expand an IPv6 literal into its 16 bytes; `null` when malformed. */
export function parseIpv6(value: string): Uint8Array | null {
  let input = value.trim();
  // Strip a zone index: `fe80::1%eth0`.
  const zoneIndex = input.indexOf('%');
  if (zoneIndex >= 0) input = input.slice(0, zoneIndex);
  if (input.length === 0) return null;
  // Trim surrounding brackets used in URLs.
  if (input.startsWith('[') && input.endsWith(']')) input = input.slice(1, -1);

  const doubleColon = input.indexOf('::');
  if (doubleColon !== -1 && input.indexOf('::', doubleColon + 1) !== -1) return null;
  if (doubleColon === -1 && input.split(':').length !== 8) return null;

  const headPart = doubleColon === -1 ? input : input.slice(0, doubleColon);
  const tailPart = doubleColon === -1 ? '' : input.slice(doubleColon + 2);

  const headGroups = headPart.length === 0 ? [] : headPart.split(':');
  const tailGroups = tailPart.length === 0 ? [] : tailPart.split(':');

  const parseGroups = (groups: string[]): number[] | null => {
    const out: number[] = [];
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i]!;
      if (group.length === 0) return null;
      // Embedded dotted-quad must be the last group.
      if (group.includes('.')) {
        if (i !== groups.length - 1) return null;
        const embedded = parseIpv4(group);
        if (!embedded) return null;
        out.push((embedded[0] << 8) | embedded[1]);
        out.push((embedded[2] << 8) | embedded[3]);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };

  const head = parseGroups(headGroups);
  const tail = parseGroups(tailGroups);
  if (!head || !tail) return null;

  const total = head.length + tail.length;
  if (doubleColon === -1) {
    if (total !== 8) return null;
  } else if (total > 7) {
    // `::` must compress at least one group.
    return null;
  }

  const groups = [...head, ...new Array<number>(8 - total).fill(0), ...tail];
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const group = groups[i]!;
    bytes[i * 2] = (group >> 8) & 0xff;
    bytes[i * 2 + 1] = group & 0xff;
  }
  return bytes;
}

/** Returns the reason an IPv6 address is refused, or `null` when it is public. */
export function blockedIpv6Reason(value: string): string | null {
  const bytes = parseIpv6(value);
  if (!bytes) return 'not a valid IPv6 address';

  const allZero = bytes.every((byte) => byte === 0);
  if (allZero) return 'unspecified ::';

  // ::1 loopback
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return 'loopback ::1';

  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  const first10Zero = bytes.slice(0, 10).every((byte) => byte === 0);
  if (first10Zero && bytes[10] === 0xff && bytes[11] === 0xff) {
    const embedded = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
    const reason = blockedIpv4Reason(embedded);
    return reason ? `IPv4-mapped IPv6 (${embedded}): ${reason}` : null;
  }
  if (bytes.slice(0, 12).every((byte) => byte === 0)) {
    const embedded = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
    if (embedded !== '0.0.0.1' && embedded !== '0.0.0.0') {
      const reason = blockedIpv4Reason(embedded);
      return reason ? `IPv4-compatible IPv6 (${embedded}): ${reason}` : null;
    }
  }

  const b0 = bytes[0]!;
  // fc00::/7 unique-local
  if ((b0 & 0xfe) === 0xfc) return 'unique-local fc00::/7';
  // fe80::/10 link-local
  if (b0 === 0xfe && (bytes[1]! & 0xc0) === 0x80) return 'link-local fe80::/10';
  // fec0::/10 deprecated site-local
  if (b0 === 0xfe && (bytes[1]! & 0xc0) === 0xc0) return 'site-local fec0::/10';
  // ff00::/8 multicast
  if (b0 === 0xff) return 'multicast ff00::/8';
  // 100::/64 discard-only
  if (b0 === 0x01 && bytes[1] === 0x00 && bytes.slice(2, 8).every((byte) => byte === 0)) {
    return 'discard-only 100::/64';
  }
  // 2001:db8::/32 documentation
  if (b0 === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return 'documentation 2001:db8::/32';
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Hostname-level checks                                                     */
/* -------------------------------------------------------------------------- */

/** Names that resolve to loopback/link-local by convention or via /etc/hosts. */
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  'kubernetes',
  'kubernetes.default',
  'kubernetes.default.svc',
]);

const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];

/** Metadata endpoints explicitly named by every cloud provider. */
const CLOUD_METADATA_IPS: Readonly<Record<string, string>> = {
  '169.254.169.254': 'AWS/GCP/Azure/OpenStack metadata service',
  '169.254.170.2': 'ECS task metadata',
  '100.100.100.200': 'Alibaba Cloud metadata',
  '192.0.0.192': 'Oracle Cloud metadata',
  'fd00:ec2::254': 'AWS metadata over IPv6',
};

/**
 * Hostnames that are refused **even with `allowPrivate`**.
 *
 * `allowPrivate` exists so a self-hosted deployment can record from a LAN box
 * (`http://192.168.1.20/live.m3u8`). That is a deliberate, bounded relaxation — it
 * must never become a route to the cloud control plane, because the metadata
 * service hands out IAM credentials. `localhost`/`redis`/`kubernetes` stay in the
 * relaxed set (they *are* the LAN use case); the metadata names do not.
 */
const ALWAYS_BLOCKED_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

export interface SsrfOptions {
  /** Allow loopback/private targets. Only ever enable in tests / self-hosted LAN use. */
  readonly allowPrivate?: boolean;
  /** Restrict target ports; `undefined` = any. */
  readonly allowedPorts?: readonly number[];
}

/**
 * Reason a target is refused **regardless of `allowPrivate`**, or `null`.
 *
 * Cloud metadata endpoints are the highest-value SSRF target (temporary IAM
 * credentials), so they are never reachable — not even for an instance that has
 * opted into private/LAN recording.
 */
export function blockedAlwaysReason(addressOrName: string): string | null {
  const lower = addressOrName.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (lower.length === 0) return null;
  const metadata = CLOUD_METADATA_IPS[lower];
  if (metadata) return `cloud metadata endpoint (${metadata})`;
  if (ALWAYS_BLOCKED_HOSTNAMES.has(lower)) return `cloud metadata hostname "${lower}"`;
  return null;
}

export class SsrfError extends Error {
  readonly target: string;
  readonly reason: string;
  /**
   * Why the request was refused — callers map this onto a status code:
   * - `policy`    the target is a forbidden address/name (403 at the egress proxy;
   *               `SSRF_BLOCKED` over the HTTP API);
   * - `dns`       resolution failed, which is *not* a policy decision (502);
   * - `malformed` the target is not a usable http(s) URL (400).
   */
  readonly category: 'policy' | 'dns' | 'malformed';

  constructor(target: string, reason: string, category: 'policy' | 'dns' | 'malformed' = 'policy') {
    super(`Blocked request to "${target}": ${reason}`);
    this.name = 'SsrfError';
    this.target = target;
    this.reason = reason;
    this.category = category;
  }
}

/** Reason a bare IP literal is refused, or `null`. Works for IPv4 and IPv6. */
export function blockedIpReason(address: string): string | null {
  const metadata = CLOUD_METADATA_IPS[address.toLowerCase()];
  if (metadata) return `cloud metadata endpoint (${metadata})`;

  const kind = net.isIP(address);
  if (kind === 4) return blockedIpv4Reason(address);
  if (kind === 6) return blockedIpv6Reason(address);

  // `net.isIP` rejects `::1`-style literals wrapped in brackets; retry stripped.
  const stripped = address.replace(/^\[|\]$/g, '');
  const retryKind = net.isIP(stripped);
  if (retryKind === 4) return blockedIpv4Reason(stripped);
  if (retryKind === 6) return blockedIpv6Reason(stripped);

  return null;
}

/**
 * Name/literal-IP policy check for a bare host (no URL, no DNS).
 *
 * Kept separate from {@link assertHostAllowed} because the egress proxy receives a
 * `host:port` authority rather than a URL, and must reject an internal *name*
 * before it ever resolves anything.
 */
export function assertHostnameAllowed(
  hostname: string,
  options: SsrfOptions = {},
  target = hostname,
): void {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  if (lower.length === 0) throw new SsrfError(target, 'host is empty');

  // Cloud metadata is refused unconditionally: `allowPrivate` is an opt-in for
  // LAN recording, never a route to IAM credentials.
  const always = blockedAlwaysReason(lower);
  if (always !== null) {
    throw new SsrfError(target, `${lower} is not allowed (${always})`);
  }

  // IPv6 literals arrive bracketed from `URL` and from a CONNECT authority.
  const literal = lower.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) !== 0) {
    const reason = blockedIpReason(literal);
    if (reason && options.allowPrivate !== true) {
      throw new SsrfError(target, `${literal} is not allowed (${reason})`);
    }
    return;
  }

  if (options.allowPrivate === true) return;

  if (BLOCKED_HOSTNAMES.has(lower)) {
    throw new SsrfError(target, `hostname "${lower}" is not allowed (internal name)`);
  }
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
    throw new SsrfError(target, `hostname "${lower}" is not allowed (internal suffix)`);
  }
  // A single-label name (`redis`, `db`, `traefik`) always resolves inside the
  // Docker/LAN namespace. Public hosts always contain a dot.
  if (!lower.includes('.') && !lower.includes(':')) {
    throw new SsrfError(target, `hostname "${lower}" is not allowed (private DNS name)`);
  }
}

function assertPortAllowed(url: URL, options: SsrfOptions): void {
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new SsrfError(url.href, `invalid port "${url.port}"`, 'malformed');
  }
  if (options.allowedPorts && !options.allowedPorts.includes(port)) {
    throw new SsrfError(url.href, `port ${port} is not allowed`);
  }
}

export interface ResolvedTarget {
  readonly url: URL;
  /** The address the socket will be pinned to. */
  readonly address: string;
  readonly family: 4 | 6;
}

/** The pinned upstream address chosen for a validated host. */
export interface PinnedHost {
  readonly hostname: string;
  readonly address: string;
  readonly family: 4 | 6;
}

/**
 * Validate a bare hostname (from a proxy `host:port` authority) and resolve it to
 * a single pinned address.
 *
 * The pinned address is what the caller must connect to: re-resolving after the
 * check would reopen the DNS-rebinding window this function exists to close.
 */
export async function assertHostAllowed(
  hostname: string,
  options: SsrfOptions = {},
): Promise<PinnedHost> {
  assertHostnameAllowed(hostname, options, hostname);

  const bare = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(bare) !== 0) {
    return { hostname: bare, address: bare, family: net.isIP(bare) === 6 ? 6 : 4 };
  }

  let addresses: dns.LookupAddress[];
  try {
    addresses = await dns.promises.lookup(bare, { all: true, verbatim: true });
  } catch (error) {
    throw new SsrfError(
      hostname,
      `DNS lookup failed for "${bare}": ${(error as Error).message}`,
      'dns',
    );
  }
  if (addresses.length === 0) {
    throw new SsrfError(hostname, `hostname "${bare}" did not resolve`, 'dns');
  }

  for (const entry of addresses) {
    // Cloud metadata is never reachable, even with `allowPrivate` enabled: a
    // public name that resolves to `169.254.169.254` is the classic bypass.
    const always = blockedAlwaysReason(entry.address);
    if (always !== null) {
      throw new SsrfError(
        hostname,
        `hostname "${bare}" resolves to ${entry.address}, which is not allowed (${always})`,
      );
    }
    const reason = blockedIpReason(entry.address);
    if (reason && options.allowPrivate !== true) {
      throw new SsrfError(
        hostname,
        `hostname "${bare}" resolves to ${entry.address}, which is not allowed (${reason})`,
      );
    }
  }

  // Prefer a validated IPv4 address on dual-stack hosts so IPv4-only Docker
  // bridge networks do not fail with `ENETUNREACH` when DNS returns AAAA first.
  // Every returned address has already passed the policy checks above.
  const preferred = addresses.find((entry) => entry.family === 4) ?? addresses[0]!;
  return { hostname: bare, address: preferred.address, family: preferred.family === 6 ? 6 : 4 };
}

/**
 * Validate a URL for outbound server-side fetching and resolve it to a pinned
 * address. Throws {@link SsrfError} for anything suspicious.
 */
export async function assertUrlAllowed(
  rawUrl: string,
  options: SsrfOptions = {},
): Promise<ResolvedTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError(String(rawUrl).slice(0, 200), 'not a valid URL', 'malformed');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfError(url.href, `protocol "${url.protocol}" is not allowed (http/https only)`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new SsrfError(url.href, 'URL must not embed credentials');
  }

  assertPortAllowed(url, options);

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const pinned = await assertHostAllowed(hostname, options);
  return { url, address: pinned.address, family: pinned.family };
}

/* -------------------------------------------------------------------------- */
/* Manual, re-validated HTTP fetching                                        */
/* -------------------------------------------------------------------------- */

export interface FetchOptions extends SsrfOptions {
  readonly method?: 'GET' | 'HEAD';
  readonly headers?: Readonly<Record<string, string>>;
  /** Never forward caller-supplied headers outside the initial origin. */
  readonly originBoundHeaders?: boolean;
  /** Overall deadline in ms (default 15s). */
  readonly timeoutMs?: number;
  /** Maximum redirect hops (default 3). */
  readonly maxRedirects?: number;
  /** Hard cap on the response body in bytes (default 2 MiB). */
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  /** Explicit HTTP(S) CONNECT proxy; both the proxy and target are checked. */
  readonly proxyUrl?: string;
}

export interface FetchResponse {
  readonly status: number;
  readonly headers: IncomingMessage['headers'];
  readonly body: Buffer;
  readonly finalUrl: string;
  readonly truncated: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

function openProxyTunnel(
  proxy: ResolvedTarget,
  target: ResolvedTarget,
  authorization: string | undefined,
  signal: AbortSignal,
): Promise<net.Socket> {
  const proxyTls = proxy.url.protocol === 'https:';
  const proxyHost = proxy.url.hostname.replace(/^\[|\]$/g, '');
  const targetAddress = target.family === 6 ? '[' + target.address + ']' : target.address;
  const authority = targetAddress + ':' + (target.url.port || (target.url.protocol === 'https:' ? '443' : '80'));

  return new Promise((resolve, reject) => {
    const request = (proxyTls ? https : http).request({
      hostname: proxy.address,
      port: proxy.url.port || (proxyTls ? 443 : 80),
      servername: proxyTls && net.isIP(proxyHost) === 0 ? proxyHost : undefined,
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, ...(authorization === undefined ? {} : { 'proxy-authorization': authorization }) },
      agent: false,
      signal,
    });
    request.on('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error('Playlist proxy refused CONNECT (HTTP ' + response.statusCode + ')'));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    request.on('error', reject);
    request.end();
  });
}

function requestOnce(
  target: ResolvedTarget,
  options: FetchOptions,
  tunnel?: net.Socket,
): Promise<{ response: IncomingMessage; body: Buffer; truncated: boolean }> {
  const { url, address, family } = target;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const servername = isHttps && net.isIP(hostname) === 0 ? hostname : undefined;

  return new Promise((resolve, reject) => {
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname,
        port: url.port === '' ? (isHttps ? 443 : 80) : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers: {
          // Ask for identity encoding so a malicious gzip bomb cannot inflate.
          'accept-encoding': 'identity',
          'user-agent': 'M3U8RecorderStudio/0.1 (+server-side-fetch)',
          ...options.headers,
        },
        // DNS-rebinding guard: the socket connects to the address we validated.
        lookup: (_hostname, opts, callback) => {
          // `lookup` has two result shapes:
          //  * `opts.all === true`  -> `callback(null, [{ address, family }])`
          //    (what node 20+ `autoSelectFamily` / happy-eyeballs asks for);
          //  * otherwise            -> `callback(null, address, family)`.
          // Answering with the wrong shape makes node throw
          // `TypeError [ERR_INVALID_IP_ADDRESS]: Invalid IP address: undefined`.
          const cb = callback as unknown as (
            err: NodeJS.ErrnoException | null,
            addressOrList: string | dns.LookupAddress[],
            family?: number,
          ) => void;
          if (typeof opts === 'object' && opts !== null && opts.all === true) {
            cb(null, [{ address, family }]);
            return;
          }
          cb(null, address, family);
        },
        ...(tunnel === undefined
          ? { agent: false }
          : { createConnection: () => isHttps ? tls.connect({ socket: tunnel, host: hostname, servername }) : tunnel }),
        servername,
        timeout: timeoutMs,
        signal: options.signal,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let received = 0;
        let truncated = false;
        // A response can end, error, close *and* hit the byte cap; without this
        // latch the first settlement would be followed by a second `resolve`
        // (harmless) or a late `reject` that callers already awaited past.
        let settled = false;

        const finishResolve = (value: {
          response: IncomingMessage;
          body: Buffer;
          truncated: boolean;
        }): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const finishReject = (error: unknown): void => {
          if (settled) return;
          settled = true;
          reject(error);
        };

        response.on('data', (chunk: Buffer) => {
          if (truncated || settled) return;
          received += chunk.length;
          if (received > maxBytes) {
            truncated = true;
            // Keep the slice that fits so the caller can still sniff the content
            // type / playlist header; only the surplus is dropped.
            const remaining = maxBytes - (received - chunk.length);
            if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
            // Resolve *before* tearing the socket down: a live MPEG-TS / FLV
            // stream never ends on its own, so waiting for `end`/`error` after
            // `destroy()` would hang until `timeoutMs` — turning a fast
            // reachability probe into a multi-second one per channel.
            finishResolve({ response, body: Buffer.concat(chunks), truncated: true });
            response.destroy();
            request.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => finishResolve({ response, body: Buffer.concat(chunks), truncated }));
        response.on('error', (error) => {
          if (truncated) {
            finishResolve({ response, body: Buffer.concat(chunks), truncated: true });
            return;
          }
          finishReject(error);
        });
        // Some transports emit `close` without `end` (aborted upstream, HTTP/2
        // reset). Settle explicitly so the probe never waits for the deadline.
        response.on('close', () => {
          if (settled) return;
          if (truncated) {
            finishResolve({ response, body: Buffer.concat(chunks), truncated: true });
            return;
          }
          if (response.complete) {
            finishResolve({ response, body: Buffer.concat(chunks), truncated: false });
            return;
          }
          finishReject(new Error('upstream closed the connection before the response completed'));
        });
      },
    );

    request.on('timeout', () => request.destroy(new Error(`request timed out after ${timeoutMs}ms`)));
    request.on('error', reject);
    request.end();
  });
}

/**
 * Fetch a URL with full SSRF protection: every hop is re-validated before the
 * socket is opened, and the body is capped.
 */
export async function safeFetch(rawUrl: string, options: FetchOptions = {}): Promise<FetchResponse> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const deadline = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = options.signal === undefined ? deadline : AbortSignal.any([deadline, options.signal]);
  let proxy: ResolvedTarget | undefined;
  let authorization: string | undefined;
  if (options.proxyUrl !== undefined) {
    const url = new URL(options.proxyUrl);
    proxy = await assertUrlAllowed(url.origin, options);
    if (url.username !== '' || url.password !== '') {
      const credentials = decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password);
      authorization = 'Basic ' + Buffer.from(credentials).toString('base64');
    }
  }
  let currentUrl = rawUrl;
  const initialOrigin = options.originBoundHeaders ? new URL(rawUrl).origin : undefined;
  let redirects = 0;

  for (;;) {
    const target = await assertUrlAllowed(currentUrl, options);
    signal.throwIfAborted();
    const tunnel = proxy && await openProxyTunnel(proxy, target, authorization, signal);
    const requestOptions = initialOrigin !== undefined && target.url.origin !== initialOrigin
      ? { ...options, headers: {}, signal }
      : { ...options, signal };
    const { response, body, truncated } = await requestOnce(target, requestOptions, tunnel);
    const status = response.statusCode ?? 0;

    if (status >= 300 && status < 400) {
      const location = response.headers.location;
      if (typeof location !== 'string' || location.length === 0) {
        throw new SsrfError(currentUrl, `redirect ${status} without a Location header`);
      }
      if (redirects >= maxRedirects) {
        throw new SsrfError(currentUrl, `too many redirects (>${maxRedirects})`);
      }
      redirects += 1;
      // Resolve relative Locations, then loop: the next iteration re-validates
      // the new URL (protocol, host, DNS, port) before connecting.
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }

    return { status, headers: response.headers, body, finalUrl: currentUrl, truncated };
  }
}

/**
 * Fetch a remote **image** for the IPTV logo proxy.
 *
 * Enforces: http/https (via {@link safeFetch}), `content-type: image/*`, a hard
 * byte cap, and no `Content-Type` sniffing escape hatch. SVG is rejected because
 * an SVG served from our origin can execute script.
 */
export interface ImageProxyOptions extends Omit<FetchOptions, 'maxBytes'> {
  readonly maxBytes?: number;
}

export interface ImageResult {
  readonly contentType: string;
  readonly bytes: Buffer;
  readonly finalUrl: string;
}

export const IMAGE_PROXY_MAX_BYTES = 5 * 1024 * 1024;

const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

export async function safeFetchImage(rawUrl: string, options: ImageProxyOptions = {}): Promise<ImageResult> {
  const maxBytes = options.maxBytes ?? IMAGE_PROXY_MAX_BYTES;
  const result = await safeFetch(rawUrl, {
    ...options,
    maxBytes,
    headers: { accept: 'image/*', ...options.headers },
  });

  if (result.status < 200 || result.status >= 300) {
    throw new SsrfError(rawUrl, `upstream responded with HTTP ${result.status}`);
  }
  if (result.truncated) {
    throw new SsrfError(rawUrl, `image exceeds the ${maxBytes} byte limit`);
  }

  const rawContentType = result.headers['content-type'];
  const contentTypeHeader = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
  const contentType = (contentTypeHeader ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (contentType.length === 0) {
    throw new SsrfError(rawUrl, 'upstream did not send a Content-Type header');
  }
  if (contentType === 'image/svg+xml' || contentType.includes('svg')) {
    throw new SsrfError(rawUrl, 'SVG images are not allowed (they can execute script)');
  }
  if (!contentType.startsWith('image/') || !ALLOWED_IMAGE_TYPES.has(contentType)) {
    throw new SsrfError(rawUrl, `Content-Type "${contentType}" is not an allowed image type`);
  }
  if (result.body.byteLength === 0) {
    throw new SsrfError(rawUrl, 'upstream returned an empty image body');
  }

  // Magic-byte sanity check: a lying Content-Type should not reach the browser.
  if (!looksLikeImage(result.body, contentType)) {
    throw new SsrfError(rawUrl, 'response body does not look like the declared image type');
  }

  return { contentType, bytes: result.body, finalUrl: result.finalUrl };
}

function looksLikeImage(body: Buffer, contentType: string): boolean {
  if (body.byteLength < 4) return false;
  switch (contentType) {
    case 'image/png':
      return body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47;
    case 'image/jpeg':
      return body[0] === 0xff && body[1] === 0xd8;
    case 'image/gif':
      return body.subarray(0, 4).toString('latin1') === 'GIF8';
    case 'image/webp':
      return body.subarray(0, 4).toString('latin1') === 'RIFF' && body.subarray(8, 12).toString('latin1') === 'WEBP';
    case 'image/bmp':
      return body[0] === 0x42 && body[1] === 0x4d;
    case 'image/x-icon':
    case 'image/vnd.microsoft.icon':
      return body[0] === 0x00 && body[1] === 0x00 && (body[2] === 0x01 || body[2] === 0x02);
    case 'image/avif':
      return body.subarray(4, 8).toString('latin1') === 'ftyp';
    default:
      return true;
  }
}
