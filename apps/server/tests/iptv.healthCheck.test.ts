import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { IptvHealthChecker, probeStreamUrl } from '../src/services/iptvHealthChecker.js';
import * as ssrf from '../src/security/ssrf.js';
import { SsrfError } from '../src/security/ssrf.js';

import { auth, createHarness, createUserAndLogin, login, type TestHarness } from './helpers/harness.js';

/**
 * Availability sweep coverage.
 *
 * Two layers are tested:
 *
 * 1. `probeStreamUrl` — the pure decision function. It must treat an HLS manifest
 *    with a dead first segment as offline (real playlists keep the manifest alive
 *    after the stream is gone), reject a 200-OK HTML error page, accept a
 *    truncated live MPEG-TS body, and classify hard host failures so the runner
 *    can short-circuit their siblings.
 * 2. The HTTP surface — start a sweep, watch it auto-exclude the dead channel,
 *    confirm the source counters follow, then restore, cancel, and enforce RBAC.
 */

/* -------------------------------------------------------------------------- */
/* probeStreamUrl                                                             */
/* -------------------------------------------------------------------------- */

type FetchResult = Awaited<ReturnType<typeof ssrf.safeFetch>>;

function response(
  body: string | Buffer,
  options: {
    status?: number;
    contentType?: string;
    finalUrl?: string;
    truncated?: boolean;
  } = {},
): FetchResult {
  return {
    status: options.status ?? 200,
    headers: options.contentType === undefined ? {} : { 'content-type': options.contentType },
    body: Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'),
    finalUrl: options.finalUrl ?? 'https://cdn.example/live/index.m3u8',
    truncated: options.truncated ?? false,
  };
}

/** A `safeFetch` stand-in that answers per URL and records the calls. */
function fakeFetch(routes: Record<string, FetchResult | Error>): {
  fetchFn: typeof ssrf.safeFetch;
  calls: string[];
} {
  const calls: string[] = [];
  const fetchFn = (async (url: string) => {
    calls.push(url);
    const match = routes[url];
    if (match === undefined) throw new Error(`unexpected probe of ${url}`);
    if (match instanceof Error) throw match;
    return match;
  }) as typeof ssrf.safeFetch;
  return { fetchFn, calls };
}

/** A minimal MPEG-TS-looking body (sync byte + payload). */
const TS_BODY = Buffer.concat([Buffer.from([0x47]), Buffer.alloc(4000, 0x47)]);

