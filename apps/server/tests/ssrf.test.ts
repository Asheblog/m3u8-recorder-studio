import dns from 'node:dns';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  assertHostAllowed,
  assertHostnameAllowed,
  assertUrlAllowed,
  blockedAlwaysReason,
  blockedIpReason,
  blockedIpv4Reason,
  blockedIpv6Reason,
  parseIpv6,
  safeFetch,
  safeFetchImage,
  SsrfError,
} from '../src/security/ssrf.js';
import {
  assertEgressAllowed,
  assertRecorderProxyAllowed,
  assertRecordingUrlAllowed,
} from '../src/security/egressGuard.js';

/**
 * SSRF is the highest-impact weakness in a self-hosted recorder: a normal user
 * could otherwise reach the Docker network, the metadata service or `localhost`.
 * These tests enumerate the classic bypass payloads.
 */

describe('blockedIpv4Reason', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.1.2.3', 'loopback range'],
    ['10.0.0.1', 'private 10/8'],
    ['172.16.0.1', 'private 172.16/12'],
    ['172.31.255.254', 'private 172.16/12 upper bound'],
    ['192.168.1.1', 'private 192.168/16'],
    ['169.254.169.254', 'link-local / cloud metadata'],
    ['100.64.0.1', 'CGNAT'],
    ['0.0.0.0', 'this-network'],
    ['224.0.0.1', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['198.18.0.1', 'benchmark'],
  ])('blocks %s (%s)', (address) => {
    expect(blockedIpv4Reason(address)).not.toBeNull();
  });

  it.each([['8.8.8.8'], ['1.1.1.1'], ['93.184.216.34'], ['172.32.0.1']])(
    'allows public address %s',
    (address) => {
      expect(blockedIpv4Reason(address)).toBeNull();
    },
  );

  it('rejects malformed literals', () => {
    expect(blockedIpv4Reason('256.1.1.1')).not.toBeNull();
    expect(blockedIpv4Reason('1.2.3')).not.toBeNull();
    expect(blockedIpv4Reason('nonsense')).not.toBeNull();
  });
});

describe('parseIpv6', () => {
  it('expands ::1', () => {
    const bytes = parseIpv6('::1');
    expect(bytes).not.toBeNull();
    expect(bytes?.[15]).toBe(1);
    expect(bytes?.slice(0, 15).every((byte) => byte === 0)).toBe(true);
  });

  it('expands a full address', () => {
    const bytes = parseIpv6('2001:0db8:0000:0000:0000:0000:0000:0001');
    expect(bytes?.[0]).toBe(0x20);
    expect(bytes?.[1]).toBe(0x01);
    expect(bytes?.[15]).toBe(1);
  });

  it('handles an embedded IPv4 dotted quad', () => {
    const bytes = parseIpv6('::ffff:127.0.0.1');
    expect(bytes?.[10]).toBe(0xff);
    expect(bytes?.[12]).toBe(127);
    expect(bytes?.[15]).toBe(1);
  });

  it('rejects garbage', () => {
    expect(parseIpv6(':::::')).toBeNull();
    expect(parseIpv6('gggg::1')).toBeNull();
    expect(parseIpv6('1:2:3:4:5:6:7:8:9')).toBeNull();
  });
});

