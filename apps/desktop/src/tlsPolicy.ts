/**
 * TLS policy — where the per-profile certificate opt-out may apply.
 *
 * The renderer-facing flag `DesktopServerProfile.allowInsecureTls` is a single
 * user decision, but three transports act on it: the main-process health probe
 * (`probe.ts`), the main-process downloader (`downloader.ts`), and Chromium
 * itself for the renderer's `fetch` / WebSocket traffic (`main.ts`). Keeping the
 * decision in one pure module means those three cannot drift apart.
 *
 * Rules:
 * - Strict by default. Anything that is not literally `true` keeps the
 *   certificate chain checked.
 * - A stored profile's persisted flag is authoritative — a renderer argument
 *   may not downgrade an already-configured server.
 * - The opt-out is scoped to the **exact origin** (`scheme://host:port`, HTTPS
 *   default port 443 normalised) of an `https:` profile the user marked. It
 *   never leaks to another host, another port, a redirect target or a mistyped
 *   address, and never applies to a plain-`http:` profile.
 *
 * Why the port matters
 * --------------------
 * A host is not a security principal on a LAN box; a *listener* is. Opting out
 * for `https://nas.local:8443` must not also trust `https://nas.local` (443,
 * usually the NAS admin UI) or `https://nas.local:9000` (a different service
 * that may be plain HTTP or a stale container). Every transport therefore
 * compares the full origin, never a bare hostname.
 */

/** The fields of `ServerProfileRecord` this policy needs. */
export interface TlsProfile {
  baseUrl: string;
  allowInsecureTls: boolean;
  /** Derived WebSocket endpoint; contributes its own TLS origin when present. */
  wsUrl?: string;
}

/** The only port an `https:`/`wss:` URL can imply without stating it. */
export const HTTPS_DEFAULT_PORT = '443';

/**
 * Canonical TLS identity of a URL: `https://<host>:<port>`, port always
 * explicit, 443 normalised in.
 *
 * `wss:` maps onto `https:` because the TLS identity of a WebSocket endpoint is
 * its HTTPS origin, not the scheme it was reached with — Electron hands the
 * `certificate-error` event a `wss://…` URL while the profile stores
 * `https://…`, and both must resolve to the same origin.
 *
 * Returns `null` for anything that is not an `https:`/`wss:` URL, or that
 * cannot be parsed. `null` never matches, so a malformed input fails closed.
 */
export function tlsOriginOf(input: string | URL): string | null {
  let url: URL;
  try {
    url = typeof input === 'string' ? new URL(input) : input;
  } catch {
    return null;
  }

  const scheme = url.protocol.toLowerCase();
  if (scheme !== 'https:' && scheme !== 'wss:') return null;

  // `URL` lowercases and brackets IPv6 hosts already; `port` is `''` exactly
  // when the URL uses the scheme's default (443 for both https: and wss:).
  const hostname = url.hostname.toLowerCase();
  if (hostname.length === 0) return null;

  const port = url.port.length > 0 ? url.port : HTTPS_DEFAULT_PORT;
  return `https://${hostname}:${port}`;
}

/**
 * The TLS origins a profile is allowed to relax, or an empty list.
 *
 * Both the HTTP base URL and the derived WebSocket URL contribute, so an
 * `https:` profile that talks `wss:` on the same listener keeps working — and
 * nothing beyond those two exact origins does.
 */
export function profileTlsOrigins(profile: TlsProfile): string[] {
  if (profile.allowInsecureTls !== true) return [];

  const origins: string[] = [];
  for (const candidate of [profile.baseUrl, profile.wsUrl]) {
    if (candidate === undefined) continue;
    const origin = tlsOriginOf(candidate);
    if (origin !== null && !origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

/**
 * Precedence for a health probe:
 * 1. a saved profile owns this exact normalized `baseUrl` → its flag wins,
 * 2. otherwise a caller-supplied `{ allowInsecureTls: true }` (the "add
 *    server" form probing a NAS before it is saved),
 * 3. otherwise strict.
 */
export function probeAllowsInsecureTls(
  baseUrl: string,
  servers: readonly TlsProfile[],
  options: unknown,
): boolean {
  const profile = servers.find((server) => server.baseUrl === baseUrl);
  if (profile) return profile.allowInsecureTls === true;

  if (options !== null && typeof options === 'object') {
    return (options as { allowInsecureTls?: unknown }).allowInsecureTls === true;
  }

  return false;
}

/**
 * Does an opted-in `https:` profile own this exact TLS origin?
 *
 * Used for the downloader (per redirect hop) and for Chromium's certificate
 * verification. The comparison is exact on host **and** port, so the opt-out
 * for `https://nas.local:8443` cannot cover `https://nas.local` (443),
 * `https://nas.local:9000`, `evil.example`, or a DNS-rebound name.
 */
export function originAllowsInsecureTls(
  url: string | URL,
  servers: readonly TlsProfile[],
): boolean {
  const origin = tlsOriginOf(url);
  if (origin === null) return false;

  return servers.some((server) => profileTlsOrigins(server).includes(origin));
}

/**
 * Should a failed certificate be trusted for this URL?
 *
 * This is the whole decision behind Electron's `certificate-error` event: the
 * event only fires after verification already failed, so there is no "already
 * trusted" case to special-case here. Anything not matching an opted-in origin
 * is refused.
 */
export function certificateErrorIsAllowed(
  url: string,
  servers: readonly TlsProfile[],
): boolean {
  return originAllowsInsecureTls(url, servers);
}
