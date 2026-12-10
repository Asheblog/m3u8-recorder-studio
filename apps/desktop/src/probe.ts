/**
 * `/api/health` probe for a remote StreamForge server.
 *
 * Electron-free (only `node:http` / `node:https`) so the whole module can be
 * exercised from unit tests. The desktop client uses it to (a) validate a
 * profile the user just typed and (b) show a latency badge in the title bar.
 */

import http from 'node:http';
import https from 'node:https';
import { z } from 'zod';

export interface ProbeResult {
  ok: boolean;
  /** Wall-clock round trip in milliseconds; `null` when the request never completed. */
  latencyMs: number | null;
  /** `version` reported by the server, `null` when unavailable. */
  version: string | null;
  /**
   * Whether the server reports a usable recording engine.
   * `null` = the server did not report anything recognisable (unknown, not a failure).
   */
  engineAvailable: boolean | null;
  error: string | null;
  statusCode: number | null;
  probedUrl: string;
}

export interface ProbeOptions {
  /** Total timeout in ms (connect + response). Default 5000. */
  timeoutMs?: number;
  /** Abort signal from the caller (window teardown, user cancel). */
  signal?: AbortSignal;
  /**
   * Accept a self-signed / otherwise untrusted TLS certificate.
   *
   * Default `false`: for `https:` URLs the certificate chain **is** verified
   * (`rejectUnauthorized: true`), so a MITM on the LAN cannot impersonate the
   * server the user configured. Only a profile that the user explicitly marked
   * as "self-signed" (`ServerProfileSchema.allowInsecureTls`) opts out of
   * verification, and never globally — it is a per-server decision.
   */
  allowInsecureTls?: boolean;
}

