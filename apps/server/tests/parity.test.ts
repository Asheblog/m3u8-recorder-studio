import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as ssrf from '../src/security/ssrf.js';

import { auth, createHarness, createUserAndLogin, login, type TestHarness } from './helpers/harness.js';

/**
 * Parity / regression coverage for the "方案 1" work:
 *  - `GET /api/files` accepts both the canonical sort enum and the UI's
 *    `{sort, order}` pair (this was a hard 400 before).
 *  - `GET /api/tasks?q=` searches title OR url.
 *  - `GET /api/iptv/channels/groups` aggregates every page, and `?q=` also
 *    matches `groupTitle`.
 *  - self-service `POST /api/auth/change-password`.
 *  - admin global files + temp dirs, and `PATCH` on IPTV sources.
 */

describe('parity fixes', () => {
  let harness: TestHarness;
  let adminToken: string;
  let userToken: string;
  let userRefreshToken: string;
  let userId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const admin = await login(harness.app, harness.adminUsername, harness.adminPassword);
    adminToken = admin.accessToken;
    const enabled = await harness.app.inject({
      method: 'PATCH', url: '/api/admin/settings', headers: auth(adminToken), payload: { iptvEnabled: true },
    });
    expect(enabled.statusCode).toBe(200);
    const user = await createUserAndLogin(harness.app, adminToken, 'parityuser');
    userToken = user.accessToken;
    userRefreshToken = user.refreshToken;
    userId = user.userId;
  });

  afterAll(async () => {
    await harness.close();
  });

  /* ------------------------------------------------------------------ */
  /* /api/files sorting                                                 */
  /* ------------------------------------------------------------------ */

  it('applies both canonical and legacy sort orders on GET /api/files', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(userToken),
      payload: { url: 'https://example.com/sort.m3u8', autoStart: false },
    });
    expect(created.statusCode).toBe(201);
    const taskId = created.json<{ id: string }>().id;
    const insert = harness.owned.ctx.dbh.sqlite.prepare(
      `INSERT INTO media_files
        (id, user_id, task_id, name, relative_path, extension, mime_type, size_bytes, is_deleted, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'mp4', 'video/mp4', ?, 0, ?, ?)`,
    );
    const files = [
      ['sort-c', 20, '2026-01-01T00:00:00.000Z'],
      ['sort-a', 30, '2026-01-02T00:00:00.000Z'],
      ['sort-b', 10, '2026-01-03T00:00:00.000Z'],
    ] as const;
    for (const [id, size, date] of files) {
      insert.run(id, userId, taskId, id + '.mp4', userId + '/' + id + '.mp4', size, date, date);
    }

    const cases = [
      ['newest', ['sort-b', 'sort-a', 'sort-c']],
      ['oldest', ['sort-c', 'sort-a', 'sort-b']],
      ['largest', ['sort-a', 'sort-c', 'sort-b']],
      ['smallest', ['sort-b', 'sort-c', 'sort-a']],
      ['name', ['sort-a', 'sort-b', 'sort-c']],
      ['createdAt&order=desc', ['sort-b', 'sort-a', 'sort-c']],
      ['createdAt&order=asc', ['sort-c', 'sort-a', 'sort-b']],
      ['size&order=desc', ['sort-a', 'sort-c', 'sort-b']],
      ['size&order=asc', ['sort-b', 'sort-c', 'sort-a']],
      ['name&order=asc', ['sort-a', 'sort-b', 'sort-c']],
      ['name&order=desc', ['sort-c', 'sort-b', 'sort-a']],
    ] as const;
    for (const [sort, expected] of cases) {
      const url = '/api/files?q=sort-&sort=' + sort;
      const res = await harness.app.inject({ method: 'GET', url, headers: auth(userToken) });
      expect(res.statusCode, url).toBe(200);
      expect(res.json<{ id: string }[]>().map(({ id }) => id), url).toEqual(expected);
    }
  });

  it('rejects an unsupported sort value', async () => {
    const res = await harness.app.inject({
      method: 'GET',
      url: '/api/files?sort=bogus',
      headers: auth(userToken),
    });
    expect(res.statusCode).toBe(400);
  });

  /* ------------------------------------------------------------------ */
  /* /api/tasks search                                                  */
  /* ------------------------------------------------------------------ */

  it('filters GET /api/tasks by title and url via q', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(userToken),
      payload: { url: 'https://example.com/alpha-stream.m3u8', title: '阿尔法频道', autoStart: false },
    });
    expect(created.statusCode).toBe(201);

    const byTitle = await harness.app.inject({
      method: 'GET',
      url: `/api/tasks?q=${encodeURIComponent('阿尔法')}`,
      headers: auth(userToken),
    });
    expect(byTitle.statusCode).toBe(200);
    expect(byTitle.json<{ id: string }[]>().length).toBeGreaterThan(0);

    const byUrl = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks?q=alpha-stream',
      headers: auth(userToken),
    });
    expect(byUrl.statusCode).toBe(200);
    expect(byUrl.json<{ id: string }[]>().length).toBeGreaterThan(0);

    const noMatch = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks?q=zzz-does-not-exist',
      headers: auth(userToken),
    });
    expect(noMatch.statusCode).toBe(200);
    expect(noMatch.json<unknown[]>().length).toBe(0);
  });

  it('treats punctuation in a task search as literal text', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(userToken),
      payload: { url: 'https://example.com/live.m3u8', title: 'Live 100% feed', autoStart: false },
    });
    expect(created.statusCode).toBe(201);

    const result = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks?q=100%25',
      headers: auth(userToken),
    });
    expect(result.statusCode).toBe(200);
    expect(result.json<{ id: string }[]>().map(({ id }) => id)).toEqual([created.json().id]);

    const noLiteralMatch = await harness.app.inject({
      method: 'GET',
      url: '/api/tasks?q=Live_100',
      headers: auth(userToken),
    });
    expect(noLiteralMatch.statusCode).toBe(200);
    expect(noLiteralMatch.json()).toEqual([]);
  });

  /* ------------------------------------------------------------------ */
  /* /api/iptv/channels/groups                                          */
  /* ------------------------------------------------------------------ */

  it('aggregates distinct channel groups and total across all pages', async () => {
    const source = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources',
      headers: auth(adminToken),
      payload: { name: 'parity-src', type: 'm3u', url: 'https://example.com/list.m3u' },
    });
    expect(source.statusCode).toBe(201);
    const sourceId = source.json<{ id: string }>().id;

    // Seed channels directly so the test does not depend on network access.
    const sqlite = harness.owned.ctx.dbh.sqlite;
    const now = new Date().toISOString();
    const insert = sqlite.prepare(
      `INSERT INTO iptv_channels
         (id, source_id, external_id, name, url, logo_url, group_title, tvg_id, category, is_enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, 1, ?, ?, ?)`,
    );
    const rows: Array<[string, string]> = [
      ['ch-1', '体育'],
      ['ch-2', '体育'],
      ['ch-3', '新闻'],
      ['ch-4', '影视'],
    ];
    rows.forEach(([id, group], index) => {
      insert.run(id, sourceId, id, `频道${index + 1}`, 'https://example.com/stream.m3u8', group, index, now, now);
    });

    const groups = await harness.app.inject({
      method: 'GET',
      url: `/api/iptv/channels/groups?sourceId=${sourceId}`,
      headers: auth(adminToken),
    });
    expect(groups.statusCode).toBe(200);
    const body = groups.json<{ groups: string[]; total: number }>();
    expect(body.total).toBe(4);
    expect(body.groups).toEqual(['影视', '新闻', '体育'].sort((a, b) => a.localeCompare(b, 'zh-CN')));

    const filter = await harness.app.inject({
      method: 'GET',
      url: '/api/iptv/channels/groups?' + new URLSearchParams({ sourceId, groupTitle: '体育' }),
      headers: auth(adminToken),
    });
    expect(filter.json()).toEqual({ groups: body.groups, total: 2 });

    const literal = await harness.app.inject({
      method: 'GET',
      url: '/api/iptv/channels/groups?' + new URLSearchParams({ sourceId, q: '%' }),
      headers: auth(adminToken),
    });
    expect(literal.json()).toEqual({ groups: [], total: 0 });

    // `q` must match the group title, not only the channel name.
    const byGroup = await harness.app.inject({
      method: 'GET',
      url: `/api/iptv/channels?sourceId=${sourceId}&q=${encodeURIComponent('体育')}`,
      headers: auth(adminToken),
    });
    expect(byGroup.statusCode).toBe(200);
    expect(byGroup.json<unknown[]>().length).toBe(2);
  });

  it('uses Xtream credentials to fetch a playlist through the guarded transport', async () => {
    const source = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources',
      headers: auth(adminToken),
      payload: { name: 'Xtream fixture', type: 'xtream', url: 'https://example.com/panel', username: 'test+user', password: 'test&pass', customProxy: 'http://fixture:pass@example.com:8080' },
    });
    expect(source.statusCode).toBe(201);
    const { id } = source.json<{ id: string }>();
    const fetch = vi.spyOn(ssrf, 'safeFetch').mockResolvedValue({
      status: 200,
      finalUrl: 'https://example.com/panel/get.php',
      headers: {},
      body: Buffer.from(['#EXTM3U', '#EXTINF:-1,测试频道', 'https://example.com/live.m3u8'].join(String.fromCharCode(10))),
      truncated: false,
    });
    try {
      const refreshed = await harness.app.inject({
        method: 'POST', url: '/api/iptv/sources/' + id + '/refresh', headers: auth(adminToken),
      });
      expect(refreshed.statusCode).toBe(200);
      expect(refreshed.json()).toMatchObject({ channelCount: 1, syncStatus: 'success' });
      const url = new URL(fetch.mock.calls[0]![0]);
      expect(url.pathname).toBe('/panel/get.php');
      expect(url.searchParams.get('username')).toBe('test+user');
      expect(url.searchParams.get('password')).toBe('test&pass');
      expect(fetch.mock.calls[0]![1]).toMatchObject({ proxyUrl: 'http://fixture:pass@example.com:8080' });
    } finally {
      fetch.mockRestore();
    }
  });

  it('limits a group with all-source access to global sources and its own sources', async () => {
    const app = harness.app;
    const group = await app.inject({ method: 'POST', url: '/api/admin/groups', headers: auth(adminToken), payload: { name: 'IPTV audience' } });
    expect(group.statusCode).toBe(201);
    const groupId = group.json<{ id: string }>().id;
    const createdUser = await app.inject({ method: 'POST', url: '/api/admin/users', headers: auth(adminToken),
      payload: { username: 'iptv-audience', password: 'UserPassword123!', role: 'user', status: 'approved', groupId } });
    expect(createdUser.statusCode).toBe(201);
    const audience = await login(app, 'iptv-audience', 'UserPassword123!');
    const grant = await app.inject({ method: 'PUT', url: '/api/admin/groups/' + groupId + '/iptv-access', headers: auth(adminToken),
      payload: { allowAllSources: true, sourceIds: [] } });
    expect(grant.statusCode).toBe(200);

    const createSource = async (name: string) => {
      const result = await app.inject({ method: 'POST', url: '/api/admin/iptv-sources', headers: auth(adminToken),
        payload: { name, type: 'm3u', url: 'https://example.com/list.m3u', customProxy: 'http://fixture:pass@example.com:8080' } });
      expect(result.statusCode).toBe(201);
      return result.json<{ id: string }>().id;
    };
    const globalId = await createSource('ACL visible fixture');
    const privateId = await createSource('ACL private fixture');
    const sqlite = harness.owned.ctx.dbh.sqlite;
    sqlite.prepare('UPDATE iptv_sources SET user_id = ? WHERE id = ?').run(userId, privateId);
    const insert = sqlite.prepare(
      'INSERT INTO iptv_channels (id, source_id, external_id, name, url, group_title, is_enabled, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)'
    );
    const date = new Date().toISOString();
    for (const [sourceId, groupTitle] of [[globalId, 'ACL visible'], [privateId, 'ACL private']] as const) {
      insert.run(sourceId, sourceId, sourceId, 'ACL channel', 'https://example.com/live.m3u8', groupTitle, date, date);
    }
    const headers = auth(audience.accessToken);
    const aggregate = await app.inject({ url: '/api/iptv/channels/groups?q=ACL', headers });
    expect(aggregate.json()).toEqual({ groups: ['ACL visible'], total: 1 });
    const denied = await app.inject({ url: '/api/iptv/channels/groups?sourceId=' + privateId, headers });
    expect(denied.statusCode).toBe(404);
    const sources = await app.inject({ url: '/api/iptv/sources', headers });
    const visible = sources.json<{ id: string }[]>().find((source) => source.id === globalId);
    expect(visible).toBeDefined();
    expect(visible).not.toHaveProperty('customProxy');
    expect(sources.json<{ id: string }[]>().some((source) => source.id === privateId)).toBe(false);
  });

  /* ------------------------------------------------------------------ */
  /* change password                                                    */
  /* ------------------------------------------------------------------ */

  it('rejects a wrong current password without treating the session as expired', async () => {
    const wrong = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: auth(userToken),
      payload: { currentPassword: 'definitely-not-it', newPassword: 'BrandNewPass123!' },
    });
    expect(wrong.statusCode).toBe(403);
  });

  it.each([['short', 'short'], ['long', '密'.repeat(25)]])('rejects a %s new password', async (length, newPassword) => {
    const user = await createUserAndLogin(harness.app, adminToken, 'parity-' + length);
    const result = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: auth(user.accessToken),
      payload: { currentPassword: 'UserPassword123!', newPassword },
    });
    expect(result.statusCode).toBe(400);
  });

  it('changes the password, revokes the previous refresh token, and logs in with the new one', async () => {
    const ok = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: auth(userToken),
      payload: { currentPassword: 'UserPassword123!', newPassword: 'BrandNewPass123!' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true });

    const oldSession = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: userRefreshToken },
    });
    expect(oldSession.statusCode).toBe(401);

    const relogin = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'parityuser', password: 'BrandNewPass123!' },
    });
    expect(relogin.statusCode).toBe(200);

    const oldPassword = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'parityuser', password: 'UserPassword123!' },
    });
    expect(oldPassword.statusCode).toBe(401);
  });

  it('only accepts one of two concurrent changes with the same current password', async () => {
    const user = await createUserAndLogin(harness.app, adminToken, 'parity-race');
    const changes = await Promise.all(['FirstNewPass123!', 'SecondNewPass123!'].map((newPassword) =>
      harness.app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: auth(user.accessToken),
        payload: { currentPassword: 'UserPassword123!', newPassword },
      }),
    ));
    expect(changes.filter(({ statusCode }) => statusCode === 200)).toHaveLength(1);
    expect(changes.filter(({ statusCode }) => statusCode === 403 || statusCode === 409)).toHaveLength(1);
  });

  /* ------------------------------------------------------------------ */
  /* admin PATCH iptv source                                            */
  /* ------------------------------------------------------------------ */

  it('supports PATCH on an IPTV source', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/admin/iptv-sources',
      headers: auth(adminToken),
      payload: { name: 'patch-src', type: 'm3u', url: 'https://example.com/a.m3u' },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ id: string }>().id;

    const patched = await harness.app.inject({
      method: 'PATCH',
      url: `/api/admin/iptv-sources/${id}`,
      headers: auth(adminToken),
      payload: { name: 'patched-src', isEnabled: false },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json<{ name: string; isEnabled: boolean }>()).toMatchObject({
      name: 'patched-src',
      isEnabled: false,
    });
  });

  /* ------------------------------------------------------------------ */
  /* admin global files + temp dirs                                     */
  /* ------------------------------------------------------------------ */

  it('lists and deletes global media files as an admin', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: auth(userToken),
      payload: { url: 'https://example.com/movie.m3u8', autoStart: false },
    });
    expect(created.statusCode).toBe(201);
    const taskId = created.json<{ id: string }>().id;
    const downloadRoot = harness.owned.ctx.storage.userDownloadRoot(userId);
    fs.mkdirSync(downloadRoot, { recursive: true });
    const rel = harness.owned.ctx.storage.relativePathFor(userId, taskId, 'movie.mp4');
    const absolute = harness.owned.ctx.storage.resolveStoredFile(rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, Buffer.alloc(1024, 1));

    const sqlite = harness.owned.ctx.dbh.sqlite;
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO media_files
           (id, user_id, task_id, name, relative_path, extension, mime_type, size_bytes, is_deleted, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run('f-parity', userId, taskId, 'movie.mp4', rel, 'mp4', 'video/mp4', 1024, now, now);

    const listed = await harness.app.inject({
      method: 'GET',
      url: '/api/admin/files?q=movie',
      headers: auth(adminToken),
    });
    expect(listed.statusCode).toBe(200);
    const files = listed.json<Array<{ id: string; relativePath: string }>>();
    expect(files.some((f) => f.id === 'f-parity')).toBe(true);

    const removed = await harness.app.inject({
      method: 'DELETE',
      url: '/api/admin/files/f-parity',
      headers: auth(adminToken),
    });
    expect(removed.statusCode).toBe(204);
    expect(fs.existsSync(absolute)).toBe(false);
  });

  it('lists and deletes an orphaned temp dir', async () => {
    const root = harness.owned.ctx.storage.userTaskTempDir(userId, 't-orphan');
    fs.writeFileSync(path.join(root, 'seg-1.ts'), Buffer.alloc(2048, 2));

    const listed = await harness.app.inject({
      method: 'GET',
      url: '/api/admin/temp-dirs',
      headers: auth(adminToken),
    });
    expect(listed.statusCode).toBe(200);
    const dirs = listed.json<Array<{ userId: string; taskId: string; sizeBytes: number }>>();
    expect(dirs.some((d) => d.userId === userId && d.taskId === 't-orphan')).toBe(true);

    const deleted = await harness.app.inject({
      method: 'DELETE',
      url: `/api/admin/temp-dirs/${encodeURIComponent(userId)}/t-orphan`,
      headers: auth(adminToken),
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ removed: true, freedBytes: 2048 });
    expect(fs.existsSync(root)).toBe(false);
    const missing = await harness.app.inject({
      method: 'DELETE',
      url: '/api/admin/temp-dirs/' + userId + '/t-orphan',
      headers: auth(adminToken),
    });
    expect(missing.json()).toEqual({ removed: false, freedBytes: 0 });
  });

  it('checks live task state when deleting and reports reclaimed bytes', async () => {
    const activeDir = harness.owned.ctx.storage.userTaskTempDir(userId, 't-active');
    const staleDir = harness.owned.ctx.storage.userTaskTempDir(userId, 't-stale');
    fs.writeFileSync(path.join(activeDir, 'seg.ts'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(staleDir, 'seg.ts'), Buffer.alloc(2048));
    const running = vi.spyOn(harness.owned.ctx.recorder, 'isRunning').mockImplementation((id) => id === 't-active');
    try {
      const headers = auth(adminToken);
      const deletion = await harness.app.inject({
        method: 'DELETE', url: '/api/admin/temp-dirs/' + userId + '/t-active', headers,
      });
      expect(deletion.statusCode).toBe(409);
      const cleanup = await harness.app.inject({ method: 'POST', url: '/api/admin/maintenance/cleanup', headers });
      expect(cleanup.json()).toMatchObject({ freedBytes: 2048, removedDirs: 1 });
      expect(cleanup.json().storageReport).toContain('2');
      expect(fs.existsSync(activeDir)).toBe(true);
      expect(fs.existsSync(staleDir)).toBe(false);
    } finally {
      running.mockRestore();
    }
  });
});
