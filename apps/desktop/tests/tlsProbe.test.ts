/**
 * TLS verification for the health probe.
 *
 * The reviewed defect: `probeServer` hard-coded `rejectUnauthorized: false`, so
 * every `https:` probe silently accepted *any* certificate — including an
 * attacker's. These tests pin the fixed behaviour:
 *
 * - default → the self-signed server is rejected (`ok: false`, TLS error),
 * - `allowInsecureTls: true` → the same server answers `200` and `ok: true`.
 *
 * The server is a real `node:https` instance using the throwaway self-signed
 * certificate in `tests/fixtures/` (CN=streamforge-test.local,
 * SAN=DNS:localhost,IP:127.0.0.1), so the test exercises Node's TLS stack
 * end-to-end instead of mocking it.
 */

import { createServer, type Server as HttpServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probeServer } from '../src/probe.js';

const FIXTURES = path.join(__dirname, 'fixtures');

const HEALTH_BODY = JSON.stringify({
  status: 'ok',
  version: '0.1.0',
  dependencies: [{ name: 'N_m3u8DL-RE', status: 'ok' }],
});

describe('probeServer over HTTPS (self-signed certificate)', () => {
  let server: HttpServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = createServer(
      {
        key: readFileSync(path.join(FIXTURES, 'self-signed-key.pem'), 'utf8'),
        cert: readFileSync(path.join(FIXTURES, 'self-signed-cert.pem'), 'utf8'),
      },
      (request, response) => {
        if (request.url === '/api/health') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(HEALTH_BODY);
          return;
        }
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{"error":"not found"}');
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address() as AddressInfo;
    baseUrl = `https://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('verifies the certificate by default and fails on a self-signed server', async () => {
    const result = await probeServer(baseUrl, { timeoutMs: 5_000 });

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBeNull();
    // Node reports one of the trust-chain errors; the message must be actionable
    // and must NOT be a generic "unreachable" masquerade.
    expect(result.error).toMatch(/certificate/i);
    expect(result.probedUrl).toBe(`${baseUrl}/api/health`);
  });

  it('treats allowInsecureTls: false exactly like the default', async () => {
    const result = await probeServer(baseUrl, { allowInsecureTls: false, timeoutMs: 5_000 });

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBeNull();
    expect(result.error).toMatch(/certificate/i);
  });

  it('ignores a non-boolean allowInsecureTls value and stays strict', async () => {
    // Guards against a sloppy renderer sending `"false"` / `1` / `{}`; anything
    // that is not literally `true` must keep verification on.
    const result = await probeServer(baseUrl, {
      allowInsecureTls: 'yes' as unknown as boolean,
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/certificate/i);
  });

  it('succeeds with allowInsecureTls: true (explicit opt-in for a self-signed NAS)', async () => {
    const result = await probeServer(baseUrl, { allowInsecureTls: true, timeoutMs: 5_000 });

    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.version).toBe('0.1.0');
    expect(result.engineAvailable).toBe(true);
    expect(result.error).toBeNull();
    expect(result.probedUrl).toBe(`${baseUrl}/api/health`);
  });

  it('reports a certificate error that names the opt-out, not a raw OpenSSL string', async () => {
    const result = await probeServer(baseUrl, { timeoutMs: 5_000 });

    expect(result.error).toMatch(/TLS certificate not trusted/);
    expect(result.error).toMatch(/self-signed/i);
  });
});
