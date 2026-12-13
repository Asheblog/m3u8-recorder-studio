import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { scheduledRecordings } from '../src/db/schema.js';
import {
  computeNextRunAt,
  formatDurationAsLimit,
  isValidTimezone,
  parseCron,
  validateScheduleShape,
} from '../src/services/scheduler.js';
import {
  auth,
  createHarness,
  createUserAndLogin,
  login,
  waitFor,
  type TestHarness,
} from './helpers/harness.js';

/**
 * 定时录制 — schedule maths, HTTP surface and the trigger loop.
 *
 * The maths matters most: `computeNextRunAt` is what decides whether a job fires at
 * all, and it has to be correct across a timezone boundary (the server stores UTC,
 * the user thinks in Asia/Shanghai).
 */

let harness: TestHarness;
let adminToken: string;
let userToken: string;

beforeAll(async () => {
  harness = await createHarness();
  const admin = await login(harness.app, 'admin', harness.adminPassword);
  adminToken = admin.accessToken;
  userToken = (await createUserAndLogin(harness.app, adminToken, 'sched')).accessToken;
});

afterAll(async () => {
  await harness.close();
});

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

describe('formatDurationAsLimit', () => {
  it('formats seconds as HH:MM:SS', () => {
    expect(formatDurationAsLimit(3600)).toBe('01:00:00');
    expect(formatDurationAsLimit(90)).toBe('00:01:30');
    expect(formatDurationAsLimit(43_200)).toBe('12:00:00');
    expect(formatDurationAsLimit(10)).toBe('00:00:10');
  });
});

describe('isValidTimezone', () => {
  it('accepts IANA zones and rejects nonsense', () => {
    expect(isValidTimezone('Asia/Shanghai')).toBe(true);
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('Mars/Olympus')).toBe(false);
  });
});

