import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { auth, createHarness, createUserAndLogin, login, waitFor, type TestHarness } from './helpers/harness.js';
/**
 * Scheduler / quota / IPTV integration coverage.
 *
 * These exercise the parts that cannot be unit tested: real concurrency limits
 * backed by DB rows, real `du` over the temp tree, SSRF-filtered playlist refresh
 * against a live loopback server.
 */

let harness: TestHarness;

beforeAll(async () => {
  harness = await createHarness({ globalConcurrency: 2 });
});

afterAll(async () => {
  await harness.close();
});

describe('recording progress', () => {
  it.each([
    { stream: 'live-stream', options: {}, live: true, limited: false },
    { stream: 'live-stream', options: { liveRecordLimit: '00:01:00', liveRealTimeMerge: false }, live: true, limited: true },
    { stream: 'vod', options: { liveRealTimeMerge: true }, live: false, limited: false },
    { stream: 'vod-with-warning-text', options: {}, live: false, limited: false },
  ])('uses engine detection and disk size only for live sources ($stream, limited=$limited)', async ({ stream, options, live, limited }) => {
    const running = await createHarness({ hangingRecorder: true });
    try {
      const session = await login(running.app, 'admin', running.adminPassword);
      const { recorder, storage } = running.owned.ctx;
      const { task } = recorder.enqueue({ userId: session.userId, url: 'https://93.184.215.14/' + stream + '.m3u8', options });
      const getTask = async () => (await running.app.inject({
        method: 'GET', url: '/api/tasks/' + task.id, headers: auth(session.accessToken),
      })).json();
      await waitFor(() => recorder.getLogLines(task.id).some((line) => line.startsWith('Vid ')));
      const initial = await getTask();
      expect(initial).toMatchObject({ isLive: live, status: 'running' });
      if (limited) expect(initial.progress).toBeLessThan(100);
      else expect(initial.progress).toBe(live ? 0 : 10);

      // Live size comes from the temp segments when the final directory is empty.
      const dir = storage.userTaskTempDir(session.userId, task.id);
      fs.writeFileSync(dir + '/segment.ts', Buffer.alloc(4096));
      if (live) {
        await waitFor(async () => (await getTask()).downloadedBytes === 4096, 5_000);
        const update = await getTask();
        expect(update.totalBytes).toBeNull();
        if (limited) expect(update.progress).toBeGreaterThan(0);
        else expect(update.progress).toBe(0);
      } else {
        expect((await getTask()).downloadedBytes).toBe(1024 * 1024);
      }
    } finally {
      await running.close();
    }
  }, 15_000);

  it('detects a live stream whose log lines are physically glued together', async () => {
    // End-to-end regression for the production capture: the recorder writes
    // `...~01m20s13:01:36.153 WARN : Live stream found13:01:36.154 INFO : ...` and
    // `...28 secondsVid Kbps 00m00s/01m00s 0/15 Recording 0% -` on one physical line.
    // Before the ring buffer split those, `isLive` stayed false and a manual stop
    // produced `cancelled` with no file.
    const running = await createHarness({ gluedLiveRecorder: true });
    try {
      const session = await login(running.app, 'admin', running.adminPassword);
      const { recorder, storage } = running.owned.ctx;
      const { task } = recorder.enqueue({
        userId: session.userId,
        url: 'https://93.184.215.14/live-stream.m3u8',
        options: { liveRealTimeMerge: true },
      });
      const getTask = async () =>
        (
          await running.app.inject({
            method: 'GET',
            url: '/api/tasks/' + task.id,
            headers: auth(session.accessToken),
          })
        ).json<{ isLive: boolean; status: string; progress: number; downloadedBytes: number }>();

      await waitFor(async () => (await getTask()).isLive === true, 10_000);
      const live = await getTask();
      expect(live.status).toBe('running');
      expect(live.progress).toBe(0);

      // Segments land in the temp tree while the engine merges in real time.
      const tempDir = storage.userTaskTempDir(session.userId, task.id);
      fs.writeFileSync(tempDir + '/segment.ts', Buffer.alloc(8192));
      await waitFor(async () => (await getTask()).downloadedBytes > 0, 5_000);
      expect((await getTask()).downloadedBytes).toBe(8192);

      // A manual stop of a real-time-merged capture must keep the file.
      const saveDir = storage.userTaskDownloadDir(session.userId, task.id);
      fs.writeFileSync(saveDir + '/recording.mp4', Buffer.alloc(4096));
      const stopped = await running.app.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/stop`,
        headers: auth(session.accessToken),
      });
      expect(stopped.statusCode).toBe(200);
      expect(stopped.json()).toMatchObject({ status: 'completed', progress: 100, downloadedBytes: 4096 });

      const files = await running.app.inject({
        method: 'GET',
        url: '/api/files',
        headers: auth(session.accessToken),
      });
      const produced = files.json<Array<{ taskId: string | null }>>().find((f) => f.taskId === task.id);
      expect(produced).toMatchObject({ name: 'recording.mp4', sizeBytes: 4096 });
    } finally {
      await running.close();
    }
  }, 40_000);

  it('preserves a real-time merge output on manual stop without a live warning', async () => {
    const running = await createHarness({ hangingRecorder: true });
    try {
      const session = await login(running.app, 'admin', running.adminPassword);
      const { recorder, storage } = running.owned.ctx;
      const { task } = recorder.enqueue({
        userId: session.userId,
        url: 'https://93.184.215.14/live-without-warning.m3u8',
        options: { liveRealTimeMerge: true },
      });
      await waitFor(() => recorder.getLogLines(task.id).some((line) => line.includes('Recording 6%')));
      const saveDir = storage.userTaskDownloadDir(session.userId, task.id);
      fs.writeFileSync(saveDir + '/recording.mp4', Buffer.alloc(4096));
      const stopped = await running.app.inject({
        method: 'POST',
        url: '/api/tasks/' + task.id + '/stop',
        headers: auth(session.accessToken),
      });
      expect(stopped.statusCode).toBe(200);
      expect(stopped.json()).toMatchObject({ isLive: false, status: 'completed', downloadedBytes: 4096 });
    } finally {
      await running.close();
    }
  }, 15_000);

  it('does not overwrite the final byte count when an in-flight live size scan finishes after stop', async () => {
    const running = await createHarness({ hangingRecorder: true });
    try {
      const session = await login(running.app, 'admin', running.adminPassword);
      const { recorder, storage } = running.owned.ctx;
      const { task } = recorder.enqueue({
        userId: session.userId, url: 'https://93.184.215.14/live-stream.m3u8', options: { liveRealTimeMerge: true },
      });
      const dir = storage.userTaskDownloadPath(session.userId, task.id);
      const directorySize = storage.directorySize.bind(storage);
      let entered = false;
      let release!: (size: number) => void;
      const pending = new Promise<number>((resolve) => { release = resolve; });
      const scan = vi.spyOn(storage, 'directorySize').mockImplementation((path) => {
        if (path !== dir) return directorySize(path);
        entered = true;
        return pending;
      });
      try {
        await waitFor(() => entered, 5_000);
        fs.writeFileSync(dir + '/partial.ts', Buffer.alloc(4096));
        await recorder.stopTask(task.id);
        release(512);
        await pending;
        const result = await running.app.inject({
          method: 'GET', url: '/api/tasks/' + task.id, headers: auth(session.accessToken),
        });
        expect(result.json()).toMatchObject({ status: 'completed', progress: 100, downloadedBytes: 4096 });
      } finally {
        release(512);
        scan.mockRestore();
      }
    } finally {
      await running.close();
    }
  }, 15_000);
});

describe('concurrency limits', () => {
  function pauseLookup(hostname: string) {
    const resolver: {
      lookup(host: string, options: dns.LookupAllOptions): Promise<dns.LookupAddress[]>;
    } = dns.promises;
    const realLookup = resolver.lookup.bind(resolver);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const lookup = vi.spyOn(resolver, 'lookup').mockImplementation(async (host, options) => {
      if (host !== hostname) return realLookup(host, options);
      entered();
      await gate;
      return [{ address: '93.184.215.14', family: 4 }];
    });
    return { started, release, restore: () => { release(); lookup.mockRestore(); } };
  }

  it('does not spawn a queued task cancelled during recording preflight', async () => {
    const hanging = await createHarness({ hangingRecorder: true, globalConcurrency: 2 });
    const lookup = pauseLookup('slow-recording.example');
    try {
      const session = await login(hanging.app, 'admin', hanging.adminPassword);
      const recorder = hanging.owned.ctx.recorder;
      const { task } = recorder.enqueue({ userId: session.userId, url: 'https://slow-recording.example/live.m3u8' });
      await lookup.started;
      const stop = await hanging.app.inject({
        method: 'POST', url: '/api/tasks/' + task.id + '/stop', headers: auth(session.accessToken),
      });
      expect(stop.json().status).toBe('cancelled');
      const next = recorder.enqueue({ userId: session.userId, url: 'https://93.184.215.14/next.m3u8' }).task;
      lookup.release();
      await waitFor(() => recorder.getRunningSnapshot().some(({ taskId }) => taskId === next.id));
      expect(recorder.getRunningSnapshot().map(({ taskId }) => taskId)).toEqual([next.id]);
    } finally {
      lookup.restore();
      await hanging.close();
    }
  });

  it('rejects an edit if a queued task starts while its new URL is checked', async () => {
    const hanging = await createHarness({ hangingRecorder: true });
    const lookup = pauseLookup('slow-edit.example');
    try {
      const session = await login(hanging.app, 'admin', hanging.adminPassword);
      const recorder = hanging.owned.ctx.recorder;
      const original = 'https://93.184.215.14/live.m3u8';
      const { task } = recorder.enqueue({ userId: session.userId, url: original, autoStart: false });
      const url = '/api/tasks/' + task.id;
      const headers = auth(session.accessToken);
      const edit = hanging.app.inject({
        method: 'PATCH', url, headers, payload: { url: 'https://slow-edit.example/live.m3u8' },
      });
      await lookup.started;
      recorder.schedule();
      await waitFor(() => recorder.getRunningSnapshot().some(({ taskId }) => taskId === task.id));
      lookup.release();
      expect((await edit).statusCode).toBe(409);
      expect((await hanging.app.inject({ method: 'GET', url, headers })).json().url).toBe(original);
    } finally {
      lookup.restore();
      await hanging.close();
    }
  });

  it('queues tasks beyond the global limit and starts them as slots free up', async () => {
    const hanging = await createHarness({ hangingRecorder: true, globalConcurrency: 1 });
    try {
      const session = await login(hanging.app, 'admin', hanging.adminPassword);

      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const response = await hanging.app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: auth(session.accessToken),
          payload: { url: `https://example.com/live/conc-${i}.m3u8`, title: `conc ${i}` },
        });
        expect(response.statusCode).toBe(201);
        ids.push(response.json<{ id: string }>().id);
      }

      // With a global limit of 1, exactly one task may be live.
      await waitFor(() => hanging.owned.ctx.recorder.getRunningSnapshot().length === 1, 15_000);
      expect(hanging.owned.ctx.recorder.getRunningSnapshot()).toHaveLength(1);

      const statuses = await Promise.all(
        ids.map(async (id) => {
          const response = await hanging.app.inject({
            method: 'GET',
            url: `/api/tasks/${id}`,
            headers: auth(session.accessToken),
          });
          return response.json<{ status: string }>().status;
        }),
      );
      expect(statuses.filter((status) => status === 'running')).toHaveLength(1);
      expect(statuses.filter((status) => status === 'queued')).toHaveLength(2);

      const stats = await hanging.app.inject({
        method: 'GET',
        url: '/api/tasks/stats',
        headers: auth(session.accessToken),
      });
      expect(stats.json<{ runningCount: number; queuedCount: number }>().runningCount).toBe(1);
      expect(stats.json<{ queuedCount: number }>().queuedCount).toBe(2);

      // Free the slot: a queued task must be promoted automatically.
      const running = hanging.owned.ctx.recorder.getRunningSnapshot()[0];
      expect(running).toBeDefined();
      await hanging.owned.ctx.recorder.stopTask(running?.taskId ?? '', 'user');

      // The stopped task's process exits asynchronously, so wait for a *different*
      // task id to own the single slot.
      await waitFor(() => {
        const snapshot = hanging.owned.ctx.recorder.getRunningSnapshot();
        return snapshot.length === 1 && snapshot[0]?.taskId !== running?.taskId;
      }, 20_000);

      const promoted = hanging.owned.ctx.recorder.getRunningSnapshot()[0];
      expect(promoted?.taskId).toBeDefined();
      expect(promoted?.taskId).not.toBe(running?.taskId);
    } finally {
      await hanging.close();
    }
  }, 60_000);
});