describe('probeStreamUrl', () => {
  it('accepts an HLS manifest whose first segment answers with media', async () => {
    const { fetchFn, calls } = fakeFetch({
      'https://cdn.example/live/index.m3u8': response(
        '#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXTINF:6,\nseg2.ts\n',
        { contentType: 'application/vnd.apple.mpegurl' },
      ),
      'https://cdn.example/live/seg1.ts': response(TS_BODY, { contentType: 'video/mp2t' }),
    });

    const result = await probeStreamUrl('https://cdn.example/live/index.m3u8', {
      allowPrivate: false,
      timeoutMs: 3000,
      fetchFn,
    });

    expect(result.online).toBe(true);
    expect(result.error).toBeNull();
    expect(result.hardFailure).toBeNull();
    expect(calls).toEqual([
      'https://cdn.example/live/index.m3u8',
      'https://cdn.example/live/seg1.ts',
    ]);
  });

  it('reports a manifest with an unreachable segment as offline', async () => {
    const { fetchFn } = fakeFetch({
      'https://cdn.example/live/index.m3u8': response('#EXTM3U\nseg1.ts\n'),
      'https://cdn.example/live/seg1.ts': response('gone', { status: 404 }),
    });

    const result = await probeStreamUrl('https://cdn.example/live/index.m3u8', {
      allowPrivate: false,
      timeoutMs: 3000,
      fetchFn,
    });

    expect(result.online).toBe(false);
    expect(result.error).toContain('404');
    // The host answered, so its siblings are still worth probing.
    expect(result.hardFailure).toBeNull();
  });

  it('follows a master playlist to its first variant', async () => {
    const { fetchFn, calls } = fakeFetch({
      'https://cdn.example/live/master.m3u8': response(
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nhd/index.m3u8\n',
      ),
      'https://cdn.example/live/hd/index.m3u8': response('#EXTM3U\n#EXTINF:4,\nseg.ts\n'),
    });

    const result = await probeStreamUrl('https://cdn.example/live/master.m3u8', {
      allowPrivate: false,
      timeoutMs: 3000,
      fetchFn,
    });

    expect(result.online).toBe(true);
    expect(calls[1]).toBe('https://cdn.example/live/hd/index.m3u8');
  });

  it('rejects a 200-OK HTML error page (captive portal)', async () => {
    const { fetchFn } = fakeFetch({
      'https://cdn.example/live/index.m3u8': response(
        '<!DOCTYPE html><html><body>Not here</body></html>',
        { contentType: 'text/html' },
      ),
    });

    const result = await probeStreamUrl('https://cdn.example/live/index.m3u8', {
      allowPrivate: false,
      timeoutMs: 3000,
      fetchFn,
    });

    expect(result.online).toBe(false);
    expect(result.error).toMatch(/error page/i);
  });

  it('accepts a live MPEG-TS stream truncated at the byte cap', async () => {
    const { fetchFn } = fakeFetch({
      'https://cdn.example/live/channel.ts': response(TS_BODY, {
        contentType: 'video/mp2t',
        finalUrl: 'https://cdn.example/live/channel.ts',
        truncated: true,
      }),
    });

    const result = await probeStreamUrl('https://cdn.example/live/channel.ts', {
      allowPrivate: false,
      timeoutMs: 3000,
      fetchFn,
    });

    expect(result.online).toBe(true);
  });

  it('rejects an empty body and a non-media content type', async () => {
    const empty = fakeFetch({ 'https://cdn.example/live/empty.m3u8': response('') });
    expect(
      (
        await probeStreamUrl('https://cdn.example/live/empty.m3u8', {
          allowPrivate: false,
          timeoutMs: 3000,
          fetchFn: empty.fetchFn,
        })
      ).online,
    ).toBe(false);

    const text = fakeFetch({
      'https://cdn.example/notes.txt': response('just some text', { contentType: 'text/plain' }),
    });
    const textResult = await probeStreamUrl('https://cdn.example/notes.txt', {
      allowPrivate: false,
      timeoutMs: 3000,
      fetchFn: text.fetchFn,
    });
    expect(textResult.online).toBe(false);
    // A plain-text body is neither a binary container nor an #EXTM3U manifest.
    expect(textResult.error).toMatch(/HLS|#EXTM3U|content type/i);
  });

  it('does not treat reaching the byte cap as evidence of media', async () => {
    const url = 'https://cdn.example/notice.txt';
    const { fetchFn } = fakeFetch({
      [url]: response('Gateway unavailable. '.repeat(1000), {
        contentType: 'application/octet-stream', finalUrl: url, truncated: true,
      }),
    });
    expect((await probeStreamUrl(url, { allowPrivate: false, timeoutMs: 3000, fetchFn })).online).toBe(false);
  });

  it('classifies a policy block and a DNS failure as hard host failures', async () => {
    const blocked = fakeFetch({
      'https://cdn.example/private.m3u8': new SsrfError(
        'cdn.example',
        'private 10/8',
        'policy',
      ),
    });
    const blockedResult = await probeStreamUrl('https://cdn.example/private.m3u8', {
      allowPrivate: false,
      timeoutMs: 3000,
      fetchFn: blocked.fetchFn,
    });
    expect(blockedResult.online).toBe(false);
    expect(blockedResult.hardFailure).toBe('ssrf');

    const dnsError = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    const missing = fakeFetch({ 'https://gone.example/live.m3u8': dnsError });
    const missingResult = await probeStreamUrl('https://gone.example/live.m3u8', {
      allowPrivate: false,
      timeoutMs: 3000,
      fetchFn: missing.fetchFn,
    });
    expect(missingResult.online).toBe(false);
    expect(missingResult.hardFailure).toBe('dns');
  });

  it('treats a connection refusal as a host-level failure', async () => {
    const refused = fakeFetch({
      'https://dead.example/live.m3u8': Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      }),
    });
    const result = await probeStreamUrl('https://dead.example/live.m3u8', {
      allowPrivate: false,
      timeoutMs: 3000,
      fetchFn: refused.fetchFn,
    });
    expect(result.online).toBe(false);
    expect(result.hardFailure).toBe('connect');
    expect(result.error).toMatch(/refused/i);
  });

  it('does not attribute a redirect-target lookup failure to the original host', async () => {
    const url = 'https://cdn.example/live/redirect';
    const { fetchFn } = fakeFetch({ [url]: new SsrfError('other.example', 'DNS lookup failed', 'dns') });
    const result = await probeStreamUrl(url, { allowPrivate: false, timeoutMs: 3000, fetchFn });
    expect(result).toMatchObject({ online: false, hardFailure: null });
  });
});