describe('parseCron', () => {
  it('expands fields, ranges, lists and steps', () => {
    const cron = parseCron('*/15 8-9 1,15 * 1-5');
    expect([...cron.minutes].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
    expect([...cron.hours].sort((a, b) => a - b)).toEqual([8, 9]);
    expect([...cron.daysOfMonth].sort((a, b) => a - b)).toEqual([1, 15]);
    expect(cron.months.size).toBe(12);
    expect([...cron.daysOfWeek].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('rejects malformed expressions', () => {
    expect(() => parseCron('* * * *')).toThrow();
    expect(() => parseCron('70 * * * *')).toThrow();
  });
});

describe('computeNextRunAt — once', () => {
  it('returns the target when it is in the future', () => {
    const from = new Date('2026-03-01T00:00:00.000Z');
    const target = '2026-03-02T09:30:00.000Z';
    expect(computeNextRunAt({ scheduleType: 'once', runAt: target }, from)).toBe(target);
  });

  it('returns null for a run time in the past', () => {
    const from = new Date('2026-03-02T00:00:00.000Z');
    expect(
      computeNextRunAt({ scheduleType: 'once', runAt: '2026-03-01T00:00:00.000Z' }, from),
    ).toBeNull();
  });

  it('returns null for a missing or malformed timestamp', () => {
    expect(computeNextRunAt({ scheduleType: 'once' })).toBeNull();
    expect(computeNextRunAt({ scheduleType: 'once', runAt: 'not-a-date' })).toBeNull();
  });
});

describe('computeNextRunAt — daily', () => {
  it('picks today when the wall clock has not reached the time yet', () => {
    // 2026-04-01T00:00Z == 08:00 in Shanghai; 20:00 local is still ahead.
    const from = new Date('2026-04-01T00:00:00.000Z');
    const next = computeNextRunAt(
      { scheduleType: 'daily', timeOfDay: '20:00', timezone: 'Asia/Shanghai' },
      from,
    );
    // 20:00 Shanghai == 12:00Z the same day.
    expect(next).toBe('2026-04-01T12:00:00.000Z');
  });

  it('rolls to tomorrow when the time already passed', () => {
    // 2026-04-01T14:00Z == 22:00 Shanghai, so 20:00 has passed.
    const from = new Date('2026-04-01T14:00:00.000Z');
    const next = computeNextRunAt(
      { scheduleType: 'daily', timeOfDay: '20:00', timezone: 'Asia/Shanghai' },
      from,
    );
    expect(next).toBe('2026-04-02T12:00:00.000Z');
  });

  it('honours a non-default timezone', () => {
    // 2026-04-01T00:00Z == 09:00 in Tokyo; 10:00 JST == 01:00Z.
    const from = new Date('2026-04-01T00:00:00.000Z');
    const next = computeNextRunAt(
      { scheduleType: 'daily', timeOfDay: '10:00', timezone: 'Asia/Tokyo' },
      from,
    );
    expect(next).toBe('2026-04-01T01:00:00.000Z');
  });
});

describe('computeNextRunAt — weekly', () => {
  it('skips to the next selected weekday', () => {
    // 2026-04-01 is a Wednesday (weekday 3). Monday is next week.
    const from = new Date('2026-04-01T00:00:00.000Z');
    const next = computeNextRunAt(
      {
        scheduleType: 'weekly',
        timeOfDay: '20:00',
        daysOfWeek: [1],
        timezone: 'Asia/Shanghai',
      },
      from,
    );
    expect(next).not.toBeNull();
    // 2026-04-06 is a Monday; 20:00 Shanghai == 12:00Z.
    expect(next).toBe('2026-04-06T12:00:00.000Z');
  });
});

describe('computeNextRunAt — cron', () => {
  it('finds the next nightly run', () => {
    const from = new Date('2026-04-01T00:00:00.000Z');
    const next = computeNextRunAt(
      { scheduleType: 'cron', cronExpr: '0 20 * * *', timezone: 'Asia/Shanghai' },
      from,
    );
    expect(next).toBe('2026-04-01T12:00:00.000Z');
  });

  it('handles a step expression', () => {
    const from = new Date('2026-04-01T00:07:30.000Z');
    const next = computeNextRunAt(
      { scheduleType: 'cron', cronExpr: '*/15 * * * *', timezone: 'UTC' },
      from,
    );
    expect(next).toBe('2026-04-01T00:15:00.000Z');
  });

  it('handles a weekday range', () => {
    // Friday 2026-04-03T00:00Z; next weekday-8am run is Friday itself.
    const from = new Date('2026-04-03T00:00:00.000Z');
    const next = computeNextRunAt(
      { scheduleType: 'cron', cronExpr: '0 8 * * 1-5', timezone: 'UTC' },
      from,
    );
    expect(next).toBe('2026-04-03T08:00:00.000Z');
  });

  it('returns null for an unparsable expression instead of throwing', () => {
    expect(
      computeNextRunAt({ scheduleType: 'cron', cronExpr: 'not a cron' }, new Date()),
    ).toBeNull();
  });
});

describe('validateScheduleShape', () => {
  it('requires the fields each schedule type needs', () => {
    expect(
      validateScheduleShape({ scheduleType: 'once', timezone: 'Asia/Shanghai' }),
    ).not.toBeNull();
    expect(
      validateScheduleShape({
        scheduleType: 'weekly',
        timeOfDay: '20:00',
        daysOfWeek: [],
        timezone: 'Asia/Shanghai',
      }),
    ).not.toBeNull();
    expect(
      validateScheduleShape({
        scheduleType: 'cron',
        cronExpr: '* * * *',
        timezone: 'Asia/Shanghai',
      }),
    ).not.toBeNull();
    expect(
      validateScheduleShape({
        scheduleType: 'daily',
        timeOfDay: '20:00',
        timezone: 'Asia/Shanghai',
      }),
    ).toBeNull();
  });

  it('rejects an unknown timezone', () => {
    expect(
      validateScheduleShape({
        scheduleType: 'daily',
        timeOfDay: '20:00',
        timezone: 'Mars/Olympus',
      }),
    ).not.toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* HTTP surface                                                               */
/* -------------------------------------------------------------------------- */

const DAILY_BODY = {
  name: '晚间新闻',
  url: 'https://example.com/live/index.m3u8',
  scheduleType: 'daily',
  timeOfDay: '20:00',
  timezone: 'Asia/Shanghai',
  durationSeconds: 1800,
};

describe('/api/schedules CRUD', () => {
  it('enforces the task proxy permission on create and edit', async () => {
    const headers = auth(userToken);
    const options = { customProxy: 'http://93.184.215.14:8080' };
    const rejected = await harness.app.inject({ method: 'POST', url: '/api/schedules', headers, payload: { ...DAILY_BODY, options } });
    expect(rejected.statusCode).toBe(403);
    const created = await harness.app.inject({ method: 'POST', url: '/api/schedules', headers, payload: DAILY_BODY });
    const edited = await harness.app.inject({ method: 'PATCH', url: '/api/schedules/' + created.json().id, headers, payload: { options } });
    expect(edited.statusCode).toBe(403);
  });

  it('rejects an enabled one-time schedule in the past, including when re-enabled', async () => {
    const headers = auth(userToken);
    const payload = { ...DAILY_BODY, scheduleType: 'once', runAt: '2020-01-01T00:00:00.000Z' };
    const rejected = await harness.app.inject({ method: 'POST', url: '/api/schedules', headers, payload });
    expect(rejected.statusCode).toBe(400);
    const paused = await harness.app.inject({ method: 'POST', url: '/api/schedules', headers, payload: { ...payload, enabled: false } });
    expect(paused.statusCode).toBe(201);
    const edited = await harness.app.inject({ method: 'PATCH', url: '/api/schedules/' + paused.json().id, headers, payload: { enabled: true } });
    expect(edited.statusCode).toBe(400);
  });

  it('keeps a due occurrence when only the schedule name changes', async () => {
    const headers = auth(userToken);
    const created = await harness.app.inject({ method: 'POST', url: '/api/schedules', headers, payload: DAILY_BODY });
    const { id } = created.json();
    const due = '2020-01-01T00:00:00.000Z';
    harness.owned.ctx.dbh.db.update(scheduledRecordings).set({ nextRunAt: due }).where(eq(scheduledRecordings.id, id)).run();
    const edited = await harness.app.inject({ method: 'PATCH', url: '/api/schedules/' + id, headers, payload: { name: 'renamed' } });
    expect(edited.json().nextRunAt).toBe(due);
    harness.owned.ctx.dbh.db.delete(scheduledRecordings).where(eq(scheduledRecordings.id, id)).run();
  });

  it('skips a non-existent wall-clock time on the DST gap day', () => {
    expect(computeNextRunAt({ scheduleType: 'daily', timeOfDay: '02:30', timezone: 'America/New_York' }, new Date('2026-03-08T00:00:00Z')))
      .toBe('2026-03-09T06:30:00.000Z');
  });

  it('creates, lists, updates and deletes a schedule', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: auth(userToken),
      payload: DAILY_BODY,
    });
    expect(created.statusCode).toBe(201);
    const schedule = created.json<{
      id: string;
      name: string;
      scheduleType: string;
      nextRunAt: string | null;
      enabled: boolean;
      durationSeconds: number;
    }>();
    expect(schedule.name).toBe('晚间新闻');
    expect(schedule.scheduleType).toBe('daily');
    expect(schedule.enabled).toBe(true);
    expect(schedule.durationSeconds).toBe(1800);
    // A daily schedule always has a next run.
    expect(schedule.nextRunAt).not.toBeNull();

    const listed = await harness.app.inject({
      method: 'GET',
      url: '/api/schedules',
      headers: auth(userToken),
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json<Array<{ id: string }>>().some((row) => row.id === schedule.id)).toBe(true);

    const patched = await harness.app.inject({
      method: 'PATCH',
      url: `/api/schedules/${schedule.id}`,
      headers: auth(userToken),
      payload: { name: '晚间新闻（改）', enabled: false },
    });
    expect(patched.statusCode).toBe(200);
    const afterPatch = patched.json<{ name: string; enabled: boolean; nextRunAt: string | null }>();
    expect(afterPatch.name).toBe('晚间新闻（改）');
    expect(afterPatch.enabled).toBe(false);
    // Pausing clears the next run so the tick loop cannot fire it.
    expect(afterPatch.nextRunAt).toBeNull();

    const removed = await harness.app.inject({
      method: 'DELETE',
      url: `/api/schedules/${schedule.id}`,
      headers: auth(userToken),
    });
    expect(removed.statusCode).toBe(204);
  });

  it('rejects an invalid payload and a missing cron expression', async () => {
    const badTime = await harness.app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: auth(userToken),
      payload: { ...DAILY_BODY, timeOfDay: '25:99' },
    });
    expect(badTime.statusCode).toBe(400);

    const badCron = await harness.app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: auth(userToken),
      payload: { ...DAILY_BODY, scheduleType: 'cron' },
    });
    expect(badCron.statusCode).toBe(400);
  });

  it('blocks a private target with SSRF_BLOCKED', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: auth(userToken),
      payload: { ...DAILY_BODY, url: 'http://169.254.169.254/latest/meta-data/' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('SSRF_BLOCKED');
  });

  it('hides another user\'s schedule behind a 404', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: auth(userToken),
      payload: DAILY_BODY,
    });
    const id = created.json<{ id: string }>().id;

    const foreign = await harness.app.inject({
      method: 'PATCH',
      url: `/api/schedules/${id}`,
      headers: auth(adminToken),
      payload: { name: 'hijacked' },
    });
    // An admin may edit; a plain other user may not. Verified via a third account.
    expect([200, 404]).toContain(foreign.statusCode);

    const otherToken = (await createUserAndLogin(harness.app, adminToken, 'schedother')).accessToken;
    const denied = await harness.app.inject({
      method: 'PATCH',
      url: `/api/schedules/${id}`,
      headers: auth(otherToken),
      payload: { name: 'hijacked' },
    });
    expect(denied.statusCode).toBe(404);
  });
});

