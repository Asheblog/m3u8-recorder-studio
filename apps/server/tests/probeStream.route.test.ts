import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as ssrf from '../src/security/ssrf.js';
import { SsrfError } from '../src/security/ssrf.js';
import { auth, createHarness, createUserAndLogin, login, type TestHarness } from './helpers/harness.js';

/**
 * `POST /api/tasks/probe-stream` — the endpoint behind the quality dialog.
 *
 * The route reads a third-party stream on the server's behalf, so it inherits two
 * promises the rest of the app makes:
 *
 * 1. **SSRF**: a blocked target is refused loudly (`SSRF_BLOCKED`) and never
 *    downgraded to "unreachable".
 * 2. **ACL**: a channel the caller cannot list must be unprobeable, otherwise the
 *    route becomes an existence oracle for another group's streams.
 *
 * Everything else (timeouts, non-2xx, non-HLS bodies) degrades quietly, because
 * probing only feeds a prompt — the recorder still performs the real fetch.
 */

const MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-STREAM-INF:BANDWIDTH=435200,RESOLUTION=426x240',
  '240.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1640400,RESOLUTION=854x480',
  '480.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2187200,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
  '720.m3u8',
].join('\n');

function hlsResponse(body: string) {
  return {
    status: 200,
    headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    body: Buffer.from(body),
    finalUrl: 'https://example.com/live/master.m3u8',
    truncated: false,
  };
}

describe('POST /api/tasks/probe-stream', () => {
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

  it('reports the variants of a master playlist for a pasted url', async () => {
    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue(hlsResponse(MASTER));
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks/probe-stream',
        headers: auth(adminToken),
        payload: { url: 'https://example.com/live/master.m3u8' },
      });

      expect(response.statusCode).toBe(200);
      // A probe is per-click state; caching it would show stale qualities.
      expect(response.headers['cache-control']).toBe('no-store');
      const body = response.json<{
        kind: string;
        hasSeparateAudio: boolean;
        variants: Array<{ resolution: string; label: string }>;
      }>();
      expect(body.kind).toBe('master');
      expect(body.hasSeparateAudio).toBe(false);
      expect(body.variants.map((variant) => variant.resolution)).toEqual([
        '1280x720',
        '854x480',
        '426x240',
      ]);
      expect(body.variants[0]?.label).toContain('720p');
    } finally {
      fetch.mockRestore();
    }
  });

  it('reports a single-variant playlist as single', async () => {
    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue(
      hlsResponse(
        ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=2657600,RESOLUTION=1280x720', '720.m3u8'].join('\n'),
      ),
    );
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks/probe-stream',
        headers: auth(adminToken),
        payload: { url: 'https://example.com/live/single.m3u8' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ kind: string }>().kind).toBe('single');
    } finally {
      fetch.mockRestore();
    }
  });

  it('uses direct validated egress for probing when recording is forced through the egress filter', async () => {
    expect(harness.owned.ctx.ssrfProxy).not.toBeNull();
    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue(hlsResponse(MASTER));
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks/probe-stream',
        headers: auth(adminToken),
        payload: { url: 'https://example.com/live/master.m3u8', customProxy: 'http://proxy.example.com:8080' },
      });

      expect(response.statusCode).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]?.[1]).not.toHaveProperty('proxyUrl');
    } finally {
      fetch.mockRestore();
    }
  });

  it('reports a non-HLS body as non_hls instead of failing the request', async () => {
    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'video/mp2t' },
      body: Buffer.alloc(16),
      finalUrl: 'https://example.com/live/stream.ts',
      truncated: true,
    });
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks/probe-stream',
        headers: auth(adminToken),
        payload: { url: 'https://example.com/live/stream.ts' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ kind: 'non_hls', variants: [] });
    } finally {
      fetch.mockRestore();
    }
  });

  it('surfaces an SSRF policy refusal as SSRF_BLOCKED', async () => {
    const fetch = vi
      .spyOn(ssrf, 'safeFetch')
      .mockRejectedValue(new SsrfError('http://127.0.0.1/a.m3u8', 'loopback 127.0.0.0/8'));
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks/probe-stream',
        headers: auth(adminToken),
        payload: { url: 'http://127.0.0.1/a.m3u8' },
      });
      // `SSRF_BLOCKED` is a client-side policy refusal (400), not a server error.
      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');
    } finally {
      fetch.mockRestore();
    }
  });

  it('rejects a body that names both a url and a channelId', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks/probe-stream',
      headers: auth(adminToken),
      payload: { url: 'https://example.com/a.m3u8', channelId: 'ch-1' },
    });
    expect(response.statusCode).toBe(400);
  });

  it('probes a channel by id, but only for a caller allowed to see it', async () => {
    const viewer = await createUserAndLogin(harness.app, adminToken, 'probe-viewer');
    const outsider = await createUserAndLogin(harness.app, adminToken, 'probe-outsider');

    const group = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      headers: auth(adminToken),
      payload: { name: 'Probe audience' },
    });
    expect(group.statusCode).toBe(201);
    const groupId = group.json<{ id: string }>().id;

    const source = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources',
      headers: auth(adminToken),
      payload: { name: 'probe-src', type: 'm3u', url: 'https://example.com/list.m3u' },
    });
    expect(source.statusCode).toBe(201);
    const sourceId = source.json<{ id: string }>().id;

    const sqlite = harness.owned.ctx.dbh.sqlite;
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO iptv_channels
           (id, source_id, external_id, name, url, group_title, is_enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, 1, 0, ?, ?)`,
      )
      .run(
        'ch-probe',
        sourceId,
        'ch-probe',
        'Probe channel',
        'https://example.com/live/master.m3u8',
        now,
        now,
      );
    sqlite.prepare('UPDATE users SET group_id = ? WHERE username = ?').run(groupId, 'probe-viewer');

    const grant = await harness.app.inject({
      method: 'PUT',
      url: `/api/admin/groups/${groupId}/iptv-access`,
      headers: auth(adminToken),
      payload: { allowAllSources: false, sourceIds: [sourceId] },
    });
    expect(grant.statusCode).toBe(200);

    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue(hlsResponse(MASTER));
    try {
      const allowed = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks/probe-stream',
        headers: auth(viewer.accessToken),
        payload: { channelId: 'ch-probe' },
      });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json<{ kind: string }>().kind).toBe('master');

      // Same channel, a group with no grant: indistinguishable from "not found".
      const denied = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks/probe-stream',
        headers: auth(outsider.accessToken),
        payload: { channelId: 'ch-probe' },
      });
      expect(denied.statusCode).toBe(404);
    } finally {
      fetch.mockRestore();
    }
  });
});