describe('storage quota', () => {
  it('rejects a task when the user quota is already exhausted', async () => {
    const quotaHarness = await createHarness({ globalConcurrency: 2 });
    try {
      const admin = await login(quotaHarness.app, 'admin', quotaHarness.adminPassword);
      const user = await createUserAndLogin(quotaHarness.app, admin.accessToken, 'quota-user');

      // Squeeze the quota down to 1 byte.
      const updated = await quotaHarness.app.inject({
        method: 'PUT',
        url: '/api/admin/users/quota-user',
        headers: auth(admin.accessToken),
        payload: { storageQuotaBytes: 1 },
      });
      expect(updated.statusCode).toBe(200);

      // A fake file already exists on the "used" side of the ledger. It is created
      // through the real recorder path so the FK relationships stay valid.
      const ctx = quotaHarness.owned.ctx;
      const seeded = await quotaHarness.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(user.accessToken),
        payload: { url: 'https://example.com/live/seed.m3u8' },
      });
      expect(seeded.statusCode).toBe(201);
      const seededId = seeded.json<{ id: string }>().id;

      // Let it finish, then shrink the quota below the produced file size.
      await waitFor(async () => {
        const response = await quotaHarness.app.inject({
          method: 'GET',
          url: `/api/tasks/${seededId}`,
          headers: auth(user.accessToken),
        });
        return response.json<{ status: string }>().status === 'completed';
      }, 20_000);

      const shrunk = await quotaHarness.app.inject({
        method: 'PUT',
        url: '/api/admin/users/quota-user',
        headers: auth(admin.accessToken),
        payload: { storageQuotaBytes: 1 },
      });
      expect(shrunk.statusCode).toBe(200);
      // The 2 KiB output already exceeds the 1 byte quota.
      expect(await ctx.recorder.usageBytes(user.userId)).toBeGreaterThan(1);

      const created = await quotaHarness.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(user.accessToken),
        payload: { url: 'https://example.com/live/quota.m3u8' },
      });
      expect(created.statusCode).toBe(201);
      const createdId = created.json<{ id: string }>().id;

      // The scheduler must fail it rather than start it.
      await waitFor(async () => {
        const response = await quotaHarness.app.inject({
          method: 'GET',
          url: `/api/tasks/${createdId}`,
          headers: auth(user.accessToken),
        });
        const task = response.json<{ status: string; errorCode: string | null }>();
        return task.status === 'failed';
      }, 15_000);

      const final = await quotaHarness.app.inject({
        method: 'GET',
        url: `/api/tasks/${createdId}`,
        headers: auth(user.accessToken),
      });
      const task = final.json<{ status: string; errorCode: string }>();
      expect(task.status).toBe('failed');
      expect(task.errorCode).toBe('QUOTA_EXCEEDED');
    } finally {
      await quotaHarness.close();
    }
  }, 60_000);

  it('reports real disk usage in GET /api/files/storage', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/files/storage',
      headers: auth(admin.accessToken),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ usedBytes: number; fileCount: number; temporaryBytes?: number }>();
    expect(body.usedBytes).toBeGreaterThanOrEqual(0);
    expect(typeof body.temporaryBytes).toBe('number');
  });
});

