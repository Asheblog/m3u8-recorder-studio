import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  auth,
  createHarness,
  createUserAndLogin,
  login,
  waitFor,
  type TestHarness,
} from './helpers/harness.js';

/**
 * Regressions for the two file-lifecycle bugs users reported:
 *
 * 1. Downloading a recording whose name contains spaces, parentheses or CJK used
 *    to fail with `File is no longer on disk`, because the stored path was written
 *    through the id-oriented sanitiser (`ABN China (720p).ts` ->
 *    `ABN_China__720p_.ts`) while the recorder wrote the original name.
 * 2. Deleting a task never removed the produced file, so the media library grew
 *    without bound and the quota never came back.
 */

let harness: TestHarness;
let adminToken: string;

interface TaskBody {
  id: string;
  status: string;
  fileName: string | null;
  downloadedBytes: number;
}

interface FileBody {
  id: string;
  name: string;
  relativePath: string;
  sizeBytes: number;
  taskId: string | null;
}

async function runTaskToCompletion(
  token: string,
  saveName: string,
): Promise<{ taskId: string; produced: FileBody }> {
  const created = await harness.app.inject({
    method: 'POST',
    url: '/api/tasks',
    headers: auth(token),
    payload: {
      url: 'https://example.com/movie/index.m3u8',
      title: saveName,
      options: { saveName, muxFormat: 'mp4' },
    },
  });
  expect(created.statusCode).toBe(201);
  const taskId = created.json<{ id: string }>().id;

  await waitFor(async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: auth(token),
    });
    const task = response.json<TaskBody>();
    return task.status === 'completed' || task.status === 'failed';
  }, 20_000);

  const task = await harness.app.inject({
    method: 'GET',
    url: `/api/tasks/${taskId}`,
    headers: auth(token),
  });
  expect(task.json<TaskBody>().status).toBe('completed');

  const files = await harness.app.inject({
    method: 'GET',
    url: '/api/files',
    headers: auth(token),
  });
  const produced = files
    .json<FileBody[]>()
    .find((file) => file.taskId === taskId);
  expect(produced).toBeDefined();
  return { taskId, produced: produced as FileBody };
}

/** Absolute path of a produced file, resolved the way the download route does. */
function absolutePathOf(file: FileBody): string {
  return path.join(
    harness.root,
    'downloads',
    ...file.relativePath.split('/'),
  );
}

beforeAll(async () => {
  harness = await createHarness();
  const admin = await login(harness.app, 'admin', harness.adminPassword);
  adminToken = admin.accessToken;
});

afterAll(async () => {
  await harness.close();
});

describe('download of unusual file names', () => {
  it('serves a recording whose name has spaces and parentheses', async () => {
    const { produced } = await runTaskToCompletion(adminToken, 'ABN China (720p)');

    expect(produced.name).toBe('ABN China (720p).mp4');
    // The stored relative path must keep the real characters, not `_` substitutions.
    expect(produced.relativePath).toContain('ABN China (720p).mp4');
    expect(fs.existsSync(absolutePathOf(produced))).toBe(true);

    const ticketResponse = await harness.app.inject({
      method: 'POST',
      url: `/api/files/${produced.id}/ticket`,
      headers: auth(adminToken),
    });
    expect(ticketResponse.statusCode).toBe(200);
    const ticket = ticketResponse.json<{ ticket: string }>();

    const download = await harness.app.inject({
      method: 'GET',
      url: `/api/files/download/${encodeURIComponent(ticket.ticket)}`,
    });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.byteLength).toBe(2048);
  }, 40_000);

  it('serves a recording whose name is pure CJK', async () => {
    const { produced } = await runTaskToCompletion(adminToken, '央视一套');

    expect(produced.name).toBe('央视一套.mp4');
    expect(produced.relativePath).toContain('央视一套.mp4');

    const ticketResponse = await harness.app.inject({
      method: 'POST',
      url: `/api/files/${produced.id}/ticket`,
      headers: auth(adminToken),
    });
    const ticket = ticketResponse.json<{ ticket: string }>();

    const download = await harness.app.inject({
      method: 'GET',
      url: `/api/files/download/${encodeURIComponent(ticket.ticket)}`,
    });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.byteLength).toBe(2048);
    // RFC 5987 keeps the Chinese name in the disposition header.
    expect(download.headers['content-disposition']).toContain(encodeURIComponent('央视一套.mp4'));
  }, 40_000);

  it('still serves a legacy row whose stored path was over-sanitised', async () => {
    const { taskId, produced } = await runTaskToCompletion(adminToken, 'Legacy Name (1)');
    const absolute = absolutePathOf(produced);
    expect(fs.existsSync(absolute)).toBe(true);

    // Simulate a row written by the old code: the DB path points at the
    // underscored name while the disk keeps the real one.
    const legacyPath = produced.relativePath.replace('Legacy Name (1).mp4', 'Legacy_Name__1_.mp4');
    harness.owned.ctx.dbh.sqlite
      .prepare('UPDATE media_files SET relative_path = ? WHERE id = ?')
      .run(legacyPath, produced.id);

    await harness.owned.ctx.recorder.reconcileOnBoot();
    const taskRemoval = await harness.app.inject({
      method: 'DELETE', url: `/api/tasks/${taskId}`, headers: auth(adminToken),
    });
    expect(taskRemoval.statusCode).toBe(204);

    const ticketResponse = await harness.app.inject({
      method: 'POST',
      url: `/api/files/${produced.id}/ticket`,
      headers: auth(adminToken),
    });
    const ticket = ticketResponse.json<{ ticket: string }>();

    const download = await harness.app.inject({
      method: 'GET',
      url: `/api/files/download/${encodeURIComponent(ticket.ticket)}`,
    });
    // The fallback to `<downloads>/<userId>/<taskId>/<name>` is what rescues it.
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.byteLength).toBe(2048);

    const fileRemoval = await harness.app.inject({
      method: 'DELETE', url: `/api/files/${produced.id}`, headers: auth(adminToken),
    });
    expect(fileRemoval.statusCode).toBe(204);
    expect(fs.existsSync(absolute)).toBe(false);
  }, 40_000);
});

