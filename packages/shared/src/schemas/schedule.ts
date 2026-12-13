import { z } from 'zod';
import { DescriptionSchema, IdSchema, IsoDateTimeSchema } from './common.js';
import { HttpUrlSchema, RecordingOptionsSchema } from './recording.js';

/**
 * Scheduled recording contracts.
 *
 * A schedule is a *recurring* description of a recording job plus the options
 * that job should run with. It never contains a filesystem path: the server
 * derives everything (task id, output directory) when the schedule fires.
 *
 * ## Security note
 * Like `RecordingOptionsSchema`, `options` is the strict recording allow-list,
 * so a schedule can never smuggle CLI escapes into the recorder process.
 * `cronExpr` is additionally restricted to the 5-field dialect the server-side
 * matcher understands (no seconds, no `@yearly` macros, no `L`/`W`/`#`).
 */

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const ScheduleTypeSchema = z.enum(['once', 'daily', 'weekly', 'cron']);
export type ScheduleType = z.infer<typeof ScheduleTypeSchema>;

export const ScheduleLastStatusSchema = z.enum(['queued', 'success', 'failed', 'skipped']);
export type ScheduleLastStatus = z.infer<typeof ScheduleLastStatusSchema>;

/* -------------------------------------------------------------------------- */
/* Field primitives                                                            */
/* -------------------------------------------------------------------------- */

/** `HH:MM` in 24h form — the wall-clock time a daily/weekly run starts at. */
export const TimeOfDaySchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'timeOfDay must be HH:MM (24h)');
export type TimeOfDay = z.infer<typeof TimeOfDaySchema>;

/** A single weekday, `0` (Sunday) through `6` (Saturday). */
export const WeekdaySchema = z.number().int().min(0).max(6);
export type Weekday = z.infer<typeof WeekdaySchema>;

/**
 * 5-field cron expression: `minute hour day-of-month month day-of-week`.
 *
 * Supported per field: `*`, literal numbers, `a-b` ranges, `a,b` lists and
 * step forms like `x/n` and `a-b/n`. Everything else (names, `?`, `L`, `W`,
 * `#`, `@macro`) is rejected so the server-side matcher cannot silently
 * mis-parse a schedule.
 */
export const CronExprSchema = z
  .string()
  .trim()
  .min(9)
  .max(120)
  .superRefine((value, ctx) => {
    const fields = value.split(/\s+/);
    if (fields.length !== 5) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'cronExpr must have exactly 5 fields (minute hour day month weekday)',
      });
      return;
    }
    const bounds: ReadonlyArray<readonly [number, number]> = [
      [0, 59],
      [0, 23],
      [1, 31],
      [1, 12],
      [0, 6],
    ];
    const atom = /^(?:\*|\d{1,2})(?:-(?:\d{1,2}))?(?:\/\d{1,2})?$/;
    for (let i = 0; i < fields.length; i += 1) {
      const field = fields[i] as string;
      const [min, max] = bounds[i] as readonly [number, number];
      for (const part of field.split(',')) {
        if (!atom.test(part)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `cronExpr field ${i + 1} ("${part}") is not supported`,
          });
          return;
        }
        const [base, stepStr] = part.split('/');
        if (stepStr !== undefined) {
          const step = Number(stepStr);
          if (!Number.isInteger(step) || step < 1 || step > max) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `cronExpr field ${i + 1} step must be 1-${max}`,
            });
            return;
          }
        }
        const range = (base as string).split('-');
        if (range.length === 2) {
          const [fromStr, toStr] = range as [string, string];
          if (fromStr === '*' || toStr === '*') {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `cronExpr field ${i + 1} range cannot use "*" as an endpoint`,
            });
            return;
          }
          const from = Number(fromStr);
          const to = Number(toStr);
          if (from < min || from > max || to < min || to > max) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `cronExpr field ${i + 1} range must stay within ${min}-${max}`,
            });
            return;
          }
          if (from > to) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `cronExpr field ${i + 1} range start must be <= end`,
            });
            return;
          }
        }
        for (const match of part.matchAll(/\d{1,2}/g)) {
          const n = Number(match[0]);
          if (n < min || n > max) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `cronExpr field ${i + 1} value ${n} is out of range ${min}-${max}`,
            });
            return;
          }
        }
      }
    }
  });
export type CronExpr = z.infer<typeof CronExprSchema>;

/** IANA timezone name; validated at runtime by the server via `Intl`. */
export const TimezoneSchema = z.string().trim().min(1).max(64);
export type Timezone = z.infer<typeof TimezoneSchema>;

/* -------------------------------------------------------------------------- */
/* Record                                                                      */
/* -------------------------------------------------------------------------- */

