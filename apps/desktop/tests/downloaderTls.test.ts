/**
 * Downloads from a server the user explicitly marked as self-signed.
 *
 * The health probe learned per-profile certificate verification in this change,
 * but the download transport (ticket → archive) and the auto-sync path still
 * used Node's strict default, so the one workflow the opt-in exists for — a LAN
 * NAS with a self-signed certificate — could probe green and then fail every
 * download with "self-signed certificate".
 *
 * These tests pin the transport rule: strict by default, permissive only for the
 * **exact origin** (scheme + host + port) the main process resolved to an
 * opted-in profile. Two real `node:https` listeners on the same host but
 * different ports are used, so "same hostname, different port" is exercised
 * against the real TLS stack rather than a stub.
 */

import { createServer, type Server as HttpsServer } from 'node:https';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DownloadManager } from '../src/downloader.js';
import { defaultDesktopSettings } from '../src/serverConfig.js';
import { originAllowsInsecureTls, type TlsProfile } from '../src/tlsPolicy.js';

const FIXTURES = path.join(__dirname, 'fixtures');
const PAYLOAD = Buffer.alloc(64 * 1024, 'T');

let archiveDir = '';

function makeManager(resolveAllowInsecureTls?: (url: string) => boolean): DownloadManager {
  return new DownloadManager({
    getSettings: () => ({ ...defaultDesktopSettings(), downloadDir: archiveDir }),
    emitProgress: () => undefined,
    progressIntervalMs: 0,
    ...(resolveAllowInsecureTls ? { resolveAllowInsecureTls } : {}),
  });
}

/** Stand up a self-signed HTTPS listener on `127.0.0.1:<random>`. */
async function startTlsServer(): Promise<{ server: HttpsServer; baseUrl: string }> {
  const server = createServer(
    {
      key: readFileSync(path.join(FIXTURES, 'self-signed-key.pem'), 'utf8'),
      cert: readFileSync(path.join(FIXTURES, 'self-signed-cert.pem'), 'utf8'),
    },
    (_request, response) => {
      response.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': String(PAYLOAD.length),
      });
      response.end(PAYLOAD);
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `https://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function stopServer(server: HttpsServer | HttpServer): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('DownloadManager over HTTPS (self-signed certificate)', () => {
  let server: HttpsServer;
  let baseUrl = '';

  beforeAll(async () => {
    ({ server, baseUrl } = await startTlsServer());
  });

  afterAll(async () => {
    await stopServer(server);
  });

  beforeEach(() => {
    archiveDir = mkdtempSync(path.join(os.tmpdir(), 'streamforge-dl-tls-'));
  });

  afterEach(() => {
    rmSync(archiveDir, { recursive: true, force: true });
  });

  it('rejects the certificate when no profile opted out', async () => {
    await expect(
      makeManager().download({ url: `${baseUrl}/file/ok`, fileName: 'strict.mp4' }),
    ).rejects.toThrow(/certificate/i);
    expect(existsSync(path.join(archiveDir, 'strict.mp4'))).toBe(false);
  });

  it('downloads when the resolved profile allows the self-signed certificate', async () => {
    const manager = makeManager((url) => url.startsWith(baseUrl));
    const result = await manager.download({
      url: `${baseUrl}/file/ok`,
      fileName: 'permissive.mp4',
    });

    expect(result.sizeBytes).toBe(PAYLOAD.length);
    expect(readFileSync(result.savedPath).length).toBe(PAYLOAD.length);
  });

  it('does not grant the opt-out to an https host that was not resolved', async () => {
    const manager = makeManager(() => false);
    await expect(
      manager.download({ url: `${baseUrl}/file/ok`, fileName: 'other.mp4' }),
    ).rejects.toThrow(/certificate/i);
  });

  it('never relaxes certificate checks for a plain http download', async () => {
    const plain: HttpServer = createHttpServer((_request, response) => {
      response.writeHead(200, { 'content-length': String(PAYLOAD.length) });
      response.end(PAYLOAD);
    });
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(plain.address() as AddressInfo).port}/f`;

    const result = await makeManager(() => true).download({ url, fileName: 'plain.mp4' });
    expect(result.sizeBytes).toBe(PAYLOAD.length);

    await stopServer(plain);
  });
});

