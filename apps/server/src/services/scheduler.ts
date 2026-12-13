import { and, eq, lte } from 'drizzle-orm';

import type { DbHandle } from '../db/client.js';
import { scheduledRecordings, taskPresets, type ScheduledRecordingRow } from '../db/schema.js';
import type { AuditService } from './audit.js';
import {
  ScheduledRecordingSchema,
  type RecordingOptions,
  type ScheduleType,
} from '@m3u8-studio/shared';
import { parseOptions } from './mappers.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { assertEgressAllowed } from '../security/egressGuard.js';
import { SsrfError } from '../security/ssrf.js';
import type { RecorderManager } from '../engine/recorderManager.js';
import type { SettingsService } from './settings.js';

/**
 * Scheduled ("定时任务") recording engine.
 *
 * ## Why a hand-rolled matcher
 * The server must stay dependency-free at runtime for a single static Docker
 * image, so `cron-parser` / `luxon` are not options. Everything below is built on
 * `Intl.DateTimeFormat`, which gives correct DST-aware wall-clock arithmetic for
 * any IANA zone the host's ICU data knows about.
 *
 * ## Invariants
 * 1. Time is always stored as UTC ISO-8601 (`next_run_at`, `run_at`, ...). Only
 *    the *interpretation* of `timeOfDay` / `cronExpr` uses the row's timezone.
 * 2. `nextRunAt` is advanced **before** a run is enqueued, so a slow enqueue or a
 *    crash mid-trigger cannot cause an infinite re-trigger loop.
 * 3. A schedule never stores a filesystem path: output is derived by the ordinary
 *    task pipeline, so quotas, SSRF checks and cleanup all keep working.
 */

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

const MINUTE_MS = 60_000;
/** Upper bound for the forward search; anything further out is "no next run". */
const MAX_LOOKAHEAD_DAYS = 366;

/** `3600` -> `01:00:00` (the form `--live-record-limit` expects). */
export function formatDurationAsLimit(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return [hours, minutes, secs].map((part) => String(part).padStart(2, '0')).join(':');
}

/** `true` when the string is an IANA zone this runtime can actually format with. */
export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock fields of an instant, as seen in `timezone`. */
interface WallClock {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  /** 0 = Sunday .. 6 = Saturday (matches the shared `WeekdaySchema`). */
  weekday: number;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Read the wall clock in `timezone`.
 *
 * `Intl.DateTimeFormat` has no direct "give me the UTC offset" API, so the offset
 * is derived by formatting the same instant as if it were UTC and comparing the
 * two — this is the standard, DST-correct technique.
 */
export function wallClockIn(timestamp: Date, timezone: string): WallClock {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  const parts = formatter.formatToParts(timestamp);
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  const hour = Number(pick('hour'));
  return {
    year: Number(pick('year')),
    month: Number(pick('month')),
    day: Number(pick('day')),
    // `hour12: false` can yield "24" at midnight in some ICU versions.
    hour: hour === 24 ? 0 : hour,
    minute: Number(pick('minute')),
    weekday: WEEKDAY_INDEX[pick('weekday')] ?? new Date(timestamp).getUTCDay(),
  };
}

/** Minutes a zone is ahead of UTC at the given instant. */
function zoneOffsetMinutes(timestamp: Date, timezone: string): number {
  const wall = wallClockIn(timestamp, timezone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const truncated = Math.floor(timestamp.getTime() / MINUTE_MS) * MINUTE_MS;
  return Math.round((asUtc - truncated) / MINUTE_MS);
}

/**
 * Convert a wall-clock time in `timezone` back to the matching UTC instant.
 *
 * Two passes: the first estimate may land on the wrong side of a DST boundary, so
 * the offset is re-measured at the estimate and applied once more.
 */
export function utcFromWallClock(
  wall: { year: number; month: number; day: number; hour: number; minute: number },
  timezone: string,
): Date {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const firstOffset = zoneOffsetMinutes(new Date(guess), timezone);
  const adjusted = guess - firstOffset * MINUTE_MS;
  const secondOffset = zoneOffsetMinutes(new Date(adjusted), timezone);
  return new Date(guess - secondOffset * MINUTE_MS);
}

/* -------------------------------------------------------------------------- */
/* Cron parsing                                                               */
/* -------------------------------------------------------------------------- */

/** Inclusive set of allowed values for one cron field. */
type CronField = ReadonlySet<number>;

export interface ParsedCron {
  readonly minutes: CronField;
  readonly hours: CronField;
  readonly daysOfMonth: CronField;
  readonly months: CronField;
  readonly daysOfWeek: CronField;
}

function expandField(field: string, min: number, max: number): CronField {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const [base, stepRaw] = part.split('/');
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`Invalid cron step in "${part}"`);
    }
    let from = min;
    let to = max;
    if (base !== undefined && base !== '*') {
      const [fromRaw, toRaw] = base.split('-');
      from = Number(fromRaw);
      to = toRaw === undefined ? from : Number(toRaw);
    }
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < min || to > max || from > to) {
      throw new Error(`Invalid cron range "${part}"`);
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

/** Parse a validated 5-field cron expression into value sets. */
export function parseCron(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('cronExpr must have exactly 5 fields');
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    minutes: expandField(minute, 0, 59),
    hours: expandField(hour, 0, 23),
    daysOfMonth: expandField(dayOfMonth, 1, 31),
    months: expandField(month, 1, 12),
    daysOfWeek: expandField(dayOfWeek, 0, 6),
  };
}

