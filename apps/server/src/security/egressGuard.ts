import { AppError } from '../lib/errors.js';
import { assertHostAllowed, assertUrlAllowed, SsrfError } from './ssrf.js';

/**
 * Layer 1 of the recording egress defence: **policy checks at the API boundary**.
 *
 * Two different targets must be validated before a task may be created:
 *
 * 1. the **stream URL** the recorder will fetch, and
 * 2. the **custom proxy** the user asked the recorder to route through — a proxy
 *    pointing at `127.0.0.1:6379` is an SSRF vector in its own right, because the
 *    recorder then sends the playlist request into the Docker network.
 *
 * The escape hatch is the same admin setting the IPTV feature uses
 * (`iptvAllowPrivateProxy` — "allow private/LAN recording and proxies", default
 * `false`), so there is exactly one switch to reason about.
 *
 * ## Why a DNS failure is not fatal here
 *
 * These checks run *before* the task is queued, and a task can legitimately sit in
 * the queue for a long time — so transient resolver trouble must not reject the
 * request. A resolution failure cannot be exploited either: layer 2
 * ({@link import('./ssrfProxy.js').SsrfProxy}) re-validates **every** request at
 * connect time and pins the socket to the address it just checked, so nothing that
 * fails to resolve here can ever reach a private address. Policy violations (an
 * internal literal IP, an internal hostname, a mixed answer set, a bad protocol)
 * are always rejected.
 */

/** Protocols `options.customProxy` may use (mirrors `CustomProxySchema`). */
const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:']);

/** Keep custom proxies opt-in regardless of which recording route is used. */
export function assertCustomProxyPermission(customProxy: unknown, canUseProxy: boolean, allowPrivate: boolean): void {
  if (customProxy !== undefined && !canUseProxy && !allowPrivate) {
    throw new AppError(
      'FORBIDDEN',
      'Your user group is not allowed to use a custom proxy; ask an administrator to enable it',
    );
  }
}

/**
 * Validate a recording URL. Throws {@link SsrfError} for a policy violation; a
 * DNS resolution failure is deliberately tolerated (see the module comment).
 */
export async function assertRecordingUrlAllowed(
  rawUrl: string,
  allowPrivate: boolean,
): Promise<void> {
  try {
    await assertUrlAllowed(rawUrl, { allowPrivate });
  } catch (error) {
    if (error instanceof SsrfError && error.category === 'dns') return;
    throw error;
  }
}

/**
 * Validate a user-supplied `options.customProxy` URL: scheme allow-list plus the
 * same private/loopback/metadata block-list applied to the proxy host itself.
 */
export async function assertRecorderProxyAllowed(
  rawProxy: string,
  allowPrivate: boolean,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawProxy.trim());
  } catch {
    throw new SsrfError(String(rawProxy).slice(0, 200), 'proxy is not a valid URL', 'malformed');
  }

  if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new SsrfError(
      parsed.href,
      `proxy protocol "${parsed.protocol}" is not allowed (http/https/socks5 only)`,
    );
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (hostname.length === 0) {
    throw new SsrfError(parsed.href, 'proxy URL must include a host', 'malformed');
  }

  try {
    await assertHostAllowed(hostname, { allowPrivate });
  } catch (error) {
    if (error instanceof SsrfError && error.category === 'dns') return;
    throw error;
  }
}

/**
 * Both checks in one call — the exact guard the task routes apply, factored out so
 * the recorder manager can re-run it immediately before `spawn`.
 */
export async function assertEgressAllowed(
  input: {
    readonly url: string;
    readonly customProxy?: string | undefined;
  },
  allowPrivate: boolean,
): Promise<void> {
  await assertRecordingUrlAllowed(input.url, allowPrivate);
  if (input.customProxy !== undefined) {
    await assertRecorderProxyAllowed(input.customProxy, allowPrivate);
  }
}
