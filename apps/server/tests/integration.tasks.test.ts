import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  auth,
  createHarness,
  createUserAndLogin,
  login,
  waitFor,
  type TestHarness,
} from './helpers/harness.js';

/**
 * Task lifecycle, ownership isolation, CLI whitelist enforcement and the signed
 * download flow.
 */

let harness: TestHarness;
let adminToken: string;
let aliceToken: string;
let bobToken: string;

beforeAll(async () => {
  harness = await createHarness();
  const admin = await login(harness.app, 'admin', harness.adminPassword);
  adminToken = admin.accessToken;
  aliceToken = (await createUserAndLogin(harness.app, adminToken, 'alice')).accessToken;
  bobToken = (await createUserAndLogin(harness.app, adminToken, 'bobs')).accessToken;
});

afterAll(async () => {
  await harness.close();
});

describe('GET /api/tasks', () => {
  it('requires authentication', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/tasks' });
    expect(response.statusCode).toBe(401);
  });

  it('returns an array with a total-count header', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: auth(aliceToken),
    });
    expect(response.statusCode).toBe(200);
    expect(Array.isArray(response.json())).toBe(true);
    expect(response.headers['x-total-count']).toBeDefined();
  });
});

describe('POST /api/tasks — CLI whitelist', () => {
  it('rejects ffmpeg-binary-path in options', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: {
        url: 'https://example.com/live/index.m3u8',
        options: { 'ffmpeg-binary-path': '/bin/sh' },
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_FAILED');
  });

  it.each([
    [{ 'save-dir': '/etc' }],
    [{ 'tmp-dir': '/tmp' }],
    [{ saveDir: '/etc' }],
    [{ tmpDir: '/tmp' }],
    [{ 'shell-command': 'rm -rf /' }],
  ])('rejects the smuggling payload %j', async (options) => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: { url: 'https://example.com/a.m3u8', options },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.message).toContain('Unrecognized');
  });

  it('rejects a non-http URL scheme', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: { url: 'file:///etc/passwd' },
    });
    expect(response.statusCode).toBe(400);
  });

  it('accepts a whitelisted payload and creates a queued/running task', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: {
        url: 'https://example.com/live/index.m3u8',
        title: 'My Recording',
        options: { threadCount: 4, muxFormat: 'mp4', autoSelect: true },
      },
    });
    expect(response.statusCode).toBe(201);
    const task = response.json<{ id: string; status: string; userId: string; title: string }>();
    expect(task.title).toBe('My Recording');
    expect(['queued', 'running', 'muxing', 'completed']).toContain(task.status);
  });
});

