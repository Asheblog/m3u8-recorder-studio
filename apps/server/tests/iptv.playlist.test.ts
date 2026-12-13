import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { parseM3uPlaylist, parseTxtPlaylist } from '../src/routes/iptv.js';
import * as ssrf from '../src/security/ssrf.js';

import { auth, createHarness, createUserAndLogin, login, type TestHarness } from './helpers/harness.js';

/**
 * Regression coverage for the real-world IPTV playlist import failures:
 *
 *  - `https://live.zbds.top/tv/iptv4.m3u` repeats the same `tvg-id` dozens of
 *    times, so a naive `externalId = tvg-id` import aborts the whole refresh
 *    transaction with `SQLITE_CONSTRAINT_UNIQUE` (surfaced to the UI as
 *    `Failed to fetch or import the playlist`, HTTP 502).
 *  - `tvg-id=""` / `tvg-logo=""` used to leak empty strings into the DB.
 *  - TXT playlists reuse URLs and use `<group>,#genre#` headers.
 */

const join = (...lines: string[]): string => lines.join('\n');

describe('parseM3uPlaylist', () => {
  it('deduplicates repeated tvg-id values so every channel keeps a unique externalId', () => {
    const content = join(
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="1" group-title="央视",CCTV-1 综合',
      'http://a.example/cctv1.m3u8',
      '#EXTINF:-1 tvg-id="1" group-title="央视",CCTV-2 财经',
      'http://a.example/cctv2.m3u8',
      '#EXTINF:-1 tvg-id="1" group-title="央视",CCTV-3 综艺',
      'http://a.example/cctv3.m3u8',
    );
    const channels = parseM3uPlaylist(content);
    expect(channels).toHaveLength(3);
    const ids = channels.map((channel) => channel.externalId);
    expect(new Set(ids).size).toBe(3);
    // The first occurrence keeps the raw tvg-id so re-syncs stay stable.
    expect(ids[0]).toBe('1');
    // Every channel is preserved (no rows dropped to satisfy the index).
    expect(channels.map((channel) => channel.name)).toEqual([
      'CCTV-1 综合',
      'CCTV-2 财经',
      'CCTV-3 综艺',
    ]);
  });

  it('gives each copy of a repeated M3U row a unique ID', () => {
    const content = join(
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="dup",镜像频道',
      'http://a.example/same.m3u8',
      '#EXTINF:-1 tvg-id="dup",镜像频道',
      'http://a.example/same.m3u8',
      '#EXTINF:-1 tvg-id="dup",镜像频道',
      'http://a.example/same.m3u8',
      '#EXTINF:-1 tvg-id="dup",镜像频道',
      'http://a.example/same.m3u8',
    );
    const channels = parseM3uPlaylist(content);
    expect(channels).toHaveLength(4);
    expect(new Set(channels.map((channel) => channel.externalId)).size).toBe(4);
  });

  it('normalises empty attributes to null instead of empty strings', () => {
    const content = join(
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="" tvg-logo="" group-title="",无属性频道',
      'http://a.example/blank.m3u8',
    );
    const [channel] = parseM3uPlaylist(content);
    expect(channel).toBeDefined();
    expect(channel!.tvgId).toBeNull();
    expect(channel!.logoUrl).toBeNull();
    expect(channel!.groupTitle).toBeNull();
    // Falls back to a deterministic URL-hash id, never the empty string.
    expect(channel!.externalId).toMatch(/^ch_/);
  });

  it('drops non-http(s) and relative logos but keeps valid https logos', () => {
    const content = join(
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="js" tvg-logo="javascript:alert(1)",JS Logo',
      'http://a.example/js.m3u8',
      '#EXTINF:-1 tvg-id="data" tvg-logo="data:image/png;base64,AAAA",Data Logo',
      'http://a.example/data.m3u8',
      '#EXTINF:-1 tvg-id="rel" tvg-logo="/relative.png",Rel Logo',
      'http://a.example/rel.m3u8',
      '#EXTINF:-1 tvg-id="ok" tvg-logo="https://cdn.example/logo.png",Ok Logo',
      'http://a.example/ok.m3u8',
    );
    const channels = parseM3uPlaylist(content);
    const byId = new Map(channels.map((channel) => [channel.tvgId, channel.logoUrl]));
    expect(byId.get('js')).toBeNull();
    expect(byId.get('data')).toBeNull();
    expect(byId.get('rel')).toBeNull();
    expect(byId.get('ok')).toBe('https://cdn.example/logo.png');
  });

  it('parses group-title and channel names that contain commas', () => {
    const content = join(
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="c1" group-title="A, B",Channel 1, HD',
      'http://a.example/c1.m3u8',
    );
    const [channel] = parseM3uPlaylist(content);
    expect(channel!.groupTitle).toBe('A, B');
    expect(channel!.name).toBe('Channel 1, HD');
  });

  it('does not interpret text in the display name as metadata', () => {
    const channels = parseM3uPlaylist(join(
      '#EXTM3U',
      '#EXTINF:-1,频道演示 tvg-id="demo", group-title="示例"',
      'http://a.example/demo.m3u8',
    ));
    expect(channels).toMatchObject([{
      name: '频道演示 tvg-id="demo", group-title="示例"',
      tvgId: null,
      groupTitle: null,
    }]);
  });

  it('uses #EXTGRP to populate groupTitle whether placed before or after #EXTINF', () => {
    const content = join(
      '#EXTM3U',
      '#EXTGRP:央视频道',
      '#EXTINF:-1 tvg-id="g1",CCTV-1',
      'http://a.example/g1.m3u8',
      '#EXTINF:-1 tvg-id="g2",湖南卫视',
      '#EXTGRP:卫视频道',
      'http://a.example/g2.m3u8',
    );
    const channels = parseM3uPlaylist(content);
    expect(channels).toHaveLength(2);
    expect(channels[0]!.groupTitle).toBe('央视频道');
    expect(channels[1]!.groupTitle).toBe('卫视频道');
  });

  it('strips a leading UTF-8 BOM', () => {
    const content = '\uFEFF#EXTM3U\n#EXTINF:-1 tvg-id="b1",BOM 频道\nhttp://a.example/b1.m3u8';
    const channels = parseM3uPlaylist(content);
    expect(channels).toHaveLength(1);
    expect(channels[0]!.tvgId).toBe('b1');
  });
});

