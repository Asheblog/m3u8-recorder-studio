import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  assertUrlAllowed,
  blockedIpReason,
  blockedIpv4Reason,
  blockedIpv6Reason,
  parseIpv6,
  safeFetch,
  safeFetchImage,
  SsrfError,
} from '../src/security/ssrf.js';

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
});

describe('safeFetch', () => {
  it('refuses to contact a private address', async () => {
    await expect(safeFetch('http://127.0.0.1:9/')).rejects.toBeInstanceOf(SsrfError);
  });

  it('refuses an internal hostname before resolving', async () => {
    await expect(safeFetch('http://metadata.google.internal/')).rejects.toBeInstanceOf(SsrfError);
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