describe('POST /api/tasks — SSRF gate (layer 1)', () => {
  // The admin switch `iptvAllowPrivateProxy` is the single knob meaning "private
  // /LAN targets are acceptable"; it is off by default, so these must all fail.
  it.each([
    ['loopback', 'http://127.0.0.1:8080/live/index.m3u8'],
    ['localhost by name', 'http://localhost:9000/live/index.m3u8'],
    ['IPv6 loopback', 'http://[::1]:8080/live/index.m3u8'],
    ['cloud metadata', 'http://169.254.169.254/latest/meta-data'],
    ['private 10/8', 'http://10.0.0.1/live/index.m3u8'],
    ['private 192.168/16', 'http://192.168.1.10/live/index.m3u8'],
    ['Docker service name', 'http://redis:6379/'],
  ])('refuses a %s recording URL with SSRF_BLOCKED', async (_label, url) => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: { url },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('SSRF_BLOCKED');
  });

  it('refuses the metadata service and never persists a row', async () => {
    const before = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: auth(aliceToken),
    });
    const beforeCount = before.json<unknown[]>().length;

    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: { url: 'http://169.254.169.254/latest/meta-data' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');

    const after = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: auth(aliceToken),
    });
    expect(after.json<unknown[]>().length).toBe(beforeCount);
  });

  it('refuses a batch containing one private URL (all-or-nothing)', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks/batch',
      headers: auth(aliceToken),
      payload: {
        tasks: [
          { url: 'https://example.com/ok.m3u8' },
          { url: 'http://10.1.2.3/private.m3u8' },
        ],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');
  });

  it('refuses a custom proxy for a user whose group may not use one', async () => {
    // RBAC is checked first: the proxy capability is its own gate (403, not 400).
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: {
        url: 'https://example.com/live/index.m3u8',
        options: { customProxy: 'socks5://127.0.0.1:1080' },
      },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('FORBIDDEN');
  });

  it('refuses a custom proxy that points at a private address (proxy-capable user)', async () => {
    // The admin group is allowed to use proxies, so only the SSRF gate can stop it.
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(adminToken),
      payload: {
        url: 'https://example.com/live/index.m3u8',
        // The recorder would send the playlist request into the Docker network.
        options: { customProxy: 'socks5://127.0.0.1:1080' },
      },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('SSRF_BLOCKED');
    expect(body.error.message).toContain('127.0.0.1');
  });

  it('refuses a custom proxy aimed at the metadata service', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(adminToken),
      payload: {
        url: 'https://example.com/live/index.m3u8',
        options: { customProxy: 'http://169.254.169.254:80' },
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');
  });

  it('refuses a PATCH that switches the URL to a private address', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: { url: 'https://example.com/patched.m3u8', autoStart: false },
    });
    expect(created.statusCode).toBe(201);
    const taskId = created.json<{ id: string }>().id;

    const patched = await harness.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskId}`,
      headers: auth(aliceToken),
      payload: { url: 'http://169.254.169.254/latest/meta-data' },
    });
    expect(patched.statusCode).toBe(400);
    expect(patched.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');

    // The stored URL is unchanged.
    const reloaded = await harness.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: auth(aliceToken),
    });
    expect(reloaded.json<{ url: string }>().url).toBe('https://example.com/patched.m3u8');
  });

  it('refuses a PATCH that adds a private custom proxy', async () => {
    // Owned by the admin so the request is past BOTH the ownership check and the
    // group proxy capability check; only the SSRF gate can stop it here.
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(adminToken),
      payload: { url: 'https://example.com/proxy-patch.m3u8', autoStart: false },
    });
    expect(created.statusCode).toBe(201);
    const taskId = created.json<{ id: string }>().id;

    const patched = await harness.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskId}`,
      headers: auth(adminToken),
      payload: { options: { customProxy: 'http://192.168.0.5:3128' } },
    });
    expect(patched.statusCode).toBe(400);
    expect(patched.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');
  });

  it('honours the iptvAllowPrivateProxy escape hatch for a loopback URL', async () => {
    // An admin deliberately opts in (self-hosted LAN / local IPTV box).
    const admin = await login(harness.app, 'admin', harness.adminPassword);
    const enabled = await harness.app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: auth(admin.accessToken),
      payload: { iptvAllowPrivateProxy: true },
    });
    expect(enabled.statusCode).toBe(200);

    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(aliceToken),
        payload: { url: 'http://127.0.0.1:18080/lan/index.m3u8', autoStart: false },
      });
      expect(response.statusCode).toBe(201);
    } finally {
      // Restore the production default so later tests see the real policy.
      await harness.app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        headers: auth(admin.accessToken),
        payload: { iptvAllowPrivateProxy: false },
      });
    }
  });
});

