import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';

import { assertHostAllowed, SsrfError } from './ssrf.js';

/**
 * Loopback **egress filtering proxy** for the recording child processes.
 *
 * ## Why this exists
 *
 * {@link import('./ssrf.js').assertUrlAllowed} only validates the *playlist* URL.
 * The recorder (`N_m3u8DL-RE`) then walks the HLS/DASH manifest and fetches every
 * segment, key and redirect target itself — hundreds of URLs the server never
 * sees. A malicious playlist (`#EXT-X-KEY:URI="http://169.254.169.254/..."`, or a
 * variant playlist pointing at `http://redis:6379`) therefore turns the recorder
 * into an SSRF gadget that the API-level check cannot stop.
 *
 * ## How it works
 *
 * `recorderManager` starts each child with `--custom-proxy http://127.0.0.1:<port>`
 * plus `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` (and their lowercase twins, with
 * `NO_PROXY` emptied) pointing at this server. Every outbound request the child
 * (and its `ffmpeg` grandchild) makes is then funnelled through here, where:
 *
 * 1. the destination `host:port` is taken from the request itself (absolute-form
 *    URI for plain HTTP, `CONNECT authority` for TLS tunnels);
 * 2. the host is validated with {@link assertHostAllowed} — literal IP checks,
 *    the internal-name block-list and a real DNS lookup that rejects loopback /
 *    private / link-local / CGNAT / multicast / reserved / cloud-metadata
 *    addresses for both IPv4 and IPv6;
 * 3. the upstream socket is opened to the **pinned IP that was just validated**,
 *    never to the hostname — so a redirect or a DNS rebinding cannot swap in
 *    `127.0.0.1` between the check and the connect;
 * 4. a blocked target gets an immediate `403` with `X-StreamForge-SSRF-Blocked: 1`
 *    and the socket is closed without any upstream traffic.
 *
 * The private-range escape hatch is the same admin setting the IPTV feature uses
 * (`iptvAllowPrivateProxy`): it is re-read on **every** request, so flipping it
 * takes effect without a restart.
 *
 * The server binds `127.0.0.1:0` (random free port) only and is `unref()`ed, so it
 * never widens the attack surface of the host's public interface and never keeps
 * the process alive on its own.
 */

/** Response header set on every blocked request (asserted by the tests). */
export const SSRF_BLOCKED_HEADER = 'x-streamforge-ssrf-blocked';

export interface SsrfProxyOptions {
  /** Re-read on every request: `true` allows loopback/private targets. */
  readonly isPrivateAllowed?: () => boolean;
  readonly log?: (message: string) => void;
  /** Bind address. Only ever `127.0.0.1` in production. */
  readonly host?: string;
  /** Timeout for the upstream TCP/TLS handshake, ms. */
  readonly upstreamConnectTimeoutMs?: number;
  /** Idle timeout for a tunnelled (`CONNECT`) socket, ms. */
  readonly idleTimeoutMs?: number;
}

export interface SsrfProxyStats {
  readonly port: number;
  readonly allowed: number;
  readonly blocked: number;
}

type PinnedDecision =
  | { readonly allowed: true; readonly address: string; readonly family: 4 | 6 }
  | {
      readonly allowed: false;
      readonly reason: string;
      /** `403` when the target violates policy, `502` when DNS failed. */
      readonly status: number;
    };

const DEFAULT_TIMEOUTS = {
  upstreamConnectMs: 10_000,
  idleMs: 120_000,
} as const;

/** Headers that must never be forwarded (RFC 7230 §6.1 connection-scoped). */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
  // Node re-frames the body itself; forwarding this verbatim would double-encode.
  'transfer-encoding',
]);

/** `host:port` / `[v6]:port` / bare `host` (defaults to 443). */
export function splitAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (trimmed.length === 0) return null;

  let host: string;
  let portText = '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return null;
    host = trimmed.slice(1, end);
    const rest = trimmed.slice(end + 1);
    if (rest.startsWith(':')) portText = rest.slice(1);
    else if (rest.length > 0) return null;
  } else {
    const colon = trimmed.lastIndexOf(':');
    if (colon === -1) {
      host = trimmed;
    } else {
      host = trimmed.slice(0, colon);
      portText = trimmed.slice(colon + 1);
    }
  }

  if (host.length === 0) return null;
  if (portText.length === 0) return { host, port: 443 };
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null;
  return { host, port };
}