describe('parseTxtPlaylist', () => {
  it('recognises #genre# group headers and assigns groupTitle', () => {
    const content = join(
      '央视,#genre#',
      'CCTV-1,http://a.example/cctv1.m3u8',
      'CCTV-2,http://a.example/cctv2.m3u8',
      '卫视,#genre#',
      '湖南卫视,http://a.example/hunan.m3u8',
    );
    const channels = parseTxtPlaylist(content);
    expect(channels.map((channel) => channel.name)).toEqual(['CCTV-1', 'CCTV-2', '湖南卫视']);
    expect(channels.map((channel) => channel.groupTitle)).toEqual(['央视', '央视', '卫视']);
  });

  it('keeps the first row for a repeated stream URL across groups', () => {
    const content = join(
      '央视,#genre#',
      'CCTV-1,http://a.example/cctv1.m3u8',
      '备用,#genre#',
      'CCTV-1 备用,http://a.example/cctv1.m3u8',
      'CCTV-2,http://a.example/cctv2.m3u8',
    );
    expect(parseTxtPlaylist(content)).toMatchObject([
      { name: 'CCTV-1', groupTitle: '央视', url: 'http://a.example/cctv1.m3u8' },
      { name: 'CCTV-2', groupTitle: '备用', url: 'http://a.example/cctv2.m3u8' },
    ]);
  });

  it('preserves commas in TXT group names, display names and stream URLs', () => {
    const content = join(
      '国际,新闻,#genre#',
      '新闻, HD, https://a.example/live?variants=sd,hd',
    );
    expect(parseTxtPlaylist(content)).toMatchObject([
      { name: '新闻, HD', groupTitle: '国际,新闻', url: 'https://a.example/live?variants=sd,hd' },
    ]);
  });
});