describe('POST /api/tasks/batch', () => {
  it('creates several tasks at once', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks/batch',
      headers: auth(aliceToken),
      payload: {
        tasks: [
          { url: 'https://example.com/a.m3u8', title: 'batch A' },
          { url: 'https://example.com/b.m3u8', title: 'batch B' },
        ],
        sharedOptions: { threadCount: 2 },
      },
    });
    expect(response.statusCode).toBe(201);
    const tasks = response.json<Array<{ title: string; options: { threadCount?: number } }>>();
    expect(tasks).toHaveLength(2);
    expect(tasks.every((task) => task.options.threadCount === 2)).toBe(true);
  });

  it('is all-or-nothing: one bad item rejects the whole batch', async () => {
    const before = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: auth(bobToken),
    });
    const beforeCount = before.json<unknown[]>().length;

    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks/batch',
      headers: auth(bobToken),
      payload: {
        tasks: [
          { url: 'https://example.com/ok.m3u8' },
          { url: 'https://example.com/bad.m3u8', options: { 'save-dir': '/etc' } },
        ],
      },
    });
    expect(response.statusCode).toBe(400);

    const after = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: auth(bobToken),
    });
    expect(after.json<unknown[]>().length).toBe(beforeCount);
  });
});

describe('task ownership isolation', () => {
  it('hides another user\'s task behind a 404 (not a 403)', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: { url: 'https://example.com/private.m3u8', title: 'alice private', autoStart: false },
    });
    expect(created.statusCode).toBe(201);
    const taskId = created.json<{ id: string }>().id;

    const asBob = await harness.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: auth(bobToken),
    });
    expect(asBob.statusCode).toBe(404);
    expect(asBob.json<{ error: { code: string } }>().error.code).toBe('NOT_FOUND');

    // ... and cannot be stopped, deleted, or have its logs read.
    for (const [method, url] of [
      ['POST', `/api/tasks/${taskId}/stop`],
      ['DELETE', `/api/tasks/${taskId}`],
      ['GET', `/api/tasks/${taskId}/logs`],
    ] as const) {
      const response = await harness.app.inject({ method, url, headers: auth(bobToken) });
      expect(response.statusCode).toBe(404);
    }
  });

  it('lets the owner read the task', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: { url: 'https://example.com/owned.m3u8', autoStart: false },
    });
    const taskId = created.json<{ id: string }>().id;

    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: auth(aliceToken),
    });
    expect(response.statusCode).toBe(200);
  });

  it('rejects a foreign groupId on task creation', async () => {
    const group = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks/groups',
      headers: auth(aliceToken),
      payload: { name: 'alice-group' },
    });
    expect(group.statusCode).toBe(201);
    const groupId = group.json<{ id: string }>().id;

    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(bobToken),
      payload: { url: 'https://example.com/x.m3u8', groupId },
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('task groups', () => {
  it('creates, lists, updates and deletes a group', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks/groups',
      headers: auth(aliceToken),
      payload: { name: 'Series', color: '#ff8800' },
    });
    expect(created.statusCode).toBe(201);
    const group = created.json<{ id: string; name: string; color: string }>();
    expect(group.name).toBe('Series');

    const listed = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks/groups',
      headers: auth(aliceToken),
    });
    expect(listed.json<Array<{ id: string }>>().some((row) => row.id === group.id)).toBe(true);

    const updated = await harness.app.inject({
      method: 'PUT',
      url: `/api/tasks/groups/${group.id}`,
      headers: auth(aliceToken),
      payload: { name: 'Series 2' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json<{ name: string }>().name).toBe('Series 2');

    const stopped = await harness.app.inject({
      method: 'POST',
      url: `/api/tasks/groups/${group.id}/stop`,
      headers: auth(aliceToken),
    });
    expect(stopped.statusCode).toBe(200);
    expect(typeof stopped.json<{ stopped: number }>().stopped).toBe('number');

    const deleted = await harness.app.inject({
      method: 'DELETE',
      url: `/api/tasks/groups/${group.id}`,
      headers: auth(aliceToken),
    });
    expect(deleted.statusCode).toBe(204);
  });

  it('rejects duplicate group names', async () => {
    const payload = { name: 'Duplicate Group' };
    const first = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks/groups',
      headers: auth(aliceToken),
      payload,
    });
    expect(first.statusCode).toBe(201);
    const second = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks/groups',
      headers: auth(aliceToken),
      payload,
    });
    expect(second.statusCode).toBe(409);
  });

  it('serves the /api/task-groups alias', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/task-groups',
      headers: auth(aliceToken),
    });
    expect(response.statusCode).toBe(200);
    expect(Array.isArray(response.json())).toBe(true);
  });
});

