import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { SSRF_BLOCKED_HEADER, SsrfProxy, splitAuthority } from '../src/security/ssrfProxy.js';

/**
 * The recording child process (`N_m3u8DL-RE` + the `ffmpeg` it spawns) fetches every
 * segment, key and redirect target itself — URLs the server never inspects. The
 * egress proxy is therefore the *only* complete SSRF defence for recording, and
 * these tests exercise it against real sockets on loopback.
 */

/** Minimal HTTP client that speaks proxy protocol and returns the raw response. */
function proxyRequest(
  proxyPort: number,
  requestText: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let data = '';
    const done = (): void => {
      socket.destroy();
      const marker = data.indexOf('\r\n\r\n');
      const head = marker === -1 ? data : data.slice(0, marker);
      const body = marker === -1 ? '' : data.slice(marker + 4);
      const statusLine = head.split('\r\n')[0] ?? '';
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(statusLine)?.[1] ?? 0);
      const headers: http.IncomingHttpHeaders = {};
      for (const line of head.split('\r\n').slice(1)) {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
      }
      resolve({ status, headers, raw: data, body });
    };
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      done();
    };
    socket.setTimeout(8000, finish);
    socket.on('connect', () => socket.write(requestText));
    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf8');
    });
    // Blocked responses carry `Connection: close`, so the server closes the socket
    // after the body; waiting for that keeps 200 bodies from being truncated.
    socket.on('end', finish);
    socket.on('close', finish);
    socket.on('error', reject);
  });
}

/** An `http.request` through the proxy, returning status + body. */
function httpThroughProxy(
  proxyPort: number,
  targetUrl: string,
  method = 'GET',
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  const target = new URL(targetUrl);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method,
        // Absolute-form request URI: that is how a client addresses a forward proxy.
        path: target.href,
        headers: { host: target.host },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: response.headers,
          }),
        );
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end();
  });
}

describe('splitAuthority', () => {
  it.each([
    ['example.com:443', 'example.com', 443],
    ['127.0.0.1:8080', '127.0.0.1', 8080],
    ['[::1]:8443', '::1', 8443],
    ['example.com', 'example.com', 443],
  ])('parses %s', (authority, host, port) => {
    expect(splitAuthority(authority)).toEqual({ host, port });
  });

  it.each([[''], ['[]:443'], ['example.com:0'], ['example.com:99999'], ['example.com:abc']])(
    'rejects %j',
    (authority) => {
      expect(splitAuthority(authority)).toBeNull();
    },
  );
});