describe('IPTV refresh integration (duplicate tvg-id playlist)', () => {
  let harness: TestHarness;
  let adminToken: string;

  beforeAll(async () => {
    harness = await createHarness();
    const admin = await login(harness.app, harness.adminUsername, harness.adminPassword);
    adminToken = admin.accessToken;
    const enabled = await harness.app.inject({
      method: 'PATCH',
      url: '/api/admin/settings',
      headers: auth(adminToken),
      payload: { iptvEnabled: true },
    });
    expect(enabled.statusCode).toBe(200);
  });

  afterAll(async () => {
    await harness.close();
  });

  it('imports a playlist with duplicate tvg-id, empty attributes and duplicate URLs without a 502', async () => {
    const source = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources',
      headers: auth(adminToken),
      payload: { name: 'real-world dup fixture', type: 'm3u', url: 'https://live.zbds.top/tv/iptv4.m3u' },
    });
    expect(source.statusCode).toBe(201);
    const { id } = source.json<{ id: string }>();

    const playlist = join(
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="1" group-title="央视",CCTV-1 综合',
      'http://a.example/cctv1.m3u8',
      '#EXTINF:-1 tvg-id="1" group-title="央视",CCTV-2 财经',
      'http://a.example/cctv2.m3u8',
      '#EXTINF:-1 tvg-id="1" group-title="央视",CCTV-3 综艺',
      'http://a.example/cctv3.m3u8',
      '#EXTINF:-1 tvg-id="" tvg-logo="" group-title="",空白频道',
      'http://a.example/blank.m3u8',
      '#EXTINF:-1,重复频道',
      'http://a.example/dup.m3u8',
      '#EXTINF:-1,重复频道',
      'http://a.example/dup.m3u8',
    );

    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue({
      status: 200,
      finalUrl: 'https://live.zbds.top/tv/iptv4.m3u',
      headers: {},
      body: Buffer.from(playlist),
      truncated: false,
    });
    try {
      const refreshed = await harness.app.inject({
        method: 'POST',
        url: '/api/iptv/sources/' + id + '/refresh',
        headers: auth(adminToken),
      });
      expect(refreshed.statusCode).toBe(200);
      expect(refreshed.json()).toMatchObject({ syncStatus: 'success', channelCount: 6 });

      const channels = await harness.app.inject({
        method: 'GET',
        url: '/api/iptv/channels?sourceId=' + id,
        headers: auth(adminToken),
      });
      expect(channels.statusCode).toBe(200);
      expect(channels.json<unknown[]>().length).toBe(6);
    } finally {
      fetch.mockRestore();
    }
  });

  it('logs a refresh failure using only safe diagnostic fields', async () => {
    const source = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources',
      headers: auth(adminToken),
      payload: { name: 'warning fixture', type: 'm3u', url: 'https://a.example/playlist.m3u' },
    });
    expect(source.statusCode).toBe(201);
    const { id } = source.json<{ id: string }>();
    const fetch = vi.spyOn(ssrf, 'safeFetch').mockRejectedValue(
      new ssrf.SsrfError('private upstream detail', 'DNS lookup failed', 'dns'),
    );
    const warn = vi.spyOn(harness.app.log, 'warn');
    try {
      const refreshed = await harness.app.inject({
        method: 'POST',
        url: '/api/iptv/sources/' + id + '/refresh',
        headers: auth(adminToken),
      });

      expect(refreshed.statusCode).toBe(400);
      expect(refreshed.json().error).toMatchObject({ code: 'SSRF_BLOCKED' });
      expect(warn).toHaveBeenCalledWith(
        { sourceId: id, sourceType: 'm3u', phase: 'fetch', code: 'SSRF_BLOCKED', ssrfCategory: 'dns' },
        'IPTV source refresh failed',
      );
    } finally {
      warn.mockRestore();
      fetch.mockRestore();
    }
  });

  /* ------------------------------------------------------------------ */
  /* /api/iptv/stream-proxy — same-origin HLS relay                     */
  /* ------------------------------------------------------------------ */

  /** Create a source plus one channel; returns the channel id. */
  const seedChannel = async (url: string, name = 'relay-fixture', ownerId?: string): Promise<string> => {
    const source = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources',
      headers: auth(adminToken),
      payload: { name: `relay ${name}`, type: 'm3u', url: 'https://example.com/relay.m3u' },
    });
    expect(source.statusCode).toBe(201);
    const sourceId = source.json<{ id: string }>().id;
    if (ownerId !== undefined) {
      harness.owned.ctx.dbh.sqlite.prepare('UPDATE iptv_sources SET user_id = ? WHERE id = ?').run(ownerId, sourceId);
    }
    const id = 'chan-' + Math.random().toString(16).slice(2, 10);
    const now = new Date().toISOString();
    harness.owned.ctx.dbh.sqlite
      .prepare(
        `INSERT INTO iptv_channels
           (id, source_id, external_id, name, url, logo_url, group_title, tvg_id, category, is_enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, 'relay', NULL, NULL, 1, 0, ?, ?)`,
      )
      .run(id, sourceId, 'ext-' + id, name, url, now, now);
    return id;
  };

  const issueTicket = (channelId: string, headers: Record<string, string> = auth(adminToken)) =>
    harness.app.inject({ method: 'POST', url: '/api/iptv/stream-ticket', headers, payload: { channelId } });

  const playbackUrl = async (channelId: string): Promise<string> => {
    const ticket = await issueTicket(channelId);
    expect(ticket.statusCode).toBe(200);
    return ticket.json<{ url: string }>().url;
  };

  it('issues playback-only URLs without copying the API access token into manifests', async () => {
    const channelId = await seedChannel('http://origin.example/live/ticket.m3u8', 'ticket');
    expect((await issueTicket(channelId, {})).statusCode).toBe(401);
    const url = await playbackUrl(channelId);
    expect(url).not.toContain(adminToken);

    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue({
      status: 200,
      finalUrl: 'http://origin.example/live/ticket.m3u8',
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      body: Buffer.from(join('#EXTM3U', '#EXTINF:4.0,', 'ticket.ts')),
      truncated: false,
    });
    try {
      const unsigned = await harness.app.inject('/api/iptv/stream-proxy?channelId=' + channelId + '&token=' + adminToken);
      expect(unsigned.statusCode).toBe(403);
      const playlist = await harness.app.inject(url);
      expect(playlist.statusCode).toBe(200);
      const child = playlist.body.split('\n').at(-1)!;
      expect(child).toMatch(/^\?channelId=/);
      expect(child).not.toContain(adminToken);
      const asApiToken = await harness.app.inject({ url: '/api/iptv/channels', headers: auth(child) });
      expect(asApiToken.statusCode).toBe(401);
    } finally {
      fetch.mockRestore();
    }
  });

  it('rewrites a manifest through the relay and only accepts signed child URLs', async () => {
    const channelId = await seedChannel('http://origin.example/live/master.m3u8');
    const manifest = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720',
      'chunklist.m3u8',
    ].join('\n');

    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue({
      status: 200,
      finalUrl: 'http://origin.example/live/master.m3u8',
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      body: Buffer.from(manifest),
      truncated: false,
    });

    try {
      const relayed = await harness.app.inject(await playbackUrl(channelId));
      expect(relayed.statusCode).toBe(200);
      expect(relayed.headers['content-type']).toContain('mpegurl');
      // Both the URI attribute and the bare playlist line route back through us.
      expect(relayed.body).toContain('URI="?channelId=');
      expect(relayed.body).toContain('channelId=');
      expect(relayed.body).toContain('sig=');
      expect(relayed.body).toContain('exp=');
      // The absolute origin URL must never reach the browser.
      expect(relayed.body).not.toContain('http://origin.example/live/chunklist.m3u8');

      const signed = new URL(relayed.body.split('\n').at(-1)!, 'https://app.example/studio/api/iptv/stream-proxy');
      expect(signed.pathname).toBe('/studio/api/iptv/stream-proxy');
      expect(signed.searchParams.get('url')).toBe('http://origin.example/live/chunklist.m3u8');

      // An unsigned child URL is refused: the relay is not an open proxy.
      const unsignedUrl = new URL(signed);
      unsignedUrl.searchParams.delete('sig');
      const unsigned = await harness.app.inject('/api/iptv/stream-proxy' + unsignedUrl.search);
      expect(unsigned.statusCode).toBe(403);
      expect(unsigned.json<{ error: { code: string } }>().error.code).toBe('FORBIDDEN');

      // A forged signature for a different host is refused as well.
      signed.searchParams.set('url', 'http://other.example/x.ts');
      const tampered = await harness.app.inject('/api/iptv/stream-proxy' + signed.search);
      expect(tampered.statusCode).toBe(403);
    } finally {
      fetch.mockRestore();
    }
  });

  it('relays a signed segment with a safe content type even if upstream lies', async () => {
    const channelId = await seedChannel('http://origin.example/live/index.m3u8');
    const manifest = ['#EXTM3U', '#EXTINF:4.0,', 'seg-1.ts'].join('\n');

    const playlistFetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValueOnce({
      status: 200,
      finalUrl: 'http://origin.example/live/index.m3u8',
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      body: Buffer.from(manifest),
      truncated: false,
    });

    const relayed = await harness.app.inject(await playbackUrl(channelId));
    expect(relayed.statusCode).toBe(200);
    const signedLine = relayed.body
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('?channelId='));
    expect(signedLine).toBeDefined();

    const segmentFetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValueOnce({
      status: 200,
      finalUrl: 'http://origin.example/live/seg-1.ts',
      // Upstream lies: the relay must never echo text/html for a segment.
      headers: { 'content-type': 'text/html' },
      body: Buffer.from([0x47, 0x40, 0x11, 0x10]),
      truncated: false,
    });

    try {
      const segment = await harness.app.inject({ method: 'GET', url: '/api/iptv/stream-proxy' + signedLine! });
      expect(segment.statusCode).toBe(200);
      expect(segment.headers['content-type']).toBe('video/mp2t');
    } finally {
      playlistFetch.mockRestore();
      segmentFetch.mockRestore();
    }
  });

  it('relays a byte-range segment without downloading or returning the whole media object', async () => {
    const channelId = await seedChannel('http://origin.example/live/range.m3u8', 'byte-range');
    const fetch = vi.spyOn(ssrf, 'safeFetch').mockImplementation(async (url, options) => {
      if (url.endsWith('.m3u8')) return {
        status: 200, finalUrl: url, headers: {}, truncated: false,
        body: Buffer.from(join('#EXTM3U', '#EXTINF:4.0,', '#EXT-X-BYTERANGE:3@7', 'media.mp4')),
      };
      if (options?.headers?.range === 'bytes=7-9') return {
        status: 206, finalUrl: url, headers: { 'content-range': 'bytes 7-9/100' },
        body: Buffer.from('789'), truncated: false,
      };
      return { status: 200, finalUrl: url, headers: {}, body: Buffer.alloc(100), truncated: false };
    });
    try {
      const playlist = await harness.app.inject(await playbackUrl(channelId));
      expect(playlist.statusCode).toBe(200);
      const segment = await harness.app.inject({
        url: '/api/iptv/stream-proxy' + playlist.body.split('\n').at(-1)!, headers: { range: 'bytes=7-9' },
      });
      expect(segment.statusCode).toBe(206);
      expect(segment.headers['content-range']).toBe('bytes 7-9/100');
      expect(segment.headers['content-type']).toBe('video/mp4');
      expect(segment.rawPayload).toEqual(Buffer.from('789'));
    } finally {
      fetch.mockRestore();
    }
  });

  it('rejects a playlist whose signed rewrite would exceed the response size cap', async () => {
    const channelId = await seedChannel('http://origin.example/live/large.m3u8', 'large-rewrite');
    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue({
      status: 200, finalUrl: 'http://origin.example/live/large.m3u8', headers: {}, truncated: false,
      body: Buffer.from('#EXTM3U\n' + '#EXTINF:4.0,\nseg.ts\n'.repeat(20_000)),
    });
    try {
      const playlist = await harness.app.inject(await playbackUrl(channelId));
      expect(playlist.statusCode).toBe(502);
      expect(playlist.json().error.code).toBe('UPSTREAM_ERROR');
    } finally {
      fetch.mockRestore();
    }
  });

  it('blocks a relay target that resolves to a private address', async () => {
    const channelId = await seedChannel('http://127.0.0.1/live/index.m3u8');
    const result = await harness.app.inject(await playbackUrl(channelId));
    expect(result.statusCode).toBe(400);
    expect(result.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');
  });

  it('refuses a channel the caller is not allowed to see', async () => {
    // A regular user with no group grant must not be able to relay anything.
    const channelId = await seedChannel('https://origin.example/live/private.m3u8', 'private-relay');
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: auth(adminToken),
      payload: {
        username: 'relay-outsider',
        password: 'UserPassword123!',
        role: 'user',
        status: 'approved',
      },
    });
    expect(created.statusCode).toBe(201);
    const outsider = await login(harness.app, 'relay-outsider', 'UserPassword123!');

    const fetch = vi.spyOn(ssrf, 'safeFetch');
    try {
      const result = await issueTicket(channelId, auth(outsider.accessToken));
      expect(result.statusCode).toBe(404);
      // The ACL check short-circuits before any upstream request is made.
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it('enforces the normal recording proxy permission for an IPTV channel the caller owns', async () => {
    const user = await createUserAndLogin(harness.app, adminToken, 'iptv-record-owner');
    const channelId = await seedChannel('https://origin.example/live/record.m3u8', 'owned-record', user.userId);
    expect((await issueTicket(channelId, auth(user.accessToken))).statusCode).toBe(200);

    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/iptv/channels/record',
      headers: auth(user.accessToken),
      payload: { channelIds: [channelId], options: { customProxy: 'http://proxy.example:8080' } },
    });
    expect(created.statusCode).toBe(403);
    expect(created.json().error.code).toBe('FORBIDDEN');
  });

  it('defaults IPTV channel recordings to auto-select + real-time merge', async () => {
    const channelId = await seedChannel('https://origin.example/live/record.m3u8', 'record-me');
    const record = (options?: Record<string, unknown>) => harness.app.inject({
      method: 'POST',
      url: '/api/iptv/channels/record',
      headers: auth(adminToken),
      payload: { channelIds: [channelId], options },
    });
    const created = await record();
    expect(created.statusCode).toBe(201);
    expect(created.json()[0].options).toMatchObject({ autoSelect: true, liveRealTimeMerge: true });

    const overrides = await record({ autoSelect: false, muxFormat: 'mkv' });
    expect(overrides.statusCode).toBe(201);
    expect(overrides.json()[0].options).toMatchObject({ autoSelect: false, liveRealTimeMerge: true, muxFormat: 'mkv' });

    const malformed = await record({ threadCount: 0 });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('VALIDATION_FAILED');
  });
});