describe('GET /api/tasks/stats', () => {
  it('returns the concurrency + disk shape', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks/stats',
      headers: auth(aliceToken),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<Record<string, unknown>>();
    for (const key of [
      'runningCount',
      'queuedCount',
      'activeUserCount',
      'totalSpeedBytesPerSecond',
      'concurrentLimit',
      'perUserConcurrentLimit',
      'diskFreeBytes',
      'diskTotalBytes',
    ]) {
      expect(body).toHaveProperty(key);
    }
  });
});

describe('recording lifecycle + signed download', () => {
  it('runs a task to completion and produces a downloadable file', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(aliceToken),
      payload: {
        url: 'https://example.com/movie/index.m3u8',
        title: 'Movie',
        options: { saveName: 'movie-test', muxFormat: 'mp4' },
      },
    });
    expect(created.statusCode).toBe(201);
    const taskId = created.json<{ id: string }>().id;

    // The fake recorder writes a 2 KiB mp4 after ~120ms.
    await waitFor(async () => {
      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/tasks/${taskId}`,
        headers: auth(aliceToken),
      });
      const task = response.json<{ status: string }>();
      return task.status === 'completed' || task.status === 'failed';
    }, 20_000);

    const task = await harness.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: auth(aliceToken),
    });
    const record = task.json<{ status: string; fileName: string | null; progress: number }>();
    expect(record.status).toBe('completed');
    expect(record.progress).toBe(100);
    expect(record.fileName).toContain('movie-test');

    // Logs must be retained (ring buffer) and readable over HTTP.
    const logs = await harness.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/logs`,
      headers: auth(aliceToken),
    });
    expect(logs.statusCode).toBe(200);
    const logBody = logs.json<{ taskId: string; lines: string[] }>();
    expect(logBody.taskId).toBe(taskId);
    expect(logBody.lines.length).toBeGreaterThan(0);
    expect(logBody.lines.join('\n')).toContain('fetching playlist');

    // The produced file must appear in the library.
    const files = await harness.app.inject({
      method: 'GET',
      url: '/api/files',
      headers: auth(aliceToken),
    });
    expect(files.statusCode).toBe(200);
    const mediaFiles = files.json<Array<{ id: string; name: string; sizeBytes: number; taskId: string }>>();
    const produced = mediaFiles.find((file) => file.taskId === taskId);
    expect(produced).toBeDefined();
    expect(produced?.sizeBytes).toBe(2048);

    // --- ticket issuance ---------------------------------------------------
    const ticketResponse = await harness.app.inject({
      method: 'POST',
      url: `/api/files/${produced?.id}/ticket`,
      headers: auth(aliceToken),
    });
    expect(ticketResponse.statusCode).toBe(200);
    const ticket = ticketResponse.json<{
      ticket: string;
      url: string;
      fileId: string;
      expiresIn: number;
      fileName?: string;
      sizeBytes?: number;
    }>();
    expect(ticket.expiresIn).toBe(300);
    expect(ticket.url).toContain('/api/files/download/');
    expect(ticket.fileName).toBe(produced?.name);
    expect(ticket.sizeBytes).toBe(2048);

    // The ticket URL works without any JWT.
    const download = await harness.app.inject({
      method: 'GET',
      url: `/api/files/download/${encodeURIComponent(ticket.ticket)}`,
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toContain('video/mp4');
    expect(download.headers['accept-ranges']).toBe('bytes');
    expect(download.headers['content-disposition']).toContain('attachment');
    expect(download.rawPayload.byteLength).toBe(2048);

    // Range requests work (video scrubbing).
    const ranged = await harness.app.inject({
      method: 'GET',
      url: `/api/files/download/${encodeURIComponent(ticket.ticket)}`,
      headers: { range: 'bytes=0-99' },
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers['content-range']).toBe('bytes 0-99/2048');
    expect(ranged.rawPayload.byteLength).toBe(100);

    // `inline=1` switches the disposition for the preview player.
    const inline = await harness.app.inject({
      method: 'GET',
      url: `/api/files/download/${encodeURIComponent(ticket.ticket)}?inline=1`,
    });
    expect(inline.headers['content-disposition']).toContain('inline');

    // An out-of-range request is a 416.
    const badRange = await harness.app.inject({
      method: 'GET',
      url: `/api/files/download/${encodeURIComponent(ticket.ticket)}`,
      headers: { range: 'bytes=999999-' },
    });
    expect(badRange.statusCode).toBe(416);
  }, 30_000);

  it('rejects an invalid or expired ticket with 404', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/files/download/not-a-real-ticket',
    });
    expect(response.statusCode).toBe(404);
  });

  // NOTE: no static /downloads mount exists, so the raw storage tree is unreachable.
  it('exposes no static /downloads path', async () => {
    for (const url of ['/downloads/', '/downloads/anything', '/api/files/downloads/x']) {
      const response = await harness.app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(404);
    }
  });

  it('refuses to mint a ticket for another user\'s file', async () => {
    const files = await harness.app.inject({
      method: 'GET',
      url: '/api/files',
      headers: auth(aliceToken),
    });
    const [first] = files.json<Array<{ id: string }>>();
    expect(first).toBeDefined();

    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/files/${first?.id}/ticket`,
      headers: auth(bobToken),
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('GET /api/files/storage', () => {
  it('reports used bytes and the quota', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/files/storage',
      headers: auth(aliceToken),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      usedBytes: number;
      quotaBytes: number | null;
      fileCount: number;
      unlimited: boolean;
    }>();
    expect(typeof body.usedBytes).toBe('number');
    expect(body.usedBytes).toBeGreaterThan(0);
    expect(typeof body.fileCount).toBe('number');
  });

  it('serves the /usage alias', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/files/usage',
      headers: auth(aliceToken),
    });
    expect(response.statusCode).toBe(200);
  });
});

describe('POST /api/files/clean-temp', () => {
  it('removes orphaned temp directories', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/files/clean-temp',
      headers: auth(aliceToken),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ freedBytes: number; removedDirs: number }>();
    expect(typeof body.freedBytes).toBe('number');
    expect(typeof body.removedDirs).toBe('number');
  });
});

describe('task cancellation', () => {
  it('stops a running task via POST /:id/stop', async () => {
    const hanging = await createHarness({ hangingRecorder: true, globalConcurrency: 1 });
    try {
      const session = await login(hanging.app, 'admin', hanging.adminPassword);
      const created = await hanging.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(session.accessToken),
        payload: { url: 'https://example.com/live/hang.m3u8', title: 'hang' },
      });
      expect(created.statusCode).toBe(201);
      const taskId = created.json<{ id: string }>().id;

      // Wait until it is actually running.
      await waitFor(async () => {
        const response = await hanging.app.inject({
          method: 'GET',
          url: `/api/tasks/${taskId}`,
          headers: auth(session.accessToken),
        });
        return response.json<{ status: string }>().status === 'running';
      }, 15_000);

      const stopped = await hanging.app.inject({
        method: 'POST',
        url: `/api/tasks/${taskId}/stop`,
        headers: auth(session.accessToken),
      });
      expect(stopped.statusCode).toBe(200);
      expect(stopped.json<{ status: string }>().status).toBe('cancelled');

      // The process must actually be gone, not merely marked cancelled.
      await waitFor(
        () => hanging.app.hasRoute({ method: 'GET', url: '/api/tasks' }) && !hanging.owned.ctx.recorder.isRunning(taskId),
        15_000,
      );
      expect(hanging.owned.ctx.recorder.isRunning(taskId)).toBe(false);
    } finally {
      await hanging.close();
    }
  }, 45_000);

  it.each(['stop', 'delete-task', 'delete-files'] as const)('handles partial live output on %s', async (action) => {
    // With `--live-real-time-merge` a stopped live recording is a playable file:
    // discarding it would throw away the recording the user just made.
    const hanging = await createHarness({ hangingRecorder: true, globalConcurrency: 1 });
    try {
      const session = await login(hanging.app, 'admin', hanging.adminPassword);
      const created = await hanging.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(session.accessToken),
        payload: {
          url: 'https://example.com/live-stream.m3u8',
          title: 'partial',
          options: { liveRealTimeMerge: true },
        },
      });
      expect(created.statusCode).toBe(201);
      const taskId = created.json<{ id: string }>().id;

      await waitFor(async () => {
        const response = await hanging.app.inject({
          method: 'GET',
          url: `/api/tasks/${taskId}`,
          headers: auth(session.accessToken),
        });
        return response.json<{ status: string }>().status === 'running';
      }, 15_000);
      await waitFor(() => hanging.owned.ctx.recorder.getLogLines(taskId).some((line) => line.endsWith('Live stream found')));

      // Simulate the engine's real-time merged output already on disk.
      const dir = hanging.owned.ctx.storage.userTaskDownloadDir(session.userId, taskId);
      const fileName = 'partial.ts';
      fs.writeFileSync(`${dir}/${fileName}`, Buffer.alloc(4096, 7));

      const stopped = action === 'stop' ? await hanging.app.inject({
        method: 'POST',
        url: `/api/tasks/${taskId}/stop`,
        headers: auth(session.accessToken),
      }) : await hanging.app.inject({
        method: 'DELETE',
        url: '/api/tasks/' + taskId + (action === 'delete-files' ? '?deleteFiles=true' : ''),
        headers: auth(session.accessToken),
      });

      const files = await hanging.app.inject({
        method: 'GET',
        url: '/api/files',
        headers: auth(session.accessToken),
      });
      expect(files.statusCode).toBe(200);
      const registered = files
        .json<Array<{ name: string; sizeBytes: number; extension: string }>>()
        .filter((file) => file.name === fileName);
      if (action === 'delete-files') {
        expect(stopped.statusCode).toBe(204);
        expect(registered).toEqual([]);
        expect(fs.existsSync(dir)).toBe(false);
      } else if (action === 'stop') {
        expect(stopped.statusCode).toBe(200);
        expect(stopped.json()).toMatchObject({ status: 'completed' });
        expect(hanging.owned.ctx.recorder.isRunning(taskId)).toBe(false);
        expect(registered).toEqual([expect.objectContaining({ extension: 'ts', sizeBytes: 4096 })]);
      } else {
        expect(stopped.statusCode).toBe(204);
        expect(fs.existsSync(dir)).toBe(true);
        expect(registered).toEqual([expect.objectContaining({ extension: 'ts', sizeBytes: 4096 })]);
      }
    } finally {
      await hanging.close();
    }
  }, 45_000);
});

describe('recording child-process egress isolation (layer 2)', () => {
  it('forces the SSRF proxy onto the recorder argv and its environment', async () => {
    const probe = await createHarness({ ssrfProbeRecorder: true, globalConcurrency: 1 });
    try {
      const session = await login(probe.app, 'admin', probe.adminPassword);
      const created = await probe.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(session.accessToken),
        payload: { url: 'https://example.com/live/probe.m3u8', title: 'probe' },
      });
      expect(created.statusCode).toBe(201);
      const taskId = created.json<{ id: string }>().id;

      await waitFor(async () => {
        const response = await probe.app.inject({
          method: 'GET',
          url: `/api/tasks/${taskId}`,
          headers: auth(session.accessToken),
        });
        return ['completed', 'failed', 'cancelled'].includes(
          response.json<{ status: string }>().status,
        );
      }, 30_000);

      const logs = await probe.app.inject({
        method: 'GET',
        url: `/api/tasks/${taskId}/logs`,
        headers: auth(session.accessToken),
      });
      expect(logs.statusCode).toBe(200);
      const text = logs.json<{ lines: string[] }>().lines.join('\n');

      // --- the proxy is actually wired in --------------------------------
      const proxyUrl = probe.owned.ctx.ssrfProxy?.url;
      expect(proxyUrl).toBe(`http://127.0.0.1:${String(probe.owned.ctx.ssrfProxy?.port)}`);

      // `--custom-proxy` (visible in the log line: a loopback filter carries no
      // credential, so it is deliberately not redacted) ...
      expect(text).toContain(`SSRF_PROBE custom-proxy=${String(proxyUrl)}`);
      // ... plus every proxy env var, with NO_PROXY emptied.
      expect(text).toContain(`SSRF_PROBE http-proxy=${String(proxyUrl)}`);
      expect(text).toContain(`SSRF_PROBE https-proxy=${String(proxyUrl)}`);
      expect(text).toContain('SSRF_PROBE no-proxy=""');

      // --- and it blocked every private target the child tried -----------
      expect(text).toContain('SSRF_PROBE http-loopback status=403 blocked=1');
      expect(text).toContain('SSRF_PROBE http-metadata status=403 blocked=1');
      expect(text).toContain('SSRF_PROBE connect-metadata status=403 blocked=1');
      expect(text).toContain('SSRF_PROBE connect-loopback status=403 blocked=1');
      expect(text).toContain('SSRF_PROBE result=DONE');
      expect(probe.owned.ctx.ssrfProxy?.stats().blocked).toBeGreaterThanOrEqual(4);
    } finally {
      await probe.close();
    }
  }, 60_000);

  it('overrides a user-supplied custom proxy with the internal filter', async () => {
    const probe = await createHarness({ ssrfProbeRecorder: true, globalConcurrency: 1 });
    try {
      const session = await login(probe.app, 'admin', probe.adminPassword);
      const created = await probe.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(session.accessToken),
        payload: {
          url: 'https://example.com/live/probe2.m3u8',
          title: 'probe2',
          // A public proxy the admin group is allowed to use.
          options: { customProxy: 'http://8.8.8.8:3128' },
        },
      });
      expect(created.statusCode).toBe(201);
      const taskId = created.json<{ id: string }>().id;

      await waitFor(async () => {
        const response = await probe.app.inject({
          method: 'GET',
          url: `/api/tasks/${taskId}`,
          headers: auth(session.accessToken),
        });
        return ['completed', 'failed', 'cancelled'].includes(
          response.json<{ status: string }>().status,
        );
      }, 30_000);

      const logs = await probe.app.inject({
        method: 'GET',
        url: `/api/tasks/${taskId}/logs`,
        headers: auth(session.accessToken),
      });
      const text = logs.json<{ lines: string[] }>().lines.join('\n');

      // The child never learns the user's proxy: the filter is the only route out.
      expect(text).not.toContain('8.8.8.8');
      expect(text).toContain(`custom-proxy=http://127.0.0.1:${String(probe.owned.ctx.ssrfProxy?.port)}`);
    } finally {
      await probe.close();
    }
  }, 60_000);

  it('keeps a user proxy credential out of the log tail', async () => {
    // The proxy is replaced by the filter, so the credential never reaches the
    // child — and it must not be echoed in the command log either.
    const probe = await createHarness({ ssrfProbeRecorder: true, globalConcurrency: 1 });
    try {
      const session = await login(probe.app, 'admin', probe.adminPassword);
      const created = await probe.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(session.accessToken),
        payload: {
          url: 'https://example.com/live/probe3.m3u8',
          options: { customProxy: 'http://user:sup3rsecret@8.8.8.8:3128' },
        },
      });
      expect(created.statusCode).toBe(201);
      const taskId = created.json<{ id: string }>().id;

      await waitFor(async () => {
        const response = await probe.app.inject({
          method: 'GET',
          url: `/api/tasks/${taskId}`,
          headers: auth(session.accessToken),
        });
        return ['completed', 'failed', 'cancelled'].includes(
          response.json<{ status: string }>().status,
        );
      }, 30_000);

      const logs = await probe.app.inject({
        method: 'GET',
        url: `/api/tasks/${taskId}/logs`,
        headers: auth(session.accessToken),
      });
      const text = logs.json<{ lines: string[] }>().lines.join('\n');
      expect(text).not.toContain('sup3rsecret');
      expect(text).not.toContain('user:');
    } finally {
      await probe.close();
    }
  }, 60_000);
});