describe('IPTV', () => {
  it('is disabled by default and rejects /api/iptv/sources', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/iptv/sources',
      headers: auth(admin.accessToken),
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('FORBIDDEN');
  });

  it('enables the feature from settings and lists sources', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const enabled = await harness.app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: auth(admin.accessToken),
      payload: { iptvEnabled: true },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json<{ iptvEnabled: boolean }>().iptvEnabled).toBe(true);

    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/iptv/sources',
      headers: auth(admin.accessToken),
    });
    expect(response.statusCode).toBe(200);
    expect(Array.isArray(response.json())).toBe(true);
  });

  it('blocks an SSRF playlist refresh to a private address', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources',
      headers: auth(admin.accessToken),
      payload: {
        name: 'internal-target',
        type: 'm3u',
        url: 'http://169.254.169.254/latest/meta-data/',
      },
    });
    expect(created.statusCode).toBe(201);
    const sourceId = created.json<{ id: string }>().id;

    const refresh = await harness.app.inject({
      method: 'POST',
      url: `/api/iptv/sources/${sourceId}/refresh`,
      headers: auth(admin.accessToken),
    });
    expect(refresh.statusCode).toBe(400);
    expect(refresh.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');
  }, 30_000);

  it('blocks the image proxy for a private target', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/iptv/image-proxy?url=${encodeURIComponent('http://127.0.0.1:22/logo.png')}`,
      headers: auth(admin.accessToken),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');
  });

  it('requires authentication on the image proxy', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/iptv/image-proxy?url=${encodeURIComponent('https://example.com/logo.png')}`,
    });
    expect(response.statusCode).toBe(401);
  });

  it('parses a real M3U playlist fetched from a local test server', async () => {
    // A loopback HTTP server is exactly what SSRF protection blocks, so this test
    // opts into `iptvAllowPrivateProxy` — proving the allow-list is the only gate.
    const playlist = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="cctv1" tvg-logo="https://example.com/1.png" group-title="央视",CCTV-1 综合',
      'https://example.com/live/cctv1.m3u8',
      '#EXTINF:-1 tvg-id="cctv2" group-title="央视",CCTV-2 财经',
      'https://example.com/live/cctv2.m3u8',
    ].join('\n');

    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'audio/x-mpegurl' });
      response.end(playlist);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const admin = await login(harness.app, 'admin', harness.adminPassword);

      const settings = await harness.app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        headers: auth(admin.accessToken),
        payload: { iptvEnabled: true, iptvAllowPrivateProxy: true },
      });
      expect(settings.statusCode).toBe(200);

      const created = await harness.app.inject({
        method: 'POST',
        url: '/api/admin/iptv-sources',
        headers: auth(admin.accessToken),
        payload: {
          name: 'local-playlist',
          type: 'm3u',
          url: `http://127.0.0.1:${port}/playlist.m3u`,
        },
      });
      expect(created.statusCode).toBe(201);
      const sourceId = created.json<{ id: string }>().id;

      const refresh = await harness.app.inject({
        method: 'POST',
        url: `/api/iptv/sources/${sourceId}/refresh`,
        headers: auth(admin.accessToken),
      });
      expect(refresh.statusCode).toBe(200);
      const source = refresh.json<{ channelCount: number; syncStatus: string }>();
      expect(source.syncStatus).toBe('success');
      expect(source.channelCount).toBe(2);

      const channels = await harness.app.inject({
        method: 'GET',
        url: `/api/iptv/channels?sourceId=${sourceId}`,
        headers: auth(admin.accessToken),
      });
      expect(channels.statusCode).toBe(200);
      const list = channels.json<Array<{ name: string; groupTitle: string | null; tvgId: string | null }>>();
      expect(list).toHaveLength(2);
      expect(list[0]?.name).toBe('CCTV-1 综合');
      expect(list[0]?.groupTitle).toBe('央视');
      expect(list[0]?.tvgId).toBe('cctv1');

      // Server-side search must work for the 16:9 preview page.
      const searched = await harness.app.inject({
        method: 'GET',
        url: `/api/iptv/channels?q=CCTV-2`,
        headers: auth(admin.accessToken),
      });
      expect(searched.json<unknown[]>()).toHaveLength(1);

      // Batch "add to record queue" from channels.
      const record = await harness.app.inject({
        method: 'POST',
        url: '/api/iptv/channels/record',
        headers: auth(admin.accessToken),
        payload: { channelIds: list.map((_, index) => channels.json<Array<{ id: string }>>()[index]?.id) },
      });
      expect(record.statusCode).toBe(201);
      expect(record.json<unknown[]>()).toHaveLength(2);

      // Restore the default (private proxies off) so later tests see production-like rules.
      await harness.app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        headers: auth(admin.accessToken),
        payload: { iptvAllowPrivateProxy: false },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);

  it('refuses to queue an IPTV channel that points at a private target', async () => {
    // A hostile playlist can plant `http://169.254.169.254/...` as a channel URL;
    // queueing it must be blocked exactly like a direct task creation.
    const playlist = [
      '#EXTM3U',
      '#EXTINF:-1 group-title="meta",Metadata channel',
      'http://169.254.169.254/latest/meta-data/',
    ].join('\n');

    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'audio/x-mpegurl' });
      response.end(playlist);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const admin = await login(harness.app, 'admin', harness.adminPassword);
      await harness.app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        headers: auth(admin.accessToken),
        payload: { iptvEnabled: true, iptvAllowPrivateProxy: true },
      });

      const created = await harness.app.inject({
        method: 'POST',
        url: '/api/admin/iptv-sources',
        headers: auth(admin.accessToken),
        payload: {
          name: 'hostile-playlist',
          type: 'm3u',
          url: `http://127.0.0.1:${String(port)}/hostile.m3u`,
        },
      });
      expect(created.statusCode).toBe(201);
      const sourceId = created.json<{ id: string }>().id;

      const refresh = await harness.app.inject({
        method: 'POST',
        url: `/api/iptv/sources/${sourceId}/refresh`,
        headers: auth(admin.accessToken),
      });
      expect(refresh.statusCode).toBe(200);

      const channels = await harness.app.inject({
        method: 'GET',
        url: `/api/iptv/channels?sourceId=${sourceId}`,
        headers: auth(admin.accessToken),
      });
      const list = channels.json<Array<{ id: string; url: string }>>();
      expect(list).toHaveLength(1);
      expect(list[0]?.url).toBe('http://169.254.169.254/latest/meta-data/');

      // `allowPrivate` is on (that is how the loopback playlist was fetched), but a
      // cloud metadata address stays blocked — the escape hatch only covers
      // loopback/RFC1918, never the metadata service.
      const record = await harness.app.inject({
        method: 'POST',
        url: '/api/iptv/channels/record',
        headers: auth(admin.accessToken),
        payload: { channelIds: [list[0]?.id] },
      });
      expect(record.statusCode).toBe(400);
      expect(record.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');
    } finally {
      const admin = await login(harness.app, 'admin', harness.adminPassword);
      await harness.app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        headers: auth(admin.accessToken),
        payload: { iptvAllowPrivateProxy: false },
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);

  it('honours per-group IPTV access lists', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);

    const groupCreated = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      headers: auth(admin.accessToken),
      payload: { name: 'IPTV Restricted', canUseIptv: true, maxConcurrentTasks: 2 },
    });
    expect(groupCreated.statusCode).toBe(201);
    const groupId = groupCreated.json<{ id: string }>().id;

    const access = await harness.app.inject({
      method: 'PUT',
      url: `/api/admin/groups/${groupId}/iptv-access`,
      headers: auth(admin.accessToken),
      payload: { allowAllSources: false, sourceIds: ['source-a', 'source-b'] },
    });
    expect(access.statusCode).toBe(200);
    const body = access.json<{ allowAllSources: boolean; sourceIds: string[] }>();
    expect(body.allowAllSources).toBe(false);
    expect(body.sourceIds).toEqual(['source-a', 'source-b']);

    // The schema rejects an empty allow-list when allowAllSources is false.
    const invalid = await harness.app.inject({
      method: 'PUT',
      url: `/api/admin/groups/${groupId}/iptv-access`,
      headers: auth(admin.accessToken),
      payload: { allowAllSources: false, sourceIds: [] },
    });
    expect(invalid.statusCode).toBe(400);
  });
});

describe('audit log', () => {
  it('records login and task events and exposes them to admins only', async () => {
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/admin/audit-logs?limit=50',
      headers: auth(admin.accessToken),
    });
    expect(response.statusCode).toBe(200);
    const logs = response.json<Array<{ action: string; createdAt: string }>>();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.some((entry) => entry.action === 'user.login')).toBe(true);
    // No credential material may appear in the audit trail.
    expect(response.body).not.toContain('passwordHash');
    expect(response.body).not.toContain('Bearer ');

    // The alias exists too.
    const alias = await harness.app.inject({
      method: 'GET',
      url: '/api/admin/audit',
      headers: auth(admin.accessToken),
    });
    expect(alias.statusCode).toBe(200);
  });
});

describe('unknown routes', () => {
  it('returns the JSON error envelope', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json<{ error: { code: string; message: string } }>().error.code).toBe('NOT_FOUND');
  });
});