describe('blockedIpv6Reason', () => {
  it.each([
    ['::1', 'loopback'],
    ['::', 'unspecified'],
    ['fe80::1', 'link-local'],
    ['fc00::1', 'unique-local'],
    ['fd12:3456::1', 'unique-local'],
    ['ff02::1', 'multicast'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:10.0.0.1', 'IPv4-mapped private'],
    ['2001:db8::1', 'documentation'],
  ])('blocks %s (%s)', (address) => {
    expect(blockedIpv6Reason(address)).not.toBeNull();
  });

  it.each([['2606:4700:4700::1111'], ['2a00:1450:4001:80f::200e']])(
    'allows public address %s',
    (address) => {
      expect(blockedIpv6Reason(address)).toBeNull();
    },
  );
});

describe('blockedIpReason', () => {
  it('detects the cloud metadata endpoints by name', () => {
    expect(blockedIpReason('169.254.169.254')).toContain('metadata');
    expect(blockedIpReason('100.100.100.200')).toContain('Alibaba');
  });
});

/**
 * `allowPrivate` is an admin opt-in for LAN recording. It must never become a route
 * to the cloud metadata service, which vends temporary IAM credentials.
 */
describe('blockedAlwaysReason', () => {
  it.each([
    ['169.254.169.254'],
    ['169.254.170.2'],
    ['100.100.100.200'],
    ['192.0.0.192'],
    ['fd00:ec2::254'],
    ['metadata.google.internal'],
    ['metadata'],
    ['instance-data'],
    ['METADATA.GOOGLE.INTERNAL'],
  ])('refuses %s unconditionally', (target) => {
    expect(blockedAlwaysReason(target)).not.toBeNull();
  });

  it.each([['127.0.0.1'], ['192.168.1.1'], ['localhost'], ['redis'], ['example.com'], ['']])(
    'leaves %j to the allowPrivate policy',
    (target) => {
      expect(blockedAlwaysReason(target)).toBeNull();
    },
  );
});

describe('assertUrlAllowed', () => {
  it.each([
    ['http://127.0.0.1/admin'],
    ['http://localhost:3000/'],
    ['http://169.254.169.254/latest/meta-data/'],
    ['http://[::1]:8080/'],
    ['http://[fe80::1]/'],
    ['http://10.1.2.3/'],
    ['http://192.168.0.1/'],
    ['http://metadata.google.internal/computeMetadata/v1/'],
    ['http://redis:6379/'],
  ])('refuses %s without any network traffic', async (url) => {
    await expect(assertUrlAllowed(url)).rejects.toBeInstanceOf(SsrfError);
  });

  it.each([['file:///etc/passwd'], ['ftp://example.com/x'], ['gopher://example.com/'], ['data:text/plain,hi']])(
    'refuses the non-http protocol %s',
    async (url) => {
      await expect(assertUrlAllowed(url)).rejects.toBeInstanceOf(SsrfError);
    },
  );

  it('refuses credentials embedded in the URL', async () => {
    await expect(assertUrlAllowed('http://user:pass@8.8.8.8/')).rejects.toThrow(/credentials/);
  });

  it('refuses an unparseable URL', async () => {
    await expect(assertUrlAllowed('not a url')).rejects.toBeInstanceOf(SsrfError);
  });

  it('accepts a public IP literal and pins the address', async () => {
    const target = await assertUrlAllowed('https://1.1.1.1/dns-query');
    expect(target.address).toBe('1.1.1.1');
    expect(target.family).toBe(4);
  });

  it('honours the allowPrivate escape hatch', async () => {
    const target = await assertUrlAllowed('http://127.0.0.1:8080/x', { allowPrivate: true });
    expect(target.address).toBe('127.0.0.1');
  });

  it('enforces an allowed port list', async () => {
    await expect(assertUrlAllowed('http://1.1.1.1:6667/', { allowedPorts: [80, 443] })).rejects.toThrow(
      /port 6667/,
    );
  });

  it('classifies a malformed URL so callers can answer 400 rather than 403', async () => {
    await expect(assertUrlAllowed('not a url')).rejects.toMatchObject({ category: 'malformed' });
  });

  it('classifies a policy violation distinctly', async () => {
    await expect(assertUrlAllowed('http://169.254.169.254/')).rejects.toMatchObject({
      category: 'policy',
    });
  });
});

/**
 * `assertHostAllowed` is the entry point the egress proxy uses: it receives a bare
 * `host:port` authority (no URL, no scheme) and must return the pinned address the
 * proxy will connect to.
 */
describe('assertHostAllowed', () => {
  it('pins a public literal IP without any DNS traffic', async () => {
    const pinned = await assertHostAllowed('1.1.1.1');
    expect(pinned).toEqual({ hostname: '1.1.1.1', address: '1.1.1.1', family: 4 });
  });

  it('pins a public IPv6 literal', async () => {
    const pinned = await assertHostAllowed('2606:4700:4700::1111');
    expect(pinned.address).toBe('2606:4700:4700::1111');
    expect(pinned.family).toBe(6);
  });

  it.each([
    ['127.0.0.1', 'loopback'],
    ['0.0.0.0', 'this-network'],
    ['10.0.0.1', 'private 10/8'],
    ['172.16.0.1', 'private'],
    ['192.168.1.1', 'private'],
    ['169.254.169.254', 'metadata'],
    ['169.254.170.2', 'ECS metadata'],
    ['100.64.0.1', 'CGNAT'],
    ['::1', 'IPv6 loopback'],
    ['fe80::1', 'link-local'],
    ['fc00::1', 'unique-local'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
  ])('refuses the internal address %s (%s)', async (host) => {
    await expect(assertHostAllowed(host)).rejects.toBeInstanceOf(SsrfError);
  });

  it.each([['localhost'], ['metadata.google.internal'], ['redis'], ['kubernetes.default.svc']])(
    'refuses the internal name %s',
    async (host) => {
      await expect(assertHostAllowed(host)).rejects.toBeInstanceOf(SsrfError);
    },
  );

  it('allows the internal addresses under the allowPrivate escape hatch', async () => {
    await expect(assertHostAllowed('127.0.0.1', { allowPrivate: true })).resolves.toMatchObject({
      address: '127.0.0.1',
    });
    await expect(assertHostAllowed('localhost', { allowPrivate: true })).resolves.toMatchObject({
      hostname: 'localhost',
    });
  });

  it.each([
    ['169.254.169.254'],
    ['169.254.170.2'],
    ['100.100.100.200'],
    ['192.0.0.192'],
    ['metadata.google.internal'],
    ['fd00:ec2::254'],
  ])('refuses the cloud metadata target %s even with allowPrivate', async (host) => {
    // `allowPrivate` is an opt-in for LAN recording; the metadata service hands out
    // IAM credentials, so it stays unreachable in every configuration.
    await expect(assertHostAllowed(host, { allowPrivate: true })).rejects.toBeInstanceOf(SsrfError);
  });

  it('reports a DNS failure with its own category (not a policy block)', async () => {
    await expect(
      assertHostAllowed('this-name-does-not-exist.invalid'),
    ).rejects.toMatchObject({ category: 'dns' });
  });

  it('prefers a validated IPv4 address on dual-stack hosts while still rejecting any private entry', async () => {
    // `dns.promises.lookup` is overloaded; mocking the `{ all: true }` shape needs
    // a loose handle so TypeScript does not pick the single-address overload.
    const lookup = vi.spyOn(dns.promises, 'lookup') as unknown as {
      mockResolvedValueOnce(value: unknown): void;
      mockRestore(): void;
    };
    try {
      // IPv6 listed first, IPv4 second — both public: must pick IPv4.
      lookup.mockResolvedValueOnce([
        { address: '2606:4700:4700::1111', family: 6 },
        { address: '1.1.1.1', family: 4 },
      ]);
      await expect(assertHostAllowed('dualstack.example')).resolves.toEqual({
        hostname: 'dualstack.example',
        address: '1.1.1.1',
        family: 4,
      });

      // IPv6-only public host: must still succeed with the IPv6 address.
      lookup.mockResolvedValueOnce([{ address: '2606:4700:4700::1111', family: 6 }]);
      await expect(assertHostAllowed('v6only.example')).resolves.toEqual({
        hostname: 'v6only.example',
        address: '2606:4700:4700::1111',
        family: 6,
      });

      // Mixed public IPv4 + private IPv6: must still be refused (every entry checked).
      lookup.mockResolvedValueOnce([
        { address: 'fc00::1', family: 6 },
        { address: '1.1.1.1', family: 4 },
      ]);
      await expect(assertHostAllowed('mixed.example')).rejects.toBeInstanceOf(SsrfError);
    } finally {
      lookup.mockRestore();
    }
  });
});

describe('assertHostnameAllowed (no DNS)', () => {
  it('rejects internal names before any resolution', () => {
    expect(() => assertHostnameAllowed('localhost')).toThrow(SsrfError);
    expect(() => assertHostnameAllowed('redis')).toThrow(SsrfError);
    expect(() => assertHostnameAllowed('foo.internal')).toThrow(SsrfError);
  });

  it('accepts a public hostname without resolving it', () => {
    expect(() => assertHostnameAllowed('example.com')).not.toThrow();
  });

  it('rejects an empty host', () => {
    expect(() => assertHostnameAllowed('')).toThrow(SsrfError);
  });
});

/**
 * Layer 1 gate shared by `POST /api/tasks`, `/batch`, `PATCH /:id` and the
 * pre-spawn re-check in the recorder manager.
 */
describe('egressGuard', () => {
  it.each([
    ['http://127.0.0.1:8080/live/index.m3u8'],
    ['http://169.254.169.254/latest/meta-data'],
    ['http://10.0.0.1/x.m3u8'],
  ])('refuses the recording URL %s', async (url) => {
    await expect(assertRecordingUrlAllowed(url, false)).rejects.toBeInstanceOf(SsrfError);
  });

  it('accepts a public recording URL', async () => {
    await expect(assertRecordingUrlAllowed('https://example.com/live/index.m3u8', false)).resolves.toBeUndefined();
  });

  it('tolerates a DNS failure at the API boundary (the proxy re-checks later)', async () => {
    await expect(
      assertRecordingUrlAllowed('https://this-name-does-not-exist.invalid/x.m3u8', false),
    ).resolves.toBeUndefined();
  });

  it('honours allowPrivate for the recording URL', async () => {
    await expect(
      assertRecordingUrlAllowed('http://127.0.0.1:8080/lan.m3u8', true),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['socks5://127.0.0.1:1080'],
    ['http://169.254.169.254:80'],
    ['http://192.168.0.5:3128'],
    ['http://localhost:3128'],
    ['http://[::1]:1080'],
  ])('refuses the private proxy %s', async (proxy) => {
    await expect(assertRecorderProxyAllowed(proxy, false)).rejects.toBeInstanceOf(SsrfError);
  });

  it.each([['http://8.8.8.8:3128'], ['socks5://8.8.8.8:1080'], ['https://1.1.1.1:8443']])(
    'accepts the public proxy %s',
    async (proxy) => {
      await expect(assertRecorderProxyAllowed(proxy, false)).resolves.toBeUndefined();
    },
  );

  it.each([['file:///etc/passwd'], ['gopher://8.8.8.8:70'], ['ftp://8.8.8.8:21']])(
    'refuses the proxy scheme in %s',
    async (proxy) => {
      await expect(assertRecorderProxyAllowed(proxy, false)).rejects.toBeInstanceOf(SsrfError);
    },
  );

  it('refuses a proxy that is not a URL at all', async () => {
    await expect(assertRecorderProxyAllowed('not a url', false)).rejects.toMatchObject({
      category: 'malformed',
    });
  });

  it('accepts a private proxy under allowPrivate (self-hosted LAN)', async () => {
    await expect(assertRecorderProxyAllowed('socks5://127.0.0.1:1080', true)).resolves.toBeUndefined();
  });

  it('refuses a metadata proxy even under allowPrivate', async () => {
    await expect(
      assertRecorderProxyAllowed('http://169.254.169.254:80', true),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it('validates URL and proxy together', async () => {
    await expect(
      assertEgressAllowed({ url: 'https://example.com/a.m3u8' }, false),
    ).resolves.toBeUndefined();
    await expect(
      assertEgressAllowed(
        { url: 'https://example.com/a.m3u8', customProxy: 'http://127.0.0.1:1080' },
        false,
      ),
    ).rejects.toBeInstanceOf(SsrfError);
    await expect(
      assertEgressAllowed({ url: 'http://10.0.0.1/a.m3u8' }, false),
    ).rejects.toBeInstanceOf(SsrfError);
  });
});

describe('safeFetch', () => {
  it('refuses to contact a private address', async () => {
    await expect(safeFetch('http://127.0.0.1:9/')).rejects.toBeInstanceOf(SsrfError);
  });

  it('refuses an internal hostname before resolving', async () => {
    await expect(safeFetch('http://metadata.google.internal/')).rejects.toBeInstanceOf(SsrfError);
  });

  it('uses the configured proxy with a pinned CONNECT authority and preserves the upstream Host', async () => {
    const connections: Array<{ authority: string | undefined; authorization: string | undefined }> = [];
    const requests: string[] = [];
    const proxy = http.createServer();
    proxy.on('connect', (request, socket) => {
      connections.push({ authority: request.url, authorization: request.headers['proxy-authorization'] });
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', (data: Buffer) => {
        requests.push(data.toString('utf8'));
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nproxy-ok');
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const port = (proxy.address() as AddressInfo).port;
      const result = await safeFetch('http://localhost:9374/fixture', {
        allowPrivate: true,
        proxyUrl: 'http://fixture:p%40ss@127.0.0.1:' + port,
      });
      expect(result.body.toString()).toBe('proxy-ok');
      expect(connections).toEqual([{
        authority: expect.stringMatching(/^(127\.0\.0\.1|\[::1\]):9374$/),
        authorization: 'Basic ' + Buffer.from('fixture:p@ss').toString('base64'),
      }]);
      expect(requests[0]).toMatch(/host: localhost:9374/i);
      expect(requests[0]).not.toMatch(/proxy-authorization/i);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});

/**
 * Regression: a *hostname* target (not an IP literal) goes through the pinned
 * `lookup` option, and node >= 20 with `autoSelectFamily` enabled calls it with
 * `opts = { hints: 0, all: true }` and expects `callback(null, [{ address, family }])`.
 * Replying with the legacy `callback(null, address, family)` shape made
 * `http.request` throw `TypeError [ERR_INVALID_IP_ADDRESS]: Invalid IP address: undefined`.
 *
 * The server binds the wildcard address on purpose: `localhost` resolves to both
 * `::1` (first, `verbatim` order) and `127.0.0.1`, so a dual-stack listener is the
 * only way to assert the request really reached *a* validated address.
 */
/* -------------------------------------------------------------------------- */
/* Truncation must not wait for a live stream to end                          */
/* -------------------------------------------------------------------------- */

describe('safeFetch maxBytes truncation', () => {
  let streamServer: http.Server;
  let streamPort = 0;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    streamServer = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'video/mp2t' });
      // A live MPEG-TS stream never ends: write forever until the client hangs up.
      const timer = setInterval(() => {
        if (response.writableEnded) {
          clearInterval(timer);
          return;
        }
        response.write(Buffer.alloc(4096, 0x47));
      }, 5);
      timer.unref?.();
      response.on('close', () => clearInterval(timer));
    });
    streamServer.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => streamServer.listen(0, '127.0.0.1', resolve));
    streamPort = (streamServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    streamServer.closeAllConnections?.();
    await new Promise<void>((resolve) => streamServer.close(() => resolve()));
  });

  it('resolves immediately with `truncated` once the cap is reached', async () => {
    const started = Date.now();
    const result = await safeFetch(`http://127.0.0.1:${streamPort}/live.ts`, {
      allowPrivate: true,
      maxBytes: 16 * 1024,
      // A deliberately generous deadline: the assertion is that we do NOT wait
      // for it, because a live stream has no end to reach.
      timeoutMs: 8_000,
    });

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.truncated).toBe(true);
    expect(result.status).toBe(200);
    expect(result.body.byteLength).toBe(16 * 1024);
  });
});

/* -------------------------------------------------------------------------- */
/* Pinned hostname resolution                                                */
/* -------------------------------------------------------------------------- */

describe('safeFetch over a hostname (pinned lookup, opts.all path)', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  let server: http.Server;
  let port = 0;
  const seenPaths: string[] = [];

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      seenPaths.push(request.url ?? '');
      if ((request.url ?? '').endsWith('logo.png')) {
        response.writeHead(200, { 'content-type': 'image/png' });
        response.end(PNG);
        return;
      }
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('hostname-ok');
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it('safeFetch resolves `localhost` through the custom lookup and returns HTTP 200', async () => {
    const result = await safeFetch(`http://localhost:${port}/ping`, { allowPrivate: true });
    expect(result.status).toBe(200);
    expect(result.body.toString('utf8')).toBe('hostname-ok');
    expect(result.finalUrl).toBe(`http://localhost:${port}/ping`);
    expect(seenPaths).toContain('/ping');
  });

  it('safeFetchImage resolves `localhost` through the custom lookup and returns the image', async () => {
    const result = await safeFetchImage(`http://localhost:${port}/logo.png`, { allowPrivate: true });
    expect(result.contentType).toBe('image/png');
    expect(result.bytes.equals(PNG)).toBe(true);
    expect(seenPaths).toContain('/logo.png');
  });

  it('still refuses the same hostname without the allowPrivate escape hatch', async () => {
    await expect(safeFetch(`http://localhost:${port}/ping`)).rejects.toBeInstanceOf(SsrfError);
  });
});