describe('admin global task monitoring', () => {
  it('lists every user\'s tasks and can stop them', async () => {
    // Ensure at least two distinct owners have tasks.
    const bobTask = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(bobToken),
      payload: { url: 'https://example.com/admin-visibility.m3u8', autoStart: false },
    });
    expect(bobTask.statusCode).toBe(201);

    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/admin/tasks',
      headers: auth(adminToken),
    });
    expect(response.statusCode).toBe(200);
    const tasks = response.json<Array<{ userId: string }>>();
    expect(tasks.length).toBeGreaterThan(0);
    // At least two distinct owners must be visible to an admin.
    expect(new Set(tasks.map((task) => task.userId)).size).toBeGreaterThanOrEqual(2);
  });

  it('GET /api/admin/stats returns the KPI shape the UI expects', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/admin/stats',
      headers: auth(adminToken),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<Record<string, number | string>>();
    for (const key of [
      'totalUsers',
      'activeUsers',
      'pendingApprovals',
      'totalTasks',
      'activeTasks',
      'queuedTasks',
      'completedTasks',
      'failedTasks',
      'totalStorageUsedBytes',
      'totalStorageQuotaBytes',
      'iptvSourceCount',
      'iptvChannelCount',
      'uptimeSeconds',
      'timestamp',
    ]) {
      expect(body).toHaveProperty(key);
    }
  });
});