/**
 * The reviewed defect: the draft resolved the opt-out by *hostname*, so a
 * profile for `https://nas.local:8443` also relaxed every other port on that
 * host. Two listeners on the same host prove the transport now re-vets each
 * request by exact origin.
 */
describe('DownloadManager scopes the TLS opt-out to one exact origin', () => {
  let optedIn: HttpsServer;
  let other: HttpsServer;
  let optedInBase = '';
  let otherBase = '';

  beforeAll(async () => {
    ({ server: optedIn, baseUrl: optedInBase } = await startTlsServer());
    ({ server: other, baseUrl: otherBase } = await startTlsServer());
  });

  afterAll(async () => {
    await stopServer(optedIn);
    await stopServer(other);
  });

  beforeEach(() => {
    archiveDir = mkdtempSync(path.join(os.tmpdir(), 'streamforge-dl-origin-'));
  });

  afterEach(() => {
    rmSync(archiveDir, { recursive: true, force: true });
  });

  /** Resolve exactly like `main.ts` does, against a real stored profile list. */
  function managerFor(profileBaseUrl: string): DownloadManager {
    const servers: TlsProfile[] = [{ baseUrl: profileBaseUrl, allowInsecureTls: true }];
    return makeManager((url) => originAllowsInsecureTls(url, servers));
  }

  it('downloads from the exact opted-in origin', async () => {
    const result = await managerFor(optedInBase).download({
      url: `${optedInBase}/file/ok`,
      fileName: 'exact.mp4',
    });
    expect(result.sizeBytes).toBe(PAYLOAD.length);
  });

  it('rejects the same host on a different port', async () => {
    // Same 127.0.0.1, different port → a different origin → still verified.
    expect(new URL(otherBase).hostname).toBe(new URL(optedInBase).hostname);
    expect(new URL(otherBase).port).not.toBe(new URL(optedInBase).port);

    await expect(
      managerFor(optedInBase).download({ url: `${otherBase}/file/ok`, fileName: 'nope.mp4' }),
    ).rejects.toThrow(/certificate/i);

    expect(readdirSync(archiveDir).filter((name) => name.startsWith('nope.mp4'))).toEqual([]);
  });

  it('rejects a hostname-only profile that does not name the port', async () => {
    // A profile on the implicit 443 must not cover a random high port.
    const hostOnly: TlsProfile[] = [{ baseUrl: 'https://127.0.0.1', allowInsecureTls: true }];
    const manager = makeManager((url) => originAllowsInsecureTls(url, hostOnly));

    await expect(
      manager.download({ url: `${optedInBase}/file/ok`, fileName: 'hostonly.mp4' }),
    ).rejects.toThrow(/certificate/i);
  });

  it('re-vets every redirect hop instead of inheriting the opt-out', async () => {
    // The opted-in listener 302s to the *other* listener (different port). The
    // first hop is allowed; the second must be verified again and fail.
    const redirector = createServer(
      {
        key: readFileSync(path.join(FIXTURES, 'self-signed-key.pem'), 'utf8'),
        cert: readFileSync(path.join(FIXTURES, 'self-signed-cert.pem'), 'utf8'),
      },
      (_request, response) => {
        response.writeHead(302, { location: `${otherBase}/file/ok` });
        response.end();
      },
    );
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    const redirectBase = `https://127.0.0.1:${(redirector.address() as AddressInfo).port}`;

    await expect(
      managerFor(redirectBase).download({ url: `${redirectBase}/file/ok`, fileName: 'hop.mp4' }),
    ).rejects.toThrow(/certificate/i);

    expect(readdirSync(archiveDir).filter((name) => name.startsWith('hop.mp4'))).toEqual([]);

    await stopServer(redirector);
  });
});