describe('POST /api/schedules/:id/run-now', () => {
  it('creates and starts a recording task immediately', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: auth(userToken),
      payload: { ...DAILY_BODY, name: '立即执行测试', durationSeconds: 60 },
    });
    const id = created.json<{ id: string }>().id;

    const run = await harness.app.inject({
      method: 'POST',
      url: `/api/schedules/${id}/run-now`,
      headers: auth(userToken),
      payload: {},
    });
    expect(run.statusCode).toBe(200);
    const body = run.json<{
      taskId: string | null;
      task: { id: string; title: string | null; options: { liveRecordLimit?: string } } | null;
    }>();
    expect(body.taskId).not.toBeNull();
    expect(body.task?.title).toContain('立即执行测试');
    // The run length is translated into the recorder's own cap format.
    expect(body.task?.options.liveRecordLimit).toBe('00:01:00');
    await waitFor(() => harness.owned.ctx.dbh.db.select().from(scheduledRecordings)
      .where(eq(scheduledRecordings.id, id)).get()?.lastStatus === 'success');

    await harness.app.inject({
      method: 'DELETE',
      url: `/api/schedules/${id}`,
      headers: auth(userToken),
    });
  }, 20_000);
});

describe('ScheduleManager.tick', () => {
  it('fires a due schedule once and advances nextRunAt', async () => {
    const manager = harness.owned.ctx.scheduler;
    const now = new Date();
    const id = 'sched-tick-test';
    const past = new Date(now.getTime() - 60_000).toISOString();

    harness.owned.ctx.dbh.db
      .insert(scheduledRecordings)
      .values({
        id,
        userId: (
          harness.owned.ctx.dbh.sqlite
            .prepare("SELECT id FROM users WHERE username = 'sched'")
            .get() as { id: string }
        ).id,
        name: 'tick 测试',
        description: null,
        url: 'https://example.com/live/tick.m3u8',
        channelId: null,
        scheduleType: 'daily',
        runAt: null,
        timeOfDay: '20:00',
        daysOfWeekJson: null,
        cronExpr: null,
        timezone: 'Asia/Shanghai',
        durationSeconds: 120,
        groupId: null,
        presetId: null,
        optionsJson: '{}',
        isEnabled: true,
        nextRunAt: past,
        lastRunAt: null,
        lastTaskId: null,
        lastStatus: null,
        lastError: null,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      })
      .run();

    const fired = await manager.tick(now);
    expect(fired).toBeGreaterThanOrEqual(1);

    const row = harness.owned.ctx.dbh.db
      .select()
      .from(scheduledRecordings)
      .where(eq(scheduledRecordings.id, id))
      .get();
    expect(row).toBeDefined();
    expect(row?.lastTaskId).not.toBeNull();
    expect(row?.lastStatus).toBe('queued');
    expect(row?.lastRunAt).not.toBeNull();
    // `nextRunAt` must move past `now`, otherwise the next tick would fire again.
    expect(row?.nextRunAt).not.toBeNull();
    expect(Date.parse(row?.nextRunAt ?? '')).toBeGreaterThan(now.getTime());

    // A second tick at the same instant must not fire it again.
    const again = await manager.tick(now);
    expect(again).toBe(0);
  }, 30_000);

  it('disables a one-off schedule after it fires', async () => {
    const manager = harness.owned.ctx.scheduler;
    const now = new Date();
    const id = 'sched-once-test';
    const userId = (
      harness.owned.ctx.dbh.sqlite
        .prepare("SELECT id FROM users WHERE username = 'sched'")
        .get() as { id: string }
    ).id;

    harness.owned.ctx.dbh.db
      .insert(scheduledRecordings)
      .values({
        id,
        userId,
        name: '单次触发测试',
        description: null,
        url: 'https://example.com/live/once.m3u8',
        channelId: null,
        scheduleType: 'once',
        runAt: new Date(now.getTime() - 30_000).toISOString(),
        timeOfDay: null,
        daysOfWeekJson: null,
        cronExpr: null,
        timezone: 'Asia/Shanghai',
        durationSeconds: 120,
        groupId: null,
        presetId: null,
        optionsJson: '{}',
        isEnabled: true,
        nextRunAt: new Date(now.getTime() - 30_000).toISOString(),
        lastRunAt: null,
        lastTaskId: null,
        lastStatus: null,
        lastError: null,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      })
      .run();

    await manager.tick(now);

    const row = harness.owned.ctx.dbh.db
      .select()
      .from(scheduledRecordings)
      .where(eq(scheduledRecordings.id, id))
      .get();
    expect(row?.isEnabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
  }, 30_000);
});