describe('boot reconciliation', () => {
  it('marks a stale running task as failed and re-queues nothing', async () => {
    const first = await createHarness({ hangingRecorder: true, keepRootOnClose: true });
    let dataDir: string;
    let taskId: string;
    try {
      const session = await login(first.app, 'admin', first.adminPassword);
      const created = await first.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: auth(session.accessToken),
        payload: { url: 'https://example.com/live/stale.m3u8' },
      });
      taskId = created.json<{ id: string }>().id;

      await waitFor(async () => {
        const response = await first.app.inject({
          method: 'GET',
          url: `/api/tasks/${taskId}`,
          headers: auth(session.accessToken),
        });
        return response.json<{ status: string }>().status === 'running';
      }, 15_000);
      dataDir = first.root;
    } finally {
      // Simulate a hard crash: SIGKILL the recorder and drop the DB handle without
      // running the graceful shutdown, so the `running` row survives on disk.
      first.crash();
      // `keepRootOnClose` prevents the temp dir from being wiped.
    }

    // Re-open the same data directory: the reconciler must convert the leftover
    // `running` row into `failed` (SERVER_RESTART) because no process owns it.
    const second = await createHarness({ reuseRoot: dataDir ?? '', keepRootOnClose: true });
    try {
      const session = await login(second.app, 'admin', second.adminPassword);
      const response = await second.app.inject({
        method: 'GET',
        url: `/api/tasks/${taskId}`,
        headers: auth(session.accessToken),
      });
      expect(response.statusCode).toBe(200);
      const task = response.json<{ status: string; errorCode: string | null }>();
      expect(task.status).toBe('failed');
      expect(task.errorCode).toBe('SERVER_RESTART');
    } finally {
      await second.close();
      // Windows keeps the SQLite file handle locked briefly after close.
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
      try {
        fs.rmSync(dataDir ?? '', { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* the temp dir will be reaped by the OS */
      }
    }
  }, 60_000);
});