/* -------------------------------------------------------------------------- */
/* Integration: the HTTP surface                                              */
/* -------------------------------------------------------------------------- */

describe('availability sweep over HTTP', () => {
  let harness: TestHarness;
  let adminToken: string;
  let sourceSeq = 0;

  beforeAll(async () => {
    harness = await createHarness();
    adminToken = (await login(harness.app, harness.adminUsername, harness.adminPassword)).accessToken;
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

  /** Insert a source plus channels straight into the DB (no playlist import). */
  const seedChannels = (
    label: string,
    channels: Array<{ name: string; url: string }>,
  ): { sourceId: string; channelIds: string[] } => {
    const dbh = harness.owned.ctx.dbh;
    sourceSeq += 1;
    const sourceId = `sweep-source-${sourceSeq}`;
    const now = new Date().toISOString();
    dbh.sqlite
      .prepare(
        `INSERT INTO iptv_sources
           (id, user_id, name, type, url, channel_count, is_enabled, sync_interval_minutes,
            sync_status, created_at, updated_at)
         VALUES (?, NULL, ?, 'm3u', ?, ?, 1, 0, 'success', ?, ?)`,
      )
      .run(sourceId, label, 'https://sources.example/playlist.m3u', channels.length, now, now);

    const channelIds: string[] = [];
    channels.forEach((channel, index) => {
      const id = `${sourceId}-ch-${index}`;
      channelIds.push(id);
      dbh.sqlite
        .prepare(
          `INSERT INTO iptv_channels
             (id, source_id, external_id, name, url, is_enabled, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(id, sourceId, `ext-${index}`, channel.name, channel.url, index, now, now);
    });
    return { sourceId, channelIds };
  };

  /** Poll until the sweep leaves `running` (it executes out of band). */
  const waitForJob = async (): Promise<Record<string, unknown>> => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const response = await harness.app.inject({
        method: 'GET',
        url: '/api/iptv/health-check',
        headers: auth(adminToken),
      });
      const job = response.json<{ job: Record<string, unknown> | null }>().job;
      if (job !== null && job.status !== 'running') return job;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('health check job did not finish in time');
  };

  const enabledCount = (sourceId: string): number => {
    const row = harness.owned.ctx.dbh.sqlite
      .prepare(`SELECT COUNT(*) AS n FROM iptv_channels WHERE source_id = ? AND is_enabled = 1`)
      .get(sourceId) as { n: number };
    return Number(row.n);
  };

  it('keeps a slow active sweep addressable when the finished job history fills', () => {
    const { dbh, settings } = harness.owned.ctx;
    const checker = new IptvHealthChecker({
      dbh, settings,
      fetchFn: (_url, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      }),
    });
    const viewer = { userId: 'test-admin', isAdmin: true };
    const params = { ...viewer, sourceId: null, sourceName: null, excludeUnavailable: true, timeoutMs: 1000, concurrency: 1 };
    const active = checker.start({ ...params, channels: [{
      id: 'slow-channel', sourceId: 'slow-source', name: 'Slow',
      url: 'https://slow.example/live', proxyUrl: null,
    }] });
    try {
      const firstFinished = checker.start({ ...params, channels: [] });
      for (let index = 0; index < 20; index += 1) checker.start({ ...params, channels: [] });

      expect(checker.getJob(firstFinished.id, viewer)).toBeNull();
      expect(checker.getJob(active.id, viewer)?.status).toBe('running');
      expect(checker.isSourceChecking('slow-source')).toBe(true);
      expect(checker.cancel(active.id, viewer).status).toBe('cancelled');
    } finally {
      checker.stopAll();
    }
  });

  it('reports a rolled-back SQLite batch as failed, without counting an exclusion', async () => {
    const deadUrl = 'https://write-failure.example/dead.m3u8';
    const { sourceId, channelIds: [channelId] } = seedChannels('write failure', [{ name: 'Dead', url: deadUrl }]);
    const sqlite = harness.owned.ctx.dbh.sqlite;
    sqlite.exec('CREATE TEMP TRIGGER test_health_write_failure BEFORE UPDATE OF health_status ON iptv_channels ' +
      "BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
    const spy = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue(response('gone', { status: 404, finalUrl: deadUrl }));
    try {
      const started = await harness.app.inject({ method: 'POST', url: '/api/iptv/health-check', headers: auth(adminToken), payload: { sourceId } });
      expect(started.statusCode).toBe(202);
      expect(await waitForJob()).toMatchObject({ status: 'failed', checked: 1, offline: 1, excluded: 0 });
      const row = sqlite.prepare('SELECT health_status FROM iptv_channels WHERE id = ?').get(channelId);
      expect(row).toEqual({ health_status: 'unknown' });
      expect(enabledCount(sourceId)).toBe(1);
    } finally {
      spy.mockRestore();
      sqlite.exec('DROP TRIGGER test_health_write_failure');
    }
  });

  it('preserves unchanged exclusions on refresh and resets them when the stream changes', async () => {
    const { sourceId } = seedChannels('persist health', []);
    let streamUrl = 'https://persist.example/dead.m3u8';
    const spy = vi.spyOn(ssrf, 'safeFetch').mockImplementation(async (url) =>
      url === 'https://sources.example/playlist.m3u'
        ? response('#EXTM3U\n#EXTINF:-1 tvg-id="persist",Dead\n' + streamUrl + '\n', { finalUrl: url })
        : response('gone', { status: 404, finalUrl: url }),
    );
    const refresh = () => harness.app.inject({ method: 'POST', url: '/api/iptv/sources/' + sourceId + '/refresh', headers: auth(adminToken) });

    try {
      expect((await refresh()).statusCode).toBe(200);
      const started = await harness.app.inject({ method: 'POST', url: '/api/iptv/health-check', headers: auth(adminToken), payload: { sourceId } });
      expect(started.statusCode).toBe(202);
      expect(await waitForJob()).toMatchObject({ status: 'completed', excluded: 1 });

      const unchanged = await refresh();
      expect(unchanged.statusCode).toBe(200);
      expect(unchanged.json()).toMatchObject({ channelCount: 0, disabledChannelCount: 1 });
      expect(enabledCount(sourceId)).toBe(0);

      streamUrl = 'https://persist.example/replacement.m3u8';
      const changed = await refresh();
      expect(changed.json()).toMatchObject({ channelCount: 1, disabledChannelCount: 0 });
      expect(enabledCount(sourceId)).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('excludes the dead channel, keeps the live one and updates the source counters', async () => {
    const liveUrl = 'https://live.example/good.m3u8';
    const deadUrl = 'https://live.example/dead.m3u8';
    const ids = seedChannels('sweep-exclude', [
      { name: 'Good', url: liveUrl },
      { name: 'Dead', url: deadUrl },
    ]);

    const spy = vi.spyOn(ssrf, 'safeFetch').mockImplementation((async (url: string) => {
      if (url === liveUrl) {
        return response('#EXTM3U\nseg.ts\n', { finalUrl: liveUrl });
      }
      if (url === 'https://live.example/seg.ts') {
        return response(TS_BODY, { contentType: 'video/mp2t' });
      }
      if (url === deadUrl) return response('gone', { status: 404, finalUrl: deadUrl });
      throw new Error(`unexpected fetch of ${url}`);
    }) as typeof ssrf.safeFetch);

    try {
      const started = await harness.app.inject({
        method: 'POST',
        url: '/api/iptv/health-check',
        headers: auth(adminToken),
        payload: { sourceId: ids.sourceId, excludeUnavailable: true },
      });
      expect(started.statusCode).toBe(202);
      expect(started.json<{ total: number }>().total).toBe(2);

      const job = await waitForJob();
      expect(job.status).toBe('completed');
      expect(job.online).toBe(1);
      expect(job.offline).toBe(1);
      expect(job.excluded).toBe(1);

      expect(enabledCount(ids.sourceId)).toBe(1);

      const sources = await harness.app.inject({
        method: 'GET',
        url: '/api/iptv/sources',
        headers: auth(adminToken),
      });
      const row = sources
        .json<Array<{ id: string; channelCount: number; disabledChannelCount: number }>>()
        .find((entry) => entry.id === ids.sourceId);
      expect(row?.channelCount).toBe(1);
      expect(row?.disabledChannelCount).toBe(1);

      const recheck = await harness.app.inject({
        method: 'POST', url: '/api/iptv/health-check', headers: auth(adminToken),
        payload: { sourceId: ids.sourceId, includeDisabled: true },
      });
      expect(recheck.statusCode).toBe(202);
      expect(await waitForJob()).toMatchObject({ status: 'completed', offline: 1, excluded: 0 });

      const channels = await harness.app.inject({
        method: 'GET',
        url: `/api/iptv/channels?sourceId=${ids.sourceId}`,
        headers: auth(adminToken),
      });
      expect(channels.statusCode).toBe(200);
      const list = channels.json<Array<{ name: string; healthStatus: string; latencyMs: number | null }>>();
      expect(list.map((channel) => channel.healthStatus)).toEqual(['online']);
      expect(list[0]?.latencyMs).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('short-circuits a source whose host does not resolve', async () => {
    const urls = [
      'https://nowhere.example/a.m3u8',
      'https://nowhere.example/b.m3u8',
      'https://nowhere.example/c.m3u8',
    ];
    const ids = seedChannels(
      'sweep-dns',
      urls.map((url, index) => ({ name: `Dead ${index}`, url })),
    );

    let networkCalls = 0;
    const spy = vi.spyOn(ssrf, 'safeFetch').mockImplementation((async (url: string) => {
      networkCalls += 1;
      expect(url.startsWith('https://nowhere.example/')).toBe(true);
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    }) as typeof ssrf.safeFetch);

    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/iptv/health-check',
        headers: auth(adminToken),
        payload: { sourceId: ids.sourceId, excludeUnavailable: true, concurrency: 1 },
      });
      const job = await waitForJob();
      expect(job.status).toBe('completed');
      expect(job.offline).toBe(3);
      // A DNS failure condemns the host: with serial probing the remaining two
      // URLs are failed without another network call.
      expect(networkCalls).toBe(1);
      expect(enabledCount(ids.sourceId)).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('restores the channels a sweep excluded', async () => {
    const deadUrl = 'https://restore.example/dead.m3u8';
    const ids = seedChannels('sweep-restore', [{ name: 'Dead', url: deadUrl }]);

    const spy = vi.spyOn(ssrf, 'safeFetch').mockImplementation((async () =>
      response('boom', { status: 500, finalUrl: deadUrl })) as typeof ssrf.safeFetch);

    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/iptv/health-check',
        headers: auth(adminToken),
        payload: { sourceId: ids.sourceId, excludeUnavailable: true },
      });
      await waitForJob();
      expect(enabledCount(ids.sourceId)).toBe(0);

      const restored = await harness.app.inject({
        method: 'POST',
        url: `/api/iptv/sources/${ids.sourceId}/restore-channels`,
        headers: auth(adminToken),
      });
      expect(restored.statusCode).toBe(200);
      expect(restored.json<{ restored: number }>().restored).toBe(1);
      expect(enabledCount(ids.sourceId)).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('cancels a running sweep', async () => {
    const ids = seedChannels(
      'sweep-cancel',
      Array.from({ length: 6 }, (_, index) => ({
        name: `Slow ${index}`,
        url: `https://slow.example/${index}.m3u8`,
      })),
    );

    // Never resolves within the test: the sweep must be stoppable while its
    // probes are still in flight.
    const spy = vi.spyOn(ssrf, 'safeFetch').mockImplementation((async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return response(TS_BODY, { contentType: 'video/mp2t' });
    }) as typeof ssrf.safeFetch);

    try {
      const started = await harness.app.inject({
        method: 'POST',
        url: '/api/iptv/health-check',
        headers: auth(adminToken),
        payload: { sourceId: ids.sourceId, excludeUnavailable: true, concurrency: 1 },
      });
      expect(started.statusCode).toBe(202);
      const jobId = started.json<{ id: string }>().id;

      const cancelled = await harness.app.inject({
        method: 'POST',
        url: `/api/iptv/health-check/${jobId}/cancel`,
        headers: auth(adminToken),
      });
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json<{ status: string }>().status).toBe('cancelled');
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a non-owner without a verifiable source', async () => {
    // A plain user owns no IPTV source, so there is nothing they may verify —
    // the sweep is a privileged, network-heavy action and must 403 rather than
    // silently probing the admin's sources.
    const userToken = (
      await createUserAndLogin(harness.app, adminToken, 'sweep-viewer')
    ).accessToken;
    const denied = await harness.app.inject({
      method: 'POST',
      url: '/api/iptv/health-check',
      headers: auth(userToken),
      payload: {},
    });
    expect(denied.statusCode).toBe(403);
  });

  it('requires authentication', async () => {
    const denied = await harness.app.inject({
      method: 'POST',
      url: '/api/iptv/health-check',
      payload: {},
    });
    expect([401, 403]).toContain(denied.statusCode);
  });
});