function isLoopbackLiteral(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return bare === '127.0.0.1' || bare === '::1' || bare === 'localhost';
}

/**
 * `lookup` override that answers with the validated address only.
 *
 * Node calls `lookup` in two shapes (see `ssrf.ts`): with `opts.all === true` for
 * the happy-eyeballs path and the legacy `(err, address, family)` otherwise.
 * Answering with the wrong shape throws `ERR_INVALID_IP_ADDRESS: undefined`.
 */
type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  addressOrList: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

function pinnedLookup(
  address: string,
  family: 4 | 6,
): (hostname: string, options: unknown, callback: LookupCallback) => void {
  return (_hostname, options, callback) => {
    const wantsAll =
      typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true;
    if (wantsAll) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}

function forwardedRequestHeaders(
  headers: IncomingHttpHeaders,
  hostHeader: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    // The proxy's own authority must never leak to the origin.
    if (name.toLowerCase() === 'host') continue;
    out[name] = value;
  }
  out.host = hostHeader;
  out.connection = 'close';
  return out;
}

function forwardedResponseHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  out.connection = 'close';
  return out;
}

export class SsrfProxy {
  private readonly server: http.Server;
  private readonly sockets = new Set<net.Socket>();
  private readonly isPrivateAllowed: () => boolean;
  private readonly log: (message: string) => void;
  private readonly bindHost: string;
  private readonly upstreamConnectTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private closed = false;
  private boundPort = 0;
  private allowedCount = 0;
  private blockedCount = 0;

  private constructor(options: SsrfProxyOptions) {
    this.isPrivateAllowed = options.isPrivateAllowed ?? (() => false);
    this.log = options.log ?? (() => {});
    this.bindHost = options.host ?? '127.0.0.1';
    this.upstreamConnectTimeoutMs =
      options.upstreamConnectTimeoutMs ?? DEFAULT_TIMEOUTS.upstreamConnectMs;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_TIMEOUTS.idleMs;

    // Every handler is `async`; a rejected promise here would otherwise surface as
    // an `unhandledRejection`. A failing *request* must never take the server down.
    const guard = (label: string, run: () => Promise<void>, socket: net.Socket | null): void => {
      run().catch((error: unknown) => {
        this.log(`[ssrf-proxy] ${label} failed: ${(error as Error).message}`);
        if (socket !== null && !socket.destroyed) socket.destroy();
      });
    };

    this.server = http.createServer((request, response) => {
      guard('forward request', () => this.handleProxyRequest(request, response), null);
    });
    // `Expect: 100-continue` bypasses the `request` event entirely.
    this.server.on('checkContinue', (request, response) => {
      response.writeContinue();
      guard('forward request (continue)', () => this.handleProxyRequest(request, response), null);
    });
    this.server.on('connect', (request, socket, head) => {
      // The `connect` event is typed as a `Duplex`; it is always a `net.Socket`
      // for an HTTP server, and the tunnel needs `pipe`/`destroy`/`setTimeout`.
      const client = socket as net.Socket;
      guard('CONNECT', () => this.handleConnect(request, client, head), client);
    });
    // A server-level 'error' with no listener is an uncaught exception.
    this.server.on('error', (error: Error) => {
      this.log(`[ssrf-proxy] server error: ${error.message}`);
    });
    this.server.on('connection', (socket: net.Socket) => {
      this.sockets.add(socket);
      socket.on('close', () => {
        this.sockets.delete(socket);
      });
      socket.on('error', () => {
        this.sockets.delete(socket);
      });
    });
  }

  /** Start listening on a random loopback port. */
  static async start(options: SsrfProxyOptions = {}): Promise<SsrfProxy> {
    const proxy = new SsrfProxy(options);
    await proxy.listen();
    return proxy;
  }