describe('SsrfProxy', () => {
  let target: http.Server;
  let targetPort = 0;
  const seenPaths: string[] = [];
  let proxy: SsrfProxy | null = null;
  let allowPrivate = false;

  beforeAll(async () => {
    target = http.createServer((request, response) => {
      seenPaths.push(request.url ?? '');
      const body = JSON.stringify({ path: request.url, host: request.headers.host });
      response.writeHead(200, { 'content-type': 'application/json', 'x-target': 'yes' });
      response.end(body);
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    targetPort = (target.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => target.close(() => resolve()));
  });

  beforeEach(async () => {
    allowPrivate = false;
    seenPaths.length = 0;
    proxy = await SsrfProxy.start({ isPrivateAllowed: () => allowPrivate });
  });

  afterEach(async () => {
    await proxy?.close();
    proxy = null;
  });

  it('listens on a random loopback port and reports it', () => {
    expect(proxy).not.toBeNull();
    expect(proxy?.port).toBeGreaterThan(0);
    expect(proxy?.url).toBe(`http://127.0.0.1:${String(proxy?.port)}`);
  });

  /* -------------------------------------------------------------------- */
  /* Blocked targets (plain HTTP forward requests)                        */
  /* -------------------------------------------------------------------- */

  it.each([
    ['loopback', () => `http://127.0.0.1:${String(targetPort)}/secret.ts`],
    ['loopback by name', () => `http://localhost:${String(targetPort)}/secret.ts`],
    ['IPv6 loopback', () => `http://[::1]:${String(targetPort)}/secret.ts`],
    ['cloud metadata', () => 'http://169.254.169.254/latest/meta-data/'],
    ['ECS metadata', () => 'http://169.254.170.2/v2/credentials'],
    ['private 10/8', () => 'http://10.0.0.1/admin'],
    ['private 192.168/16', () => 'http://192.168.1.1/'],
    ['CGNAT', () => 'http://100.64.0.1/'],
    ['IPv4-mapped loopback', () => 'http://[::ffff:127.0.0.1]/'],
  ])('refuses a plain HTTP proxy request to %s with 403', async (_label, build) => {
    const response = await proxyRequest(
      proxy?.port ?? 0,
      `GET ${build()} HTTP/1.1\r\nHost: placeholder\r\nConnection: close\r\n\r\n`,
    );
    expect(response.status).toBe(403);
    expect(response.headers[SSRF_BLOCKED_HEADER]).toBe('1');
    // Nothing reached the target server.
    expect(seenPaths).toHaveLength(0);
  });

  it('refuses an absolute `https:` request URI aimed at a private host', async () => {
    // TLS forward-proxying keeps the original hostname and pins the socket through
    // a `lookup` override; the policy check must run on that same hostname.
    const response = await proxyRequest(
      proxy?.port ?? 0,
      `GET https://127.0.0.1:${String(targetPort)}/secret.ts HTTP/1.1\r\n` +
        'Host: 127.0.0.1\r\nConnection: close\r\n\r\n',
    );
    expect(response.status).toBe(403);
    expect(response.headers[SSRF_BLOCKED_HEADER]).toBe('1');
    expect(seenPaths).toHaveLength(0);
  });

  it('refuses metadata as an internal *name* without resolving it', async () => {
    const response = await proxyRequest(
      proxy?.port ?? 0,
      'GET http://metadata.google.internal/computeMetadata/v1/ HTTP/1.1\r\n' +
        'Host: metadata.google.internal\r\nConnection: close\r\n\r\n',
    );
    expect(response.status).toBe(403);
    expect(response.headers[SSRF_BLOCKED_HEADER]).toBe('1');
  });

  it('refuses a non-http scheme', async () => {
    const response = await proxyRequest(
      proxy?.port ?? 0,
      'GET ftp://example.com/x HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n',
    );
    expect(response.status).toBe(400);
    expect(response.headers[SSRF_BLOCKED_HEADER]).toBeUndefined();
  });

  /* -------------------------------------------------------------------- */
  /* Blocked targets (CONNECT tunnels)                                    */
  /* -------------------------------------------------------------------- */

  it('refuses CONNECT to a loopback port with 403', async () => {
    const response = await proxyRequest(
      proxy?.port ?? 0,
      `CONNECT 127.0.0.1:${String(targetPort)} HTTP/1.1\r\nHost: 127.0.0.1:${String(targetPort)}\r\n\r\n`,
    );
    expect(response.status).toBe(403);
    expect(response.headers[SSRF_BLOCKED_HEADER]).toBe('1');
  });

  it('refuses CONNECT to the metadata service with 403', async () => {
    const response = await proxyRequest(
      proxy?.port ?? 0,
      'CONNECT 169.254.169.254:443 HTTP/1.1\r\nHost: 169.254.169.254:443\r\n\r\n',
    );
    expect(response.status).toBe(403);
    expect(response.headers[SSRF_BLOCKED_HEADER]).toBe('1');
    expect(response.raw).toContain('403 Forbidden');
  });

  it('refuses CONNECT with a malformed authority', async () => {
    const response = await proxyRequest(
      proxy?.port ?? 0,
      'CONNECT not-a-port:abc HTTP/1.1\r\nHost: not-a-port:abc\r\n\r\n',
    );
    expect(response.status).toBe(400);
  });

  it('refuses a request aimed back at the proxy itself (no loop)', async () => {
    const response = await proxyRequest(
      proxy?.port ?? 0,
      `GET http://127.0.0.1:${String(proxy?.port)}/loop HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
    );
    expect(response.status).toBe(403);
  });

  /* -------------------------------------------------------------------- */
  /* allowPrivate escape hatch                                            */
  /* -------------------------------------------------------------------- */

  it('proxies a loopback target once allowPrivate is on (re-read per request)', async () => {
    const url = `http://127.0.0.1:${String(targetPort)}/allowed.ts`;

    const blocked = await httpThroughProxy(proxy?.port ?? 0, url);
    expect(blocked.status).toBe(403);
    expect(seenPaths).toHaveLength(0);

    // Flip the switch: the very next request must succeed without a restart.
    allowPrivate = true;
    const allowed = await httpThroughProxy(proxy?.port ?? 0, url);
    expect(allowed.status).toBe(200);
    expect(allowed.body).toContain('/allowed.ts');
    // The Host header the origin sees is the target's, not the proxy's.
    expect(allowed.body).toContain(`127.0.0.1:${String(targetPort)}`);
    expect(allowed.headers['x-target']).toBe('yes');
    expect(seenPaths).toEqual(['/allowed.ts']);

    // ... and turning it back off blocks again immediately.
    allowPrivate = false;
    const blockedAgain = await httpThroughProxy(proxy?.port ?? 0, url);
    expect(blockedAgain.status).toBe(403);
  });

  it('still refuses the cloud metadata service while allowPrivate is on', async () => {
    // The escape hatch covers loopback/RFC1918 LAN recording; the metadata service
    // vends IAM credentials and stays blocked in every configuration.
    allowPrivate = true;

    const plain = await httpThroughProxy(
      proxy?.port ?? 0,
      'http://169.254.169.254/latest/meta-data/',
    );
    expect(plain.status).toBe(403);
    expect(plain.headers[SSRF_BLOCKED_HEADER]).toBe('1');

    const tunnel = await proxyRequest(
      proxy?.port ?? 0,
      'CONNECT 169.254.169.254:443 HTTP/1.1\r\nHost: 169.254.169.254:443\r\n\r\n',
    );
    expect(tunnel.status).toBe(403);
    expect(tunnel.headers[SSRF_BLOCKED_HEADER]).toBe('1');

    // ... while a plain loopback target is now allowed.
    const lan = await httpThroughProxy(proxy?.port ?? 0, `http://127.0.0.1:${String(targetPort)}/lan.ts`);
    expect(lan.status).toBe(200);
  });

  it('tunnels a CONNECT request once allowPrivate is on', async () => {
    allowPrivate = true;
    const socket = net.connect(proxy?.port ?? 0, '127.0.0.1');
    const head = await new Promise<string>((resolve, reject) => {
      let buffered = '';
      socket.setTimeout(5000, () => resolve(buffered));
      socket.on('connect', () => {
        socket.write(
          `CONNECT 127.0.0.1:${String(targetPort)} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${String(targetPort)}\r\n\r\n`,
        );
      });
      socket.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        if (buffered.includes('\r\n\r\n')) {
          socket.destroy();
          resolve(buffered);
        }
      });
      socket.on('error', reject);
    });
    expect(head).toContain('200 Connection Established');
  });

  /* -------------------------------------------------------------------- */
  /* Lifecycle                                                            */
  /* -------------------------------------------------------------------- */

  it('counts blocked requests and closes cleanly (idempotent)', async () => {
    await httpThroughProxy(proxy?.port ?? 0, 'http://169.254.169.254/latest/meta-data/');
    expect(proxy?.stats().blocked).toBeGreaterThanOrEqual(1);

    const port = proxy?.port ?? 0;
    await proxy?.close();
    await proxy?.close(); // must not throw

    // Nothing is listening any more.
    const refused = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('connect', () => {
        socket.destroy();
        resolve(false);
      });
      socket.on('error', () => resolve(true));
    });
    expect(refused).toBe(true);
    proxy = null;
  });
});