describe('DELETE /api/tasks/:id — file handling', () => {
  it('keeps the task and media record when the output directory cannot be removed', async () => {
    const { taskId, produced } = await runTaskToCompletion(adminToken, 'Locked File');
    const absolute = absolutePathOf(produced);
    const storage = harness.owned.ctx.storage;
    const original = storage.removeDirectory.bind(storage);
    const remove = vi.spyOn(storage, 'removeDirectory').mockImplementation(async (dir) =>
      dir === path.dirname(absolute) ? { freedBytes: 0, removed: false } : original(dir),
    );
    try {
      const response = await harness.app.inject({
        method: 'DELETE', url: `/api/tasks/${taskId}?deleteFiles=true`, headers: auth(adminToken),
      });
      expect(response.statusCode).toBe(500);
      expect(fs.existsSync(absolute)).toBe(true);
      expect(harness.owned.ctx.dbh.sqlite.prepare('SELECT is_deleted FROM media_files WHERE id = ?')
        .get(produced.id)).toEqual({ is_deleted: 0 });
      expect(harness.owned.ctx.dbh.sqlite.prepare('SELECT id FROM tasks WHERE id = ?')
        .get(taskId)).toEqual({ id: taskId });
    } finally {
      remove.mockRestore();
    }
  }, 40_000);
  it('removes the task only, keeping the produced file and its library row', async () => {
    const { taskId, produced } = await runTaskToCompletion(adminToken, 'Keep This File');

    const response = await harness.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${taskId}`,
      headers: auth(adminToken),
    });
    expect(response.statusCode).toBe(204);

    expect(fs.existsSync(absolutePathOf(produced))).toBe(true);
    const files = await harness.app.inject({
      method: 'GET',
      url: '/api/files',
      headers: auth(adminToken),
    });
    const stillListed = files.json<FileBody[]>().find((file) => file.id === produced.id);
    expect(stillListed).toBeDefined();
  }, 40_000);

  it('physically deletes the produced file and hides its library row', async () => {
    const { taskId, produced } = await runTaskToCompletion(adminToken, 'Delete This File');
    const absolute = absolutePathOf(produced);
    expect(fs.existsSync(absolute)).toBe(true);

    const before = await harness.app.inject({
      method: 'GET',
      url: '/api/files',
      headers: auth(adminToken),
    });
    const beforeCount = before.json<FileBody[]>().length;

    const response = await harness.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${taskId}?deleteFiles=true`,
      headers: auth(adminToken),
    });
    expect(response.statusCode).toBe(204);

    expect(fs.existsSync(absolute)).toBe(false);

    const after = await harness.app.inject({
      method: 'GET',
      url: '/api/files',
      headers: auth(adminToken),
    });
    expect(after.json<FileBody[]>().length).toBe(beforeCount - 1);
    expect(after.json<FileBody[]>().some((file) => file.id === produced.id)).toBe(false);

    // The row is soft-deleted, matching `DELETE /api/files/:id`.
    const row = harness.owned.ctx.dbh.sqlite
      .prepare('SELECT is_deleted FROM media_files WHERE id = ?')
      .get(produced.id) as { is_deleted: number } | undefined;
    expect(row?.is_deleted).toBe(1);
  }, 40_000);
});

describe('POST /api/admin/iptv-sources/seed-defaults', () => {
  it('imports the built-in sources once and is idempotent afterwards', async () => {
    const first = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources/seed-defaults',
      headers: auth(adminToken),
      payload: {},
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<{ added: number; sources: Array<{ url: string }> }>();
    expect(firstBody.added).toBe(5);

    const second = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources/seed-defaults',
      headers: auth(adminToken),
      payload: {},
    });
    expect(second.statusCode).toBe(200);
    expect(second.json<{ added: number }>().added).toBe(0);

    // Every built-in URL is present exactly once.
    const urls = second.json<{ sources: Array<{ url: string }> }>().sources.map((row) => row.url);
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls).toContain('https://iptv-org.github.io/iptv/countries/cn.m3u');
    expect(urls).toContain('https://iptv-org.github.io/iptv/languages/zho.m3u');
  });

  it('is refused for a non-admin', async () => {
    const userToken = (await createUserAndLogin(harness.app, adminToken, 'seedviewer')).accessToken;
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources/seed-defaults',
      headers: auth(userToken),
      payload: {},
    });
    expect(response.statusCode).toBe(403);
  });
});