  private async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.server.removeListener('error', onError);
        const address = this.server.address();
        this.boundPort =
          typeof address === 'object' && address !== null ? address.port : 0;
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen({ port: 0, host: this.bindHost });
    });
    // Never hold the event loop open on behalf of the proxy alone.
    this.server.unref();
    this.log(`[ssrf-proxy] listening on http://${this.bindHost}:${this.boundPort}`);
  }

  /** Assigned port (stable for the lifetime of the process). */
  get port(): number {
    return this.boundPort;
  }

  /** `http://127.0.0.1:<port>` — the value handed to the recorder. */
  get url(): string {
    return `http://${this.bindHost}:${this.boundPort}`;
  }

  stats(): SsrfProxyStats {
    return { port: this.boundPort, allowed: this.allowedCount, blocked: this.blockedCount };
  }

  /** Stop listening and tear down every live tunnel. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    const closed = new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    this.server.closeAllConnections?.();
    await closed;
    this.log(`[ssrf-proxy] closed (blocked ${this.blockedCount} request(s) in total)`);
  }

  /* ---------------------------------------------------------------------- */
  /* Policy decision                                                       */
  /* ---------------------------------------------------------------------- */

  private async decide(hostname: string, port: number): Promise<PinnedDecision> {
    // A request aimed at the proxy itself would loop forever; refuse it before
    // it can burn a socket pair, regardless of the allowPrivate setting.
    if (port === this.boundPort && isLoopbackLiteral(hostname)) {
      return { allowed: false, reason: 'refusing to proxy a request back into itself', status: 403 };
    }

    const allowPrivate = this.isPrivateAllowed();
    try {
      const pinned = await assertHostAllowed(hostname, { allowPrivate });
      return { allowed: true, address: pinned.address, family: pinned.family };
    } catch (error) {
      if (error instanceof SsrfError) {
        return {
          allowed: false,
          reason: error.reason,
          status: error.category === 'dns' ? 502 : 403,
        };
      }
      return { allowed: false, reason: (error as Error).message, status: 502 };
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Plain HTTP proxying (absolute-form request URI)                       */
  /* ---------------------------------------------------------------------- */

  private async handleProxyRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const rawTarget = request.url ?? '';

    let target: URL;
    try {
      target = new URL(rawTarget);
    } catch {
      this.replyBlockedHttp(response, 400, 'a forward proxy requires an absolute request URI', rawTarget, false);
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      this.replyBlockedHttp(
        response,
        400,
        `protocol "${target.protocol}" is not allowed (http/https only)`,
        rawTarget,
        false,
      );
      return;
    }

    const isTls = target.protocol === 'https:';
    const port = target.port === '' ? (isTls ? 443 : 80) : Number(target.port);
    const hostname = target.hostname.replace(/^\[|\]$/g, '');

    const decision = await this.decide(hostname, port);
    if (!decision.allowed) {
      this.replyBlockedHttp(response, decision.status, decision.reason, rawTarget, decision.status === 403);
      return;
    }
    this.allowedCount += 1;

    const transport = isTls ? https : http;
    const upstream = transport.request(
      {
        // The hostname stays the one the client asked for (so the `Host` header,
        // TLS SNI and certificate identity check are all correct), while the
        // `lookup` override pins the socket to the address that was just
        // validated: no second resolution can swap in a private IP
        // (DNS rebinding / redirect-to-metadata).
        host: hostname,
        port,
        method: request.method,
        path: `${target.pathname || '/'}${target.search}`,
        headers: forwardedRequestHeaders(request.headers, target.host),
        lookup: pinnedLookup(decision.address, decision.family),
        timeout: this.upstreamConnectTimeoutMs,
      },
      (upstreamResponse) => {
        if (this.closed || response.writableEnded) {
          upstreamResponse.destroy();
          return;
        }
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          upstreamResponse.statusMessage,
          forwardedResponseHeaders(upstreamResponse.headers),
        );
        upstreamResponse.pipe(response);
        upstreamResponse.on('error', () => response.destroy());
      },
    );

    upstream.on('timeout', () => {
      upstream.destroy(new Error('upstream connect timed out'));
    });
    upstream.on('error', (error: Error) => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      this.replyBlockedHttp(response, 502, `upstream error: ${error.message}`, rawTarget, false);
    });
    request.on('error', () => upstream.destroy());
    response.on('close', () => upstream.destroy());

    request.pipe(upstream);
  }

  private replyBlockedHttp(
    response: ServerResponse,
    status: number,
    reason: string,
    target: string,
    policyViolation: boolean,
  ): void {
    if (policyViolation) {
      this.blockedCount += 1;
      this.log(`[ssrf-proxy] BLOCKED ${target}: ${reason}`);
    }
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const body = JSON.stringify({
      error: { code: policyViolation ? 'SSRF_BLOCKED' : 'PROXY_ERROR', message: reason },
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(body)),
      'cache-control': 'no-store',
      connection: 'close',
    };
    if (policyViolation) headers[SSRF_BLOCKED_HEADER] = '1';
    response.writeHead(status, headers);
    response.end(body);
  }

  /* ---------------------------------------------------------------------- */
  /* CONNECT tunnelling (everything TLS: HLS over https, ffmpeg, ...)       */
  /* ---------------------------------------------------------------------- */

  private async handleConnect(
    request: IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    const authority = request.url ?? '';
    const clientClosed = (): void => {
      clientSocket.destroy();
    };

    clientSocket.on('error', clientClosed);
    this.sockets.add(clientSocket);
    clientSocket.on('close', () => this.sockets.delete(clientSocket));

    const parsed = splitAuthority(authority);
    if (!parsed) {
      this.replyBlockedSocket(clientSocket, 400, 'invalid CONNECT authority', authority, false);
      return;
    }

    const decision = await this.decide(parsed.host, parsed.port);
    if (!decision.allowed) {
      this.replyBlockedSocket(
        clientSocket,
        decision.status,
        decision.reason,
        authority,
        decision.status === 403,
      );
      return;
    }
    this.allowedCount += 1;

    const upstream = net.connect({
      host: decision.address,
      port: parsed.port,
      family: decision.family,
    });
    this.sockets.add(upstream);

    let established = false;
    const timer = setTimeout(() => {
      upstream.destroy(new Error('upstream connect timed out'));
    }, this.upstreamConnectTimeoutMs);
    timer.unref?.();

    upstream.once('connect', () => {
      clearTimeout(timer);
      established = true;
      clientSocket.write(
        'HTTP/1.1 200 Connection Established\r\n' +
          'Proxy-Agent: StreamForge-SSRF-Proxy\r\n\r\n',
      );
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
      clientSocket.setTimeout(this.idleTimeoutMs, () => {
        upstream.destroy();
        clientSocket.destroy();
      });
    });

    upstream.on('error', (error: Error) => {
      clearTimeout(timer);
      if (!established) {
        this.replyBlockedSocket(
          clientSocket,
          502,
          `upstream error: ${error.message}`,
          authority,
          false,
        );
        return;
      }
      clientSocket.destroy();
    });

    upstream.on('close', () => {
      this.sockets.delete(upstream);
      clientSocket.destroy();
    });
    clientSocket.on('close', () => {
      upstream.destroy();
    });
  }

  private replyBlockedSocket(
    socket: net.Socket,
    status: number,
    reason: string,
    target: string,
    policyViolation: boolean,
  ): void {
    if (policyViolation) {
      this.blockedCount += 1;
      this.log(`[ssrf-proxy] BLOCKED CONNECT ${target}: ${reason}`);
    }
    if (socket.destroyed) return;
    const body = policyViolation
      ? JSON.stringify({ error: { code: 'SSRF_BLOCKED', message: reason } })
      : JSON.stringify({ error: { code: 'PROXY_ERROR', message: reason } });
    const statusLine =
      status === 403 ? '403 Forbidden' : status === 502 ? '502 Bad Gateway' : '400 Bad Request';
    let head =
      `HTTP/1.1 ${statusLine}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Cache-Control: no-store\r\n' +
      'Connection: close\r\n';
    if (policyViolation) head += `X-StreamForge-SSRF-Blocked: 1\r\n`;
    head += `Proxy-Agent: StreamForge-SSRF-Proxy\r\n\r\n`;
    try {
      socket.end(`${head}${body}`);
    } catch {
      /* the client vanished; nothing else to do */
    }
    // Give the kernel a tick to flush before the hard close.
    setTimeout(() => socket.destroy(), 1000).unref?.();
  }
}

/** Convenience for callers that only need the proxy URL. */
export function egressProxyUrl(proxy: SsrfProxy | null | undefined): string | null {
  return proxy === null || proxy === undefined ? null : proxy.url;
}
