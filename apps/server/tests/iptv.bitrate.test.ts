import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MIGRATIONS, runMigrations } from '../src/db/migrate.js';
import { auth, createHarness, login, type TestHarness } from './helpers/harness.js';

function seedChannel(db: Database.Database): void {
  db.exec(`
    INSERT INTO iptv_sources (id, name) VALUES ('bitrate-source', 'Source');
    INSERT INTO iptv_channels (id, source_id, external_id, name, url, health_status)
    VALUES ('bitrate-channel', 'bitrate-source', 'external', 'News', 'https://example.test/news.m3u8', 'online');
  `);
}

it('upgrades a v4 IPTV database without losing its existing channel', () => {
  const db = new Database(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    for (const migration of MIGRATIONS.slice(0, 4)) db.exec(migration.sql);
    db.pragma('user_version = 4');
    seedChannel(db);

    expect(runMigrations(db)).toMatchObject({ fromVersion: 4, toVersion: 5 });
    expect(db.prepare('SELECT name, health_status, bitrate_kbps FROM iptv_channels').get()).toEqual(
      { name: 'News', health_status: 'online', bitrate_kbps: null },
    );
  } finally {
    db.close();
  }
});

describe('IPTV preview bitrate reports', () => {
  let harness: TestHarness;
  let adminToken: string;

  beforeAll(async () => {
    harness = await createHarness();
    const admin = await login(harness.app, harness.adminUsername, harness.adminPassword);
    adminToken = admin.accessToken;
    const settings = await harness.app.inject({
      method: 'PATCH',
      url: '/api/admin/settings',
      headers: auth(adminToken),
      payload: { iptvEnabled: true },
    });
    expect(settings.statusCode).toBe(200);
    seedChannel(harness.owned.ctx.dbh.sqlite);
    harness.owned.ctx.dbh.sqlite.exec('UPDATE iptv_channels SET bitrate_kbps = 4850');
  });

  afterAll(async () => {
    await harness.close();
  });

  it('returns the stored bitrate instead of replacing it with a preview rendition', async () => {
    const headers = auth(adminToken);
    const report = await harness.app.inject({
      method: 'PATCH',
      url: '/api/iptv/channels/bitrate-channel/bitrate',
      headers,
      payload: { bitrateKbps: 1200 },
    });
    expect(report.statusCode).toBe(200);
    expect(report.json()).toMatchObject({ id: 'bitrate-channel', bitrateKbps: 4850 });

    const list = await harness.app.inject({ method: 'GET', url: '/api/iptv/channels', headers });
    expect(list.json()).toMatchObject([{ id: 'bitrate-channel', bitrateKbps: 4850 }]);
  });
});