/** Loose, forward-compatible view of the server's health payload. */
const HealthPayloadSchema = z
  .object({
    status: z.string().max(32).optional(),
    version: z.string().max(64).optional(),
    runtime: z.string().max(64).optional(),
    dependencies: z
      .array(
        z
          .object({
            name: z.string().max(64),
            status: z.string().max(32),
            latencyMs: z.number().nullable().optional(),
            message: z.string().max(500).nullable().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

const ENGINE_NAME_PATTERN = /m3u8|ffmpeg|engine|downloader|n_m3u8/i;

/**
 * Derive engine availability from the `dependencies[]` array.
 *
 * Returns `null` (unknown) when the server reports no matching dependency, so a
 * minimal `/api/health` implementation never looks broken.
 */
export function deriveEngineAvailability(
  dependencies: readonly { name: string; status: string }[] | undefined,
): boolean | null {
  if (!dependencies || dependencies.length === 0) return null;

  const matched = dependencies.filter((dependency) => ENGINE_NAME_PATTERN.test(dependency.name));
  if (matched.length === 0) return null;

  const okStatuses = new Set(['ok', 'degraded']);
  return matched.every((dependency) => okStatuses.has(dependency.status.toLowerCase()));
}

/** Build `<baseUrl>/api/health` from a normalized base URL. */
export function buildHealthUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/health`;
}

/**
 * Probe a StreamForge server's `/api/health` endpoint.
 *
 * Never throws for network failures: they are reported as
 * `{ ok: false, error }` so the renderer can render them inline.
 */
export async function probeServer(baseUrl: string, options: ProbeOptions = {}): Promise<ProbeResult> {
  const timeoutMs = Math.max(250, Math.min(options.timeoutMs ?? 5_000, 60_000));
  const probedUrl = buildHealthUrl(baseUrl);
  const startedAt = performance.now();

  const isHttps = probedUrl.startsWith('https:');
  const transport = isHttps ? https : http;
  // Strict by default: a certificate that does not chain to a trusted root is a
  // hard failure. Only an explicit, per-server opt-in disables verification.
  const rejectUnauthorized = options.allowInsecureTls === true ? false : true;

  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    const finish = (result: Omit<ProbeResult, 'probedUrl'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal && !options.signal.aborted) {
        options.signal.removeEventListener('abort', onAbort);
      }
      resolve({ ...result, probedUrl });
    };

    const request = transport.request(
      probedUrl,
      {
        method: 'GET',
        // Redirects are followed manually below; keep the timeout in our hands.
        headers: {
          accept: 'application/json',
          'user-agent': 'StreamForge-Desktop/health-probe',
        },
        // HTTPS: verify the chain unless this specific profile was flagged as
        // self-signed. Plain HTTP has no certificate to check.
        ...(isHttps ? { rejectUnauthorized } : {}),
        timeout: timeoutMs,
      },
      (response) => {
        const statusCode = response.statusCode ?? null;
        const chunks: Buffer[] = [];
        let bytes = 0;

        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          // Health payloads are tiny; refuse to buffer anything pathological.
          if (bytes <= 64 * 1024) chunks.push(chunk);
        });

        response.on('end', () => {
          const latencyMs = Math.round(performance.now() - startedAt);
          const body = Buffer.concat(chunks).toString('utf8');

          if (statusCode === null || statusCode < 200 || statusCode >= 300) {
            finish({
              ok: false,
              latencyMs,
              version: null,
              engineAvailable: null,
              error: `Server responded with HTTP ${statusCode ?? '???'} — is this really a StreamForge server?`,
              statusCode,
            });
            return;
          }

          let payload: unknown;
          try {
            payload = JSON.parse(body);
          } catch {
            finish({
              ok: false,
              latencyMs,
              version: null,
              engineAvailable: null,
              error: 'The health endpoint did not return JSON.',
              statusCode,
            });
            return;
          }

          const parsed = HealthPayloadSchema.safeParse(payload);
          if (!parsed.success) {
            finish({
              ok: false,
              latencyMs,
              version: null,
              engineAvailable: null,
              error: 'The health payload is missing expected fields.',
              statusCode,
            });
            return;
          }

          const status = (parsed.data.status ?? 'ok').toLowerCase();
          const engineAvailable = deriveEngineAvailability(parsed.data.dependencies);

          finish({
            ok: status !== 'error' && status !== 'down' && status !== 'failed',
            latencyMs,
            version: parsed.data.version ?? null,
            engineAvailable,
            error: status === 'ok' || status === 'degraded' ? null : `Server reports status "${status}".`,
            statusCode,
          });
        });

        response.on('error', (error: Error) => {
          finish({
            ok: false,
            latencyMs: null,
            version: null,
            engineAvailable: null,
            error: describeNetworkError(error),
            statusCode: null,
          });
        });
      },
    );

    const onAbort = (): void => {
      request.destroy();
      finish({
        ok: false,
        latencyMs: null,
        version: null,
        engineAvailable: null,
        error: 'Probe cancelled.',
        statusCode: null,
      });
    };

    const timer = setTimeout(() => {
      request.destroy();
      finish({
        ok: false,
        latencyMs: null,
        version: null,
        engineAvailable: null,
        error: `Timed out after ${timeoutMs} ms.`,
        statusCode: null,
      });
    }, timeoutMs);

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    request.on('timeout', () => {
      request.destroy();
      finish({
        ok: false,
        latencyMs: null,
        version: null,
        engineAvailable: null,
        error: `Timed out after ${timeoutMs} ms.`,
        statusCode: null,
      });
    });

    request.on('error', (error: Error) => {
      finish({
        ok: false,
        latencyMs: null,
        version: null,
        engineAvailable: null,
        error: describeNetworkError(error),
        statusCode: null,
      });
    });

    request.end();
  });
}

/** Translate Node's cryptic socket errors into language a user can act on. */
export function describeNetworkError(error: Error & { code?: string }): string {
  switch (error.code) {
    case 'ECONNREFUSED':
      return 'Connection refused — the StreamForge server is not running on that address/port.';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'Host not found — check the address or your network/DNS.';
    case 'ETIMEDOUT':
      return 'Connection timed out — the server is unreachable.';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'Network unreachable — check your VPN/LAN connection.';
    case 'ECONNRESET':
      return 'Connection reset by the server.';
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
    case 'CERT_UNTRUSTED':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return 'TLS certificate not trusted — use https:// with a valid certificate, or enable "allow self-signed certificate" for this server.';
    default:
      return error.message || 'Unknown network error.';
  }
}
