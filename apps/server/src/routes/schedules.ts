import type { FastifyPluginAsync } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateScheduledRecordingSchema,
  RunScheduleNowSchema,
  UpdateScheduledRecordingSchema,
} from '@m3u8-studio/shared';

import type { AppContext } from '../context.js';
import { scheduledRecordings, taskGroups, taskPresets, tasks } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { assertCustomProxyPermission, assertEgressAllowed } from '../security/egressGuard.js';
import { loadUser, requireAdminUser, requireUser } from '../security/rbac.js';
import { SsrfError } from '../security/ssrf.js';
import { clientIp } from '../services/audit.js';
import { parseOptions, toScheduledRecording, toTaskRecord } from '../services/mappers.js';
import { computeNextRunAt, validateScheduleShape } from '../services/scheduler.js';

/**
 * `/api/schedules` — 定时录制 (scheduled recording) CRUD.
 *
 * Ownership is enforced the same way as `/api/tasks`: a row belonging to another
 * account answers 404, never 403, so the endpoint is not an existence oracle.
 * Admins may see everything with `?all=true` for operational visibility.
 */

const ListQuerySchema = z
  .object({
    all: z.union([z.literal('1'), z.literal('true')]).optional(),
  })
  .passthrough();

const IdParamsSchema = z.object({ id: z.string().trim().min(1).max(128) });

/** Translate an SsrfError into the API's 400 (`SSRF_BLOCKED`) contract. */
function assertUrlAllowedOrThrow(error: unknown): never {
  if (error instanceof SsrfError) {
    throw new AppError('SSRF_BLOCKED', `Blocked target: ${error.reason}`);
  }
  throw error as Error;
}

const scheduleRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (fastify, opts) => {
  const { ctx } = opts;

  /* ---------------------------------------------------------------------- */
  /* GET /api/schedules                                                     */
  /* ---------------------------------------------------------------------- */

  fastify.get('/', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const parsed = ListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const wantsAll = parsed.data.all === '1' || parsed.data.all === 'true';
    const seeAll = wantsAll && user.role === 'admin';

    const rows = ctx.dbh.db
      .select()
      .from(scheduledRecordings)
      .where(seeAll ? undefined : eq(scheduledRecordings.userId, user.id))
      .all();

    return rows
      .map(toScheduledRecording)
      .sort((a, b) => (a.nextRunAt ?? a.createdAt).localeCompare(b.nextRunAt ?? b.createdAt));
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/schedules                                                    */
  /* ---------------------------------------------------------------------- */

  fastify.post('/', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const parsed = CreateScheduledRecordingSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid schedule');
    }
    const payload = parsed.data;

    const shapeError = validateScheduleShape({
      scheduleType: payload.scheduleType,
      runAt: payload.runAt ?? null,
      timeOfDay: payload.timeOfDay ?? null,
      daysOfWeek: payload.daysOfWeek ?? null,
      cronExpr: payload.cronExpr ?? null,
      timezone: payload.timezone,
    });
    if (shapeError !== null) throw new AppError('VALIDATION_FAILED', shapeError);

    let customProxy = payload.options.customProxy;
    if (payload.presetId) {
      const preset = ctx.dbh.db
        .select()
        .from(taskPresets)
        .where(eq(taskPresets.id, payload.presetId))
        .get();
      if (!preset) throw new AppError('NOT_FOUND', 'Preset not found');
      if (preset.userId !== null && preset.userId !== user.id) {
        throw new AppError('NOT_FOUND', 'Preset not found');
      }
      customProxy ??= parseOptions(preset.optionsJson).customProxy;
    }

    if (payload.groupId) {
      const group = ctx.dbh.db
        .select()
        .from(taskGroups)
        .where(and(eq(taskGroups.id, payload.groupId), eq(taskGroups.userId, user.id)))
        .get();
      if (!group) throw new AppError('NOT_FOUND', 'Task group not found');
    }

    const allowPrivate = ctx.settings.get().iptvAllowPrivateProxy;
    assertCustomProxyPermission(customProxy, user.canUseProxy, allowPrivate);
    try {
      await assertEgressAllowed(
        { url: payload.url, customProxy },
        allowPrivate,
      );
    } catch (error) {
      assertUrlAllowedOrThrow(error);
    }

    const id = newId();
    const createdAt = nowIso();
    const nextRunAt = payload.enabled
      ? computeNextRunAt({
          scheduleType: payload.scheduleType,
          runAt: payload.runAt ?? null,
          timeOfDay: payload.timeOfDay ?? null,
          daysOfWeek: payload.daysOfWeek ?? null,
          cronExpr: payload.cronExpr ?? null,
          timezone: payload.timezone,
        })
      : null;
    if (payload.enabled && nextRunAt === null) {
      throw new AppError('VALIDATION_FAILED', 'No future occurrence for this schedule');
    }

    ctx.dbh.db
      .insert(scheduledRecordings)
      .values({
        id,
        userId: user.id,
        name: payload.name,
        description: payload.description ?? null,
        url: payload.url,
        channelId: payload.channelId ?? null,
        scheduleType: payload.scheduleType,
        runAt: payload.runAt ?? null,
        timeOfDay: payload.timeOfDay ?? null,
        daysOfWeekJson:
          payload.daysOfWeek === null || payload.daysOfWeek === undefined
            ? null
            : JSON.stringify(payload.daysOfWeek),
        cronExpr: payload.cronExpr ?? null,
        timezone: payload.timezone,
        durationSeconds: payload.durationSeconds,
        groupId: payload.groupId ?? null,
        presetId: payload.presetId ?? null,
        optionsJson: JSON.stringify(payload.options),
        isEnabled: payload.enabled,
        nextRunAt,
        lastRunAt: null,
        lastTaskId: null,
        lastStatus: null,
        lastError: null,
        createdAt,
        updatedAt: createdAt,
      })
      .run();

    const row = ctx.dbh.db
      .select()
      .from(scheduledRecordings)
      .where(eq(scheduledRecordings.id, id))
      .get();
    if (!row) throw new AppError('INTERNAL_ERROR', 'Failed to create schedule');

    ctx.audit.record({
      userId: user.id,
      username: user.username,
      action: 'task.created',
      targetType: 'schedule',
      targetId: id,
      details: { source: 'schedule_create', name: payload.name, scheduleType: payload.scheduleType },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
    });

    return reply.code(201).send(toScheduledRecording(row));
  });

  /* ---------------------------------------------------------------------- */
  /* PATCH /api/schedules/:id                                               */
  /* ---------------------------------------------------------------------- */

  fastify.patch('/:id', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const params = IdParamsSchema.safeParse(request.params);
    if (!params.success) throw new AppError('VALIDATION_FAILED', 'Invalid schedule id');

    const existing = ctx.dbh.db
      .select()
      .from(scheduledRecordings)
      .where(eq(scheduledRecordings.id, params.data.id))
      .get();
    if (!existing) throw new AppError('NOT_FOUND', 'Schedule not found');
    if (existing.userId !== user.id && user.role !== 'admin') {
      throw new AppError('NOT_FOUND', 'Schedule not found');
    }

    const parsed = UpdateScheduledRecordingSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid schedule');
    }
    const patch = parsed.data;

    // Merge over the current row so cross-field rules see the effective shape.
    const scheduleType = patch.scheduleType ?? existing.scheduleType;
    const runAt = patch.runAt !== undefined ? patch.runAt : existing.runAt;
    const timeOfDay = patch.timeOfDay !== undefined ? patch.timeOfDay : existing.timeOfDay;
    const cronExpr = patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr;
    const timezone = patch.timezone ?? existing.timezone;
    let daysOfWeek: number[] | null =
      patch.daysOfWeek !== undefined ? patch.daysOfWeek : null;
    if (patch.daysOfWeek === undefined && existing.daysOfWeekJson) {
      try {
        const decoded: unknown = JSON.parse(existing.daysOfWeekJson);
        daysOfWeek = Array.isArray(decoded)
          ? decoded.map((item) => Number(item)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
          : null;
      } catch {
        daysOfWeek = null;
      }
    }

    const shapeError = validateScheduleShape({
      scheduleType,
      runAt,
      timeOfDay,
      daysOfWeek,
      cronExpr,
      timezone,
    });
    if (shapeError !== null) throw new AppError('VALIDATION_FAILED', shapeError);

    const nextUrl = patch.url ?? existing.url;
    // Re-check the effective proxy: if only the URL changes, the proxy stored on
    // the row must still be validated against the new target's policy.
    let effectiveProxy =
      patch.options !== undefined
        ? patch.options.customProxy
        : parseOptions(existing.optionsJson).customProxy;

    const presetId = patch.presetId === undefined ? existing.presetId : patch.presetId;
    if (presetId !== null) {
      const preset = ctx.dbh.db
        .select()
        .from(taskPresets)
        .where(eq(taskPresets.id, presetId))
        .get();
      if ((!preset && patch.presetId !== undefined) || (preset?.userId && preset.userId !== existing.userId)) {
        throw new AppError('NOT_FOUND', 'Preset not found');
      }
      if (preset) effectiveProxy ??= parseOptions(preset.optionsJson).customProxy;
    }

    const allowPrivate = ctx.settings.get().iptvAllowPrivateProxy;
    const owner = existing.userId === user.id ? user : loadUser(ctx.dbh, existing.userId);
    assertCustomProxyPermission(effectiveProxy, owner?.canUseProxy === true, allowPrivate);
    try {
      await assertEgressAllowed({ url: nextUrl, customProxy: effectiveProxy }, allowPrivate);
    } catch (error) {
      assertUrlAllowedOrThrow(error);
    }

    if (patch.groupId !== undefined && patch.groupId !== null) {
      const group = ctx.dbh.db
        .select()
        .from(taskGroups)
        .where(and(eq(taskGroups.id, patch.groupId), eq(taskGroups.userId, user.id)))
        .get();
      if (!group) throw new AppError('NOT_FOUND', 'Task group not found');
    }

    const enabled = patch.enabled ?? existing.isEnabled;
    const daysOfWeekJson = daysOfWeek === null ? null : JSON.stringify(daysOfWeek);
    const timingChanged = scheduleType !== existing.scheduleType || runAt !== existing.runAt ||
      timeOfDay !== existing.timeOfDay || daysOfWeekJson !== existing.daysOfWeekJson ||
      cronExpr !== existing.cronExpr || timezone !== existing.timezone || enabled !== existing.isEnabled;
    const nextRunAt = timingChanged && enabled
      ? computeNextRunAt({ scheduleType, runAt, timeOfDay, daysOfWeek, cronExpr, timezone })
      : null;
    if (timingChanged && enabled && nextRunAt === null) {
      throw new AppError('VALIDATION_FAILED', 'No future occurrence for this schedule');
    }

    const updatedAt = nowIso();
    ctx.dbh.db
      .update(scheduledRecordings)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.url !== undefined ? { url: patch.url } : {}),
        ...(patch.channelId !== undefined ? { channelId: patch.channelId } : {}),
        ...(timingChanged ? { scheduleType, runAt, timeOfDay, daysOfWeekJson, cronExpr, timezone, isEnabled: enabled, nextRunAt } : {}),
        ...(patch.durationSeconds !== undefined
          ? { durationSeconds: patch.durationSeconds }
          : {}),
        ...(patch.groupId !== undefined ? { groupId: patch.groupId } : {}),
        ...(patch.presetId !== undefined ? { presetId: patch.presetId } : {}),
        ...(patch.options !== undefined ? { optionsJson: JSON.stringify(patch.options) } : {}),
        updatedAt,
      })
      .where(eq(scheduledRecordings.id, existing.id))
      .run();

    const row = ctx.dbh.db
      .select()
      .from(scheduledRecordings)
      .where(eq(scheduledRecordings.id, existing.id))
      .get();
    if (!row) throw new AppError('NOT_FOUND', 'Schedule not found');
    return toScheduledRecording(row);
  });

  /* ---------------------------------------------------------------------- */
  /* DELETE /api/schedules/:id                                              */
  /* ---------------------------------------------------------------------- */

  fastify.delete('/:id', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const params = IdParamsSchema.safeParse(request.params);
    if (!params.success) throw new AppError('VALIDATION_FAILED', 'Invalid schedule id');

    const existing = ctx.dbh.db
      .select()
      .from(scheduledRecordings)
      .where(eq(scheduledRecordings.id, params.data.id))
      .get();
    if (!existing) throw new AppError('NOT_FOUND', 'Schedule not found');
    if (existing.userId !== user.id && user.role !== 'admin') {
      throw new AppError('NOT_FOUND', 'Schedule not found');
    }

    ctx.dbh.db
      .delete(scheduledRecordings)
      .where(eq(scheduledRecordings.id, existing.id))
      .run();

    ctx.audit.record({
      userId: user.id,
      username: user.username,
      action: 'task.deleted',
      targetType: 'schedule',
      targetId: existing.id,
      details: { source: 'schedule_delete', name: existing.name },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
    });

    return reply.code(204).send();
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/schedules/:id/run-now                                        */
  /* ---------------------------------------------------------------------- */

  fastify.post('/:id/run-now', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const params = IdParamsSchema.safeParse(request.params);
    if (!params.success) throw new AppError('VALIDATION_FAILED', 'Invalid schedule id');

    const parsed = RunScheduleNowSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid payload');
    }

    const existing = ctx.dbh.db
      .select()
      .from(scheduledRecordings)
      .where(eq(scheduledRecordings.id, params.data.id))
      .get();
    if (!existing) throw new AppError('NOT_FOUND', 'Schedule not found');
    if (existing.userId !== user.id && user.role !== 'admin') {
      throw new AppError('NOT_FOUND', 'Schedule not found');
    }

    const ok = await ctx.scheduler.triggerSchedule(existing, {
      manual: true,
      durationOverride: parsed.data?.durationSeconds,
    });
    if (!ok) {
      const row = ctx.dbh.db
        .select()
        .from(scheduledRecordings)
        .where(eq(scheduledRecordings.id, existing.id))
        .get();
      const message = row?.lastError ?? '无法启动录制，请检查源地址与系统设置';
      throw new AppError(message.includes('安全策略') ? 'SSRF_BLOCKED' : 'SERVICE_UNAVAILABLE', message);
    }

    const row = ctx.dbh.db
      .select()
      .from(scheduledRecordings)
      .where(eq(scheduledRecordings.id, existing.id))
      .get();
    if (!row) throw new AppError('NOT_FOUND', 'Schedule not found');

    const taskRow =
      row.lastTaskId === null
        ? undefined
        : ctx.dbh.db.select().from(tasks).where(eq(tasks.id, row.lastTaskId)).get();

    return {
      schedule: toScheduledRecording(row),
      taskId: row.lastTaskId,
      task: taskRow ? toTaskRecord(taskRow) : null,
    };
  });

  /** Admin-only usage probe kept trivial; the scheduler is observable via logs. */
  fastify.get('/_status', { preHandler: fastify.requireAuth }, async (request) => {
    requireAdminUser(request);
    const rows = ctx.dbh.db.select().from(scheduledRecordings).all();
    const enabled = rows.filter((row) => row.isEnabled).length;
    const due = rows.filter(
      (row) => row.isEnabled && row.nextRunAt !== null && row.nextRunAt <= nowIso(),
    ).length;
    return { total: rows.length, enabled, due };
  });
};

export default scheduleRoutes;