/* -------------------------------------------------------------------------- */
/* computeNextRunAt                                                           */
/* -------------------------------------------------------------------------- */

export interface NextRunInput {
  readonly scheduleType: ScheduleType;
  readonly runAt?: string | null;
  readonly timeOfDay?: string | null;
  readonly daysOfWeek?: readonly number[] | null;
  readonly cronExpr?: string | null;
  readonly timezone?: string | null;
}

function parseTimeOfDay(value: string): { hour: number; minute: number } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) throw new Error(`Invalid timeOfDay "${value}"`);
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/**
 * Next UTC instant this schedule should fire, or `null` when it never will again.
 *
 * The search starts at the **next whole minute** after `fromDate`, which is what
 * the 15 s tick loop needs: a run scheduled for 20:00 fires on the first tick at
 * or after 20:00, and then no again until the following day.
 */
export function computeNextRunAt(input: NextRunInput, fromDate: Date = new Date()): string | null {
  const timezone =
    input.timezone !== null && input.timezone !== undefined && isValidTimezone(input.timezone)
      ? input.timezone
      : 'Asia/Shanghai';

  if (input.scheduleType === 'once') {
    if (!input.runAt) return null;
    const target = new Date(input.runAt);
    if (Number.isNaN(target.getTime())) return null;
    return target.getTime() > fromDate.getTime() ? target.toISOString() : null;
  }

  // First candidate minute: strictly after `fromDate`, on a whole minute.
  const startMs = Math.ceil((fromDate.getTime() + 1) / MINUTE_MS) * MINUTE_MS;

  if (input.scheduleType === 'daily' || input.scheduleType === 'weekly') {
    if (!input.timeOfDay) return null;
    const { hour, minute } = parseTimeOfDay(input.timeOfDay);
    const weekly = input.scheduleType === 'weekly';
    const days = new Set<number>(input.daysOfWeek ?? []);
    if (weekly && days.size === 0) return null;

    const startWall = wallClockIn(new Date(startMs), timezone);
    for (let dayOffset = 0; dayOffset <= MAX_LOOKAHEAD_DAYS; dayOffset += 1) {
      // Walk calendar days in the *zone*: normalising through UTC noon avoids the
      // "day 1 of next month" arithmetic bug at month ends.
      const dayAnchor = new Date(
        Date.UTC(startWall.year, startWall.month - 1, startWall.day + dayOffset, 12, 0),
      );
      const wall = wallClockIn(dayAnchor, timezone);
      if (weekly && !days.has(wall.weekday)) continue;
      const candidate = utcFromWallClock(
        { year: wall.year, month: wall.month, day: wall.day, hour, minute },
        timezone,
      );
      if (candidate.getTime() >= startMs) return candidate.toISOString();
    }
    return null;
  }

  // ---- cron ----------------------------------------------------------------
  if (!input.cronExpr) return null;
  let cron: ParsedCron;
  try {
    cron = parseCron(input.cronExpr);
  } catch {
    return null;
  }

  const dayRestricted =
    cron.daysOfMonth.size !== 31 || cron.daysOfWeek.size !== 7;

  const startWall = wallClockIn(new Date(startMs), timezone);
  for (let dayOffset = 0; dayOffset <= MAX_LOOKAHEAD_DAYS; dayOffset += 1) {
    // Step calendar days in the zone (not by 86 400 000 ms) so a DST transition
    // cannot skip or repeat a day.
    const dayAnchor = new Date(
      Date.UTC(startWall.year, startWall.month - 1, startWall.day + dayOffset, 12, 0),
    );
    const wall = wallClockIn(dayAnchor, timezone);
    if (!cron.months.has(wall.month)) continue;
    if (dayRestricted) {
      // Standard cron semantics: when both day fields are restricted, either match
      // is enough (same as Vixie cron).
      const domMatch = cron.daysOfMonth.has(wall.day);
      const dowMatch = cron.daysOfWeek.has(wall.weekday);
      const domRestricted = cron.daysOfMonth.size !== 31;
      const dowRestricted = cron.daysOfWeek.size !== 7;
      const matches =
        domRestricted && dowRestricted ? domMatch || dowMatch : domMatch && dowMatch;
      if (!matches) continue;
    }

    for (const hour of [...cron.hours].sort((a, b) => a - b)) {
      for (const minute of [...cron.minutes].sort((a, b) => a - b)) {
        const candidate = utcFromWallClock(
          { year: wall.year, month: wall.month, day: wall.day, hour, minute },
          timezone,
        );
        if (candidate.getTime() >= startMs) return candidate.toISOString();
      }
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* ScheduleManager                                                            */
/* -------------------------------------------------------------------------- */

const TICK_INTERVAL_MS = 15_000;

export interface ScheduleManagerDeps {
  readonly dbh: DbHandle;
  readonly recorder: RecorderManager;
  readonly settings: SettingsService;
  readonly audit: AuditService;
  readonly log: (message: string) => void;
}

export interface TriggerOptions {
  readonly manual?: boolean;
  readonly now?: Date;
  readonly durationOverride?: number;
}

/**
 * Background loop that turns due `scheduled_recordings` rows into tasks.
 *
 * The manager is deliberately dumb about *when* to run: `tick()` only asks the DB
 * for rows whose `next_run_at` has passed. That keeps state in one place and makes
 * a restart safe — a missed window is picked up on the next boot.
 */
export class ScheduleManager {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;

  constructor(private readonly deps: ScheduleManagerDeps) {}

  start(): void {
    if (this.timer !== null) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_INTERVAL_MS);
    this.timer.unref?.();
    // Run one pass immediately so a restart does not wait 15 s.
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Process every due schedule once. Safe to call manually (tests do). */
  async tick(now: Date = new Date()): Promise<number> {
    if (this.ticking || this.stopped) return 0;
    this.ticking = true;
    let fired = 0;
    try {
      const due = this.deps.dbh.db
        .select()
        .from(scheduledRecordings)
        .where(
          and(
            eq(scheduledRecordings.isEnabled, true),
            lte(scheduledRecordings.nextRunAt, now.toISOString()),
          ),
        )
        .all();
      // `lte(null, ...)` never matches, so a disabled/未排期 row cannot sneak in.
      for (const row of due) {
        if (row.nextRunAt === null) continue;
        const ok = await this.triggerSchedule(row, { manual: false, now });
        if (ok) fired += 1;
      }
    } catch (error) {
      this.deps.log(`[scheduler] tick failed: ${(error as Error).message}`);
    } finally {
      this.ticking = false;
    }
    return fired;
  }

  /**
   * Fire one schedule now.
   *
   * `nextRunAt` is advanced before the task is enqueued: if enqueue throws, the
   * schedule still moves forward and the failure is recorded instead of retrying
   * in a tight loop.
   */
  async triggerSchedule(row: ScheduledRecordingRow, options: TriggerOptions = {}): Promise<boolean> {
    const manual = options.manual === true;
    const now = options.now ?? new Date();

    if (!manual) {
      const nextRunAt =
        row.scheduleType === 'once'
          ? null
          : computeNextRunAt(parseScheduleRow(row), now);
      this.deps.dbh.db
        .update(scheduledRecordings)
        .set({
          // A one-off run disables itself once fired.
          isEnabled: row.scheduleType === 'once' ? false : row.isEnabled,
          nextRunAt,
          updatedAt: nowIso(),
        })
        .where(eq(scheduledRecordings.id, row.id))
        .run();
    }

    // `durationSeconds` is a NOT NULL integer column, so `Number()` is always
    // finite; the fallback only covers a NaN from a hand-edited row.
    const rowDuration = Number(row.durationSeconds);
    const durationSeconds = Math.max(
      10,
      Math.round(
        options.durationOverride ?? (Number.isFinite(rowDuration) ? rowDuration : 3600),
      ),
    );

    try {
      await assertEgressAllowed(
        { url: row.url, customProxy: parseOptions(row.optionsJson).customProxy },
        this.deps.settings.get().iptvAllowPrivateProxy === true,
      );
    } catch (error) {
      if (!(error instanceof SsrfError)) throw error;
      this.recordFailure(row, `目标地址被安全策略拒绝：${error.reason}`);
      return false;
    }

    try {
      const options = this.buildOptions(row, durationSeconds);
      const title = `${row.name}-${timestampLabel(now, row.timezone)}`;
      const { task } = this.deps.recorder.enqueue({
        userId: row.userId,
        url: row.url,
        title,
        groupId: row.groupId,
        presetId: row.presetId,
        autoStart: true,
        options,
      });

      this.deps.dbh.db
        .update(scheduledRecordings)
        .set({
          lastRunAt: nowIso(),
          lastTaskId: task.id,
          lastStatus: 'queued',
          lastError: null,
          updatedAt: nowIso(),
        })
        .where(eq(scheduledRecordings.id, row.id))
        .run();

      this.deps.audit.record({
        userId: row.userId,
        action: 'task.created',
        targetType: 'task',
        targetId: task.id,
        details: {
          source: 'schedule',
          scheduleId: row.id,
          scheduleName: row.name,
          manual,
          durationSeconds,
        },
      });

      this.deps.log(
        `[scheduler] triggered "${row.name}" (${row.id}) -> task ${task.id}${manual ? ' [manual]' : ''}`,
      );
      return true;
    } catch (error) {
      this.recordFailure(row, (error as Error).message);
      return false;
    }
  }

  /**
   * Merge the preset, the schedule's own options and the run-length cap.
   *
   * Order matters: the cap is applied last so a 1-hour schedule cannot be turned
   * into an unbounded recording by an option inherited from a preset.
   */
  private buildOptions(row: ScheduledRecordingRow, durationSeconds: number): RecordingOptions {
    let presetOptions: RecordingOptions = {};
    if (row.presetId) {
      const preset = this.deps.dbh.db
        .select()
        .from(taskPresets)
        .where(eq(taskPresets.id, row.presetId))
        .get();
      if (preset) presetOptions = parseOptions(preset.optionsJson);
    }

    const own = parseOptions(row.optionsJson);
    const merged: RecordingOptions = {
      ...presetOptions,
      ...own,
      // A scheduled recording is a live capture: always merge in real time so the
      // file on disk is playable while recording and survives a manual stop.
      liveRealTimeMerge: own.liveRealTimeMerge ?? presetOptions.liveRealTimeMerge ?? true,
      autoSelect: own.autoSelect ?? presetOptions.autoSelect ?? true,
      liveRecordLimit: formatDurationAsLimit(durationSeconds),
    };
    return merged;
  }

  private recordFailure(row: ScheduledRecordingRow, message: string): void {
    this.deps.dbh.db
      .update(scheduledRecordings)
      .set({
        lastRunAt: nowIso(),
        lastStatus: 'failed',
        lastError: message.slice(0, 2000),
        updatedAt: nowIso(),
      })
      .where(eq(scheduledRecordings.id, row.id))
      .run();
    this.deps.log(`[scheduler] schedule "${row.name}" (${row.id}) failed: ${message}`);
  }
}

/** Row -> the subset `computeNextRunAt` needs, with the JSON weekday column decoded. */
export function parseScheduleRow(row: ScheduledRecordingRow): NextRunInput {
  let days: number[] | null = null;
  if (row.daysOfWeekJson) {
    try {
      const parsed: unknown = JSON.parse(row.daysOfWeekJson);
      if (Array.isArray(parsed)) {
        days = parsed
          .map((item) => Number(item))
          .filter((value) => Number.isInteger(value) && value >= 0 && value <= 6);
      }
    } catch {
      days = null;
    }
  }
  return {
    scheduleType: row.scheduleType,
    runAt: row.runAt,
    timeOfDay: row.timeOfDay,
    daysOfWeek: days,
    cronExpr: row.cronExpr,
    timezone: row.timezone,
  };
}

/** `20260114-2030` in the schedule's own zone — used for the task title. */
function timestampLabel(date: Date, timezone: string): string {
  const wall = wallClockIn(date, timezone);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${wall.year}${pad(wall.month)}${pad(wall.day)}-${pad(wall.hour)}${pad(wall.minute)}`;
}

/* -------------------------------------------------------------------------- */
/* Validation helper shared with the routes                                    */
/* -------------------------------------------------------------------------- */

/**
 * Re-run the cross-field rules on a *merged* row (existing + patch).
 *
 * `UpdateScheduledRecordingSchema` is `.partial()`, so it cannot know that an
 * existing `weekly` row is being switched to `cron` without a `cronExpr`; the
 * route calls this with the merged view before persisting.
 */
export function validateScheduleShape(input: {
  scheduleType: ScheduleType;
  runAt?: string | null;
  timeOfDay?: string | null;
  daysOfWeek?: readonly number[] | null;
  cronExpr?: string | null;
  timezone: string;
}): string | null {
  if (!isValidTimezone(input.timezone)) return `时区 "${input.timezone}" 无效`;
  if (input.scheduleType === 'once') {
    if (!input.runAt) return '一次性任务必须指定执行时间';
    if (Number.isNaN(Date.parse(input.runAt))) return '执行时间格式无效';
  }
  if (input.scheduleType === 'daily' || input.scheduleType === 'weekly') {
    if (!input.timeOfDay) return '每天/每周任务必须指定执行时刻';
    if ((input.daysOfWeek ?? []).length === 0 && input.scheduleType === 'weekly') {
      return '每周任务至少选择一天';
    }
  }
  if (input.scheduleType === 'cron') {
    if (!input.cronExpr) return 'Cron 任务必须提供表达式';
    try {
      parseCron(input.cronExpr);
    } catch (error) {
      return (error as Error).message;
    }
  }
  return null;
}

/** Convenience re-export so routes can build a fresh id without another import. */
export { newId };

/** Kept for schema-parity assertions in tests. */
export const __internal = { ScheduledRecordingSchema };