export const ScheduledRecordingSchema = z
  .object({
    id: IdSchema,
    userId: IdSchema,
    /** Display name; also the base of the recorded file name. */
    name: z.string().trim().min(1).max(120),
    description: DescriptionSchema.nullable().optional(),
    /** Playlist / media URL to record. */
    url: HttpUrlSchema,
    /** Optional IPTV channel the schedule was created from. */
    channelId: IdSchema.nullable().optional(),
    scheduleType: ScheduleTypeSchema,
    /** ISO timestamp for `once` schedules. */
    runAt: IsoDateTimeSchema.nullable().optional(),
    /** `HH:MM` for `daily` / `weekly` schedules. */
    timeOfDay: TimeOfDaySchema.nullable().optional(),
    /** Weekdays for `weekly` schedules (0 = Sunday). */
    daysOfWeek: z.array(WeekdaySchema).max(7).nullable().optional(),
    /** 5-field cron for `cron` schedules. */
    cronExpr: CronExprSchema.nullable().optional(),
    /** Timezone the wall-clock fields are interpreted in. */
    timezone: TimezoneSchema,
    /** Recording length cap per run, in seconds. */
    durationSeconds: z.number().int().min(10).max(43_200),
    groupId: IdSchema.nullable().optional(),
    presetId: IdSchema.nullable().optional(),
    options: RecordingOptionsSchema,
    enabled: z.boolean(),
    /** Computed server-side; `null` when the schedule is disabled or exhausted. */
    nextRunAt: IsoDateTimeSchema.nullable().optional(),
    lastRunAt: IsoDateTimeSchema.nullable().optional(),
    lastTaskId: IdSchema.nullable().optional(),
    lastStatus: ScheduleLastStatusSchema.nullable().optional(),
    lastError: z.string().max(2000).nullable().optional(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type ScheduledRecording = z.infer<typeof ScheduledRecordingSchema>;

/* -------------------------------------------------------------------------- */
/* Create / update                                                             */
/* -------------------------------------------------------------------------- */

const ScheduleFields = {
  name: z.string().trim().min(1).max(120),
  description: DescriptionSchema.nullable().optional(),
  url: HttpUrlSchema,
  channelId: IdSchema.nullable().optional(),
  scheduleType: ScheduleTypeSchema,
  runAt: IsoDateTimeSchema.nullable().optional(),
  timeOfDay: TimeOfDaySchema.nullable().optional(),
  daysOfWeek: z.array(WeekdaySchema).max(7).nullable().optional(),
  cronExpr: CronExprSchema.nullable().optional(),
  timezone: TimezoneSchema.default('Asia/Shanghai'),
  durationSeconds: z.number().int().min(10).max(43_200).default(3600),
  groupId: IdSchema.nullable().optional(),
  presetId: IdSchema.nullable().optional(),
  options: RecordingOptionsSchema.default({}),
  enabled: z.boolean().default(true),
} as const;

/** Cross-field rules shared by create and update. */
function refineSchedule(
  value: {
    scheduleType?: 'once' | 'daily' | 'weekly' | 'cron';
    runAt?: string | null;
    timeOfDay?: string | null;
    daysOfWeek?: number[] | null;
    cronExpr?: string | null;
  },
  ctx: z.RefinementCtx,
): void {
  const type = value.scheduleType;
  if (type === undefined) return;

  if (type === 'once') {
    if (!value.runAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['runAt'],
        message: 'runAt is required for a one-off schedule',
      });
    } else if (Number.isNaN(Date.parse(value.runAt))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['runAt'],
        message: 'runAt must be a valid ISO timestamp',
      });
    }
  }

  if (type === 'daily' || type === 'weekly') {
    if (!value.timeOfDay) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timeOfDay'],
        message: 'timeOfDay is required for a daily or weekly schedule',
      });
    }
    if (type === 'weekly' && (value.daysOfWeek ?? []).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['daysOfWeek'],
        message: 'Pick at least one weekday for a weekly schedule',
      });
    }
  }

  if (type === 'cron' && !value.cronExpr) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['cronExpr'],
      message: 'cronExpr is required for a cron schedule',
    });
  }
}

export const CreateScheduledRecordingSchema = z
  .object(ScheduleFields)
  .strict()
  .superRefine(refineSchedule);
export type CreateScheduledRecording = z.infer<typeof CreateScheduledRecordingSchema>;

export const UpdateScheduledRecordingSchema = z
  .object(ScheduleFields)
  .partial()
  .strict()
  .superRefine(refineSchedule);
export type UpdateScheduledRecording = z.infer<typeof UpdateScheduledRecordingSchema>;

/** `POST /api/schedules/:id/run-now` body. */
export const RunScheduleNowSchema = z
  .object({
    durationSeconds: z.number().int().min(10).max(43_200).optional(),
  })
  .strict()
  .optional();
export type RunScheduleNow = z.infer<typeof RunScheduleNowSchema>;
