import type { FastifyPluginAsync } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import {
  BatchCreateTasksSchema,
  CreateTaskGroupSchema,
  CreateTaskSchema,
  PartialRecordingOptionsSchema,
  ProbeStreamRequestSchema,
  RecordingOptionsSchema,
  UpdateTaskGroupSchema,
  TaskStatusSchema,
  HttpUrlSchema,
} from '@m3u8-studio/shared';
import { z } from 'zod';

import type { AppContext } from '../context.js';
import { mediaFiles, tasks, taskGroups, taskPresets, iptvChannels, iptvSources, groupIptvAccess } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { assertCustomProxyPermission, assertEgressAllowed } from '../security/egressGuard.js';
import { requireUser } from '../security/rbac.js';
import { SsrfError } from '../security/ssrf.js';
import { toTaskGroup, toTaskRecord, parseOptions, parseStringArray } from '../services/mappers.js';
import { clientIp, clientUserAgent } from '../services/audit.js';
import { probeHlsVariants } from '../services/hlsProbe.js';

/**
 * `/api/tasks` — task lifecycle, per-user groups, live stats and log tails.
 *
 * Every handler re-derives ownership from `request.authUser.id`; a task id from
 * another account behaves exactly like a non-existent one (404, never 403) so the
 * API is not an existence oracle.
 */

const ListQuerySchema = z
  .object({
    status: TaskStatusSchema.optional(),
    groupId: z.string().trim().min(1).max(128).optional(),
    q: z.string().trim().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();

const LogQuerySchema = z
  .object({ limit: z.coerce.number().int().min(1).max(1000).optional() })
  .strict();

const PatchTaskSchema = z
  .object({
    title: z.string().trim().max(200).nullable().optional(),
    groupId: z.string().trim().min(1).max(128).nullable().optional(),
    priority: z.number().int().min(0).max(100).optional(),
    url: HttpUrlSchema.optional(),
    options: PartialRecordingOptionsSchema.optional(),
  })
  .strict();

const taskRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (fastify, opts) => {
  const deletingTasks = new Set<string>();
  const { ctx } = opts;

  /* ---------------------------------------------------------------------- */
  /* GET /api/tasks                                                         */
  /* ---------------------------------------------------------------------- */

  fastify.get('/', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const parsed = ListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const { status, groupId, q, limit = 100, offset = 0 } = parsed.data;

    const conditions = [eq(tasks.userId, user.id)];
    if (status) conditions.push(eq(tasks.status, status));
    if (groupId) conditions.push(eq(tasks.groupId, groupId));
    if (q) {
      const needle = q.toLowerCase();
      conditions.push(
        sql`(INSTR(LOWER(${tasks.title}), ${needle}) > 0 OR INSTR(LOWER(${tasks.url}), ${needle}) > 0)`,
      );
    }

    const rows = ctx.dbh.db
      .select()
      .from(tasks)
      .where(and(...conditions))
      .orderBy(sql`created_at DESC`)
      .limit(limit)
      .offset(offset)
      .all();

    const totalRow = ctx.dbh.db
      .select({ count: sql<number>`COUNT(*)` })
      .from(tasks)
      .where(and(...conditions))
      .get();

    reply.header('X-Total-Count', String(Number(totalRow?.count ?? rows.length)));
    return rows.map(toTaskRecord);
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/tasks/stats                                                   */
  /* ---------------------------------------------------------------------- */

  fastify.get('/stats', { preHandler: fastify.requireAuth }, async (request, reply) => {
    // `requireUser` guarantees authentication; stats are global but non-sensitive.
    requireUser(request);
    const stats = await ctx.recorder.stats();
    reply.header('cache-control', 'no-store');
    return stats;
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/tasks                                                        */
  /* ---------------------------------------------------------------------- */

  fastify.post('/', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const parsed = CreateTaskSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid task payload');
    }
    const payload = parsed.data;

    // Group ownership: a foreign groupId must not let a task be filed elsewhere.
    if (payload.groupId) {
      const group = ctx.dbh.db
        .select()
        .from(taskGroups)
        .where(and(eq(taskGroups.id, payload.groupId), eq(taskGroups.userId, user.id)))
        .get();
      if (!group) throw new AppError('NOT_FOUND', 'Task group not found');
    }

    assertCustomProxyPermission(payload.options?.customProxy, user.canUseProxy, ctx.settings.get().iptvAllowPrivateProxy);

    // SSRF gate (layer 1): the stream URL *and* any user-supplied proxy are
    // validated before the row exists, so a blocked target never burns a queue
    // slot. Layer 2 (the child-process egress proxy) re-checks every request.
    await assertEgressAllowedAsync(
      { url: payload.url, customProxy: payload.options?.customProxy },
      ctx,
    );

    const { task } = ctx.recorder.enqueue({
      userId: user.id,
      url: payload.url,
      title: payload.title ?? null,
      groupId: payload.groupId ?? null,
      presetId: payload.presetId ?? null,
      priority: payload.priority ?? 50,
      autoStart: payload.autoStart !== false,
      options: payload.options ?? {},
    });

    ctx.audit.record({
      userId: user.id,
      username: user.username,
      action: 'task.created',
      targetType: 'task',
      targetId: task.id,
      details: { url: maskUrlForAudit(ctx, payload.url) },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
      userAgent: clientUserAgent(request.headers as Record<string, unknown>),
    });

    return reply.code(201).send(task);
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/tasks/batch                                                  */
  /* ---------------------------------------------------------------------- */

  fastify.post('/batch', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const parsed = BatchCreateTasksSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid batch payload');
    }
    const { tasks: items, sharedOptions } = parsed.data;

    /**
     * Batch entries only reference a preset by id, so the preset's own options
     * have to be expanded here — otherwise `presetId` stays pure traceability and
     * a batch created with "低带宽 (限速 2M)" would silently record at full quality.
     * Precedence: preset < sharedOptions < per-item options.
     */
    const presetOptionsFor = (presetId: string | null | undefined): Record<string, unknown> => {
      if (!presetId) return {};
      const preset = ctx.dbh.db
        .select()
        .from(taskPresets)
        .where(eq(taskPresets.id, presetId))
        .get();
      if (!preset) return {};
      // A preset owned by somebody else must never leak its options into this batch.
      if (preset.isSystem !== true && preset.userId !== user.id && preset.userId !== null) return {};
      return parseOptions(preset.optionsJson) as Record<string, unknown>;
    };

    // Validate everything *before* creating anything: a batch is all-or-nothing.
    for (const item of items) {
      if (item.groupId) {
        const group = ctx.dbh.db
          .select()
          .from(taskGroups)
          .where(and(eq(taskGroups.id, item.groupId), eq(taskGroups.userId, user.id)))
          .get();
        if (!group) throw new AppError('NOT_FOUND', `Task group ${item.groupId} not found`);
      }
      const merged = mergeOptions(
        mergeOptions(presetOptionsFor(item.presetId), sharedOptions),
        item.options,
      );
      assertCustomProxyPermission(merged.customProxy, user.canUseProxy, ctx.settings.get().iptvAllowPrivateProxy);
      // `mergeOptions` returns a loose record; the schemas above already proved the
      // value is a `CustomProxy` string, so the cast only restores the static type.
      const mergedProxy = merged.customProxy;
      await assertEgressAllowedAsync(
        {
          url: item.url,
          customProxy: typeof mergedProxy === 'string' ? mergedProxy : undefined,
        },
        ctx,
      );
    }

    const created = ctx.recorder.enqueueBatch(
      items.map((item) => ({
        userId: user.id,
        url: item.url,
        title: item.title ?? null,
        groupId: item.groupId ?? null,
        presetId: item.presetId ?? null,
        priority: item.priority ?? 50,
        options: mergeOptions(
          mergeOptions(presetOptionsFor(item.presetId), sharedOptions),
          item.options,
        ),
      })),
    );

    ctx.audit.record({
      userId: user.id,
      username: user.username,
      action: 'task.created',
      targetType: 'task',
      details: { batch: true, count: created.length },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
      userAgent: clientUserAgent(request.headers as Record<string, unknown>),
    });

    return reply.code(201).send(created);
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/tasks/probe-stream                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Report the selectable qualities of a stream so the quality dialog can offer
   * real choices instead of guesses.
   *
   * Two shapes, because the caller either owns a URL (workspace / batch /
   * schedule) or a saved channel:
   *
   * - `{ url, headers?, customProxy? }` — the pasted-link case.
   * - `{ channelId }` — the IPTV case, where the channel's URL is never handed to
   *   the browser: it is resolved server-side under the **same ACL** the channel
   *   list and the record endpoint enforce, so this route cannot become a probe
   *   oracle for another group's streams.
   *
   * A probe never blocks recording: `probeHlsVariants` reports `unreachable`
   * instead of throwing for transport problems, so the UI can fall back to the
   * default (highest) quality. Only an SSRF policy decision is surfaced as an
   * error, because that is a real refusal the user must see.
   */
  fastify.post('/probe-stream', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const parsed = ProbeStreamRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid probe payload');
    }
    const payload = parsed.data;
    const settings = ctx.settings.get();
    const allowPrivate = settings.iptvAllowPrivateProxy === true;

    const runProbe = async (
      url: string,
      proxyUrl: string | null | undefined,
      headers: Record<string, string> | undefined,
    ) => {
      try {
        return await probeHlsVariants({
          url,
          allowPrivate,
          // The recorder ignores user proxies when forced through the egress
          // filter. The probe validates and pins its own direct connection.
          proxyUrl: ctx.ssrfProxy === null ? proxyUrl : null,
          headers,
        });
      } catch (error) {
        if (error instanceof SsrfError) {
          throw new AppError('SSRF_BLOCKED', error.reason);
        }
        throw error;
      }
    };

    reply.header('Cache-Control', 'no-store');

    if (payload.channelId !== undefined) {
      if (!settings.iptvEnabled) {
        throw new AppError('FORBIDDEN', 'The IPTV feature is disabled on this instance');
      }
      const channel = ctx.dbh.db
        .select()
        .from(iptvChannels)
        .where(eq(iptvChannels.id, payload.channelId))
        .get();
      if (!channel || channel.isEnabled !== true) {
        throw new AppError('NOT_FOUND', 'Channel not found');
      }
      const source = ctx.dbh.db
        .select()
        .from(iptvSources)
        .where(eq(iptvSources.id, channel.sourceId))
        .get();
      if (!source || source.isEnabled !== true) {
        throw new AppError('NOT_FOUND', 'Channel not found');
      }

      // Same visibility rule as `/api/iptv/channels`: a channel the caller cannot
      // list must also be unprobeable, or the 404 above becomes a lie.
      if (user.role !== 'admin' && source.userId !== user.id) {
        const isGlobal = source.userId === null;
        let granted = false;
        if (isGlobal && user.groupId !== null) {
          const access = ctx.dbh.db
            .select()
            .from(groupIptvAccess)
            .where(eq(groupIptvAccess.groupId, user.groupId))
            .get();
          granted =
            access !== undefined &&
            (access.allowAllSources === true ||
              parseStringArray(access.sourceIdsJson).includes(source.id));
        }
        if (!granted) throw new AppError('NOT_FOUND', 'Channel not found');
      }

      // Source proxies apply to IPTV preview and sync, not to channel recording.
      return runProbe(channel.url, null, undefined);
    }

    assertCustomProxyPermission(payload.customProxy, user.canUseProxy, allowPrivate);
    return runProbe(payload.url as string, payload.customProxy ?? null, payload.headers);
  });

  /* ---------------------------------------------------------------------- */
  /* Task groups                                                            */
  /* ---------------------------------------------------------------------- */

  fastify.get('/groups', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const rows = ctx.dbh.sqlite
      .prepare(
        `SELECT g.*, (
           SELECT COUNT(*) FROM tasks t WHERE t.group_id = g.id
         ) AS taskCount
           FROM task_groups g
          WHERE g.user_id = ?
       ORDER BY g.sort_order ASC, g.created_at ASC`,
      )
      .all(user.id) as Array<Record<string, unknown>>;
    return rows.map((row) =>
      toTaskGroup({
        id: String(row.id),
        userId: String(row.userId ?? row.user_id),
        name: String(row.name),
        description: (row.description as string | null) ?? null,
        color: (row.color as string | null) ?? null,
        sortOrder: Number(row.sortOrder ?? row.sort_order ?? 0),
        taskCount: Number(row.taskCount ?? 0),
        createdAt: String(row.createdAt ?? row.created_at),
        updatedAt: String(row.updatedAt ?? row.updated_at),
      }),
    );
  });

  fastify.post('/groups', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const parsed = CreateTaskGroupSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid group payload');
    }
    const payload = parsed.data;

    const duplicate = ctx.dbh.db
      .select()
      .from(taskGroups)
      .where(and(eq(taskGroups.userId, user.id), eq(taskGroups.name, payload.name)))
      .get();
    if (duplicate) throw new AppError('CONFLICT', 'A group with that name already exists');

    const id = newId();
    const createdAt = nowIso();
    ctx.dbh.db
      .insert(taskGroups)
      .values({
        id,
        userId: user.id,
        name: payload.name,
        description: payload.description ?? null,
        color: payload.color ?? null,
        sortOrder: payload.sortOrder ?? 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run();

    const row = ctx.dbh.db.select().from(taskGroups).where(eq(taskGroups.id, id)).get();
    if (!row) throw new AppError('INTERNAL_ERROR', 'Failed to create task group');
    return reply.code(201).send(toTaskGroup(row));
  });

  const loadOwnedGroup = (groupId: string, userId: string) => {
    const row = ctx.dbh.db
      .select()
      .from(taskGroups)
      .where(and(eq(taskGroups.id, groupId), eq(taskGroups.userId, userId)))
      .get();
    if (!row) throw new AppError('NOT_FOUND', 'Task group not found');
    return row;
  };

  fastify.put('/groups/:groupId', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const { groupId } = request.params as { groupId: string };
    loadOwnedGroup(groupId, user.id);

    const parsed = UpdateTaskGroupSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid group payload');
    }
    const patch = parsed.data;
    const updatedAt = nowIso();
    ctx.dbh.db
      .update(taskGroups)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.color !== undefined ? { color: patch.color } : {}),
        ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
        updatedAt,
      })
      .where(eq(taskGroups.id, groupId))
      .run();

    const row = ctx.dbh.db.select().from(taskGroups).where(eq(taskGroups.id, groupId)).get();
    if (!row) throw new AppError('NOT_FOUND', 'Task group not found');
    return reply.send(toTaskGroup(row));
  });

  fastify.post('/groups/:groupId/stop', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const { groupId } = request.params as { groupId: string };
    loadOwnedGroup(groupId, user.id);
    const stopped = await ctx.recorder.stopGroup(user.id, groupId);
    return { stopped };
  });

  fastify.delete('/groups/:groupId', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const { groupId } = request.params as { groupId: string };
    loadOwnedGroup(groupId, user.id);

    // Detach tasks first; deleting a group must never cascade into task loss.
    ctx.dbh.db.update(tasks).set({ groupId: null, updatedAt: nowIso() }).where(eq(tasks.groupId, groupId)).run();
    ctx.dbh.db.delete(taskGroups).where(eq(taskGroups.id, groupId)).run();
    return reply.code(204).send();
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/tasks/:id                                                     */
  /* ---------------------------------------------------------------------- */

  fastify.get('/:id', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    const row = ctx.dbh.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, user.id)))
      .get();
    if (!row) throw new AppError('NOT_FOUND', 'Task not found');
    return toTaskRecord(row);
  });

  /* ---------------------------------------------------------------------- */
  /* PATCH /api/tasks/:id                                                   */
  /* ---------------------------------------------------------------------- */

  fastify.patch('/:id', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    const row = ctx.dbh.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, user.id)))
      .get();
    if (!row) throw new AppError('NOT_FOUND', 'Task not found');

    if (row.status === 'running' || row.status === 'muxing') {
      throw new AppError('CONFLICT', 'A running task cannot be edited; stop it first');
    }
    if (row.status === 'completed') {
      throw new AppError('CONFLICT', 'A completed task cannot be edited');
    }

    const parsed = PatchTaskSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid patch payload');
    }
    const patch = parsed.data;

    if (patch.groupId) {
      const group = ctx.dbh.db
        .select()
        .from(taskGroups)
        .where(and(eq(taskGroups.id, patch.groupId), eq(taskGroups.userId, user.id)))
        .get();
      if (!group) throw new AppError('NOT_FOUND', 'Task group not found');
    }

    const mergedOptions =
      patch.options === undefined
        ? undefined
        : RecordingOptionsSchema.parse({
            ...(row.optionsJson ? (JSON.parse(row.optionsJson) as Record<string, unknown>) : {}),
            ...patch.options,
          });
    assertCustomProxyPermission(mergedOptions?.customProxy, user.canUseProxy, ctx.settings.get().iptvAllowPrivateProxy);

    // SSRF gate (layer 1) for edits: only a *changed* URL or proxy needs a fresh
    // check (the stored value was validated when the task was created), but the
    // effective pair is what gets validated so a patch cannot combine an old,
    // never-validated value with a new one.
    if (patch.url !== undefined || patch.options?.customProxy !== undefined) {
      await assertEgressAllowedAsync(
        {
          url: patch.url ?? row.url,
          customProxy: mergedOptions?.customProxy,
        },
        ctx,
      );
    }

    const updatedAt = nowIso();
    const result = ctx.dbh.db
      .update(tasks)
      .set({
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.groupId !== undefined ? { groupId: patch.groupId } : {}),
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.url !== undefined ? { url: patch.url } : {}),
        ...(mergedOptions !== undefined
          ? {
              optionsJson: JSON.stringify(mergedOptions),
              muxFormat: mergedOptions.muxFormat ?? row.muxFormat,
            }
          : {}),
        updatedAt,
      })
      .where(
        and(
          eq(tasks.id, id),
          eq(tasks.status, row.status),
          eq(tasks.url, row.url),
          eq(tasks.optionsJson, row.optionsJson),
        ),
      )
      .run();

    const updated = ctx.dbh.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!updated) throw new AppError('NOT_FOUND', 'Task not found');
    if (result.changes === 0) {
      throw new AppError('CONFLICT', 'Task changed while the edit was being validated; reload and try again');
    }
    ctx.hub.pushTaskUpdateById(id);
    return toTaskRecord(updated);
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/tasks/:id/stop                                               */
  /* ---------------------------------------------------------------------- */

  fastify.post('/:id/stop', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    const row = ctx.dbh.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, user.id)))
      .get();
    if (!row) throw new AppError('NOT_FOUND', 'Task not found');

    const wasActive = row.status === 'running' || row.status === 'muxing' || row.status === 'queued';
    await ctx.recorder.stopTask(id, 'user');
    ctx.audit.record({
      userId: user.id,
      username: user.username,
      action: 'task.cancelled',
      targetType: 'task',
      targetId: id,
      details: { wasActive, previousStatus: row.status },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
    });

    const updated = ctx.dbh.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!updated) throw new AppError('NOT_FOUND', 'Task not found');
    return toTaskRecord(updated);
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/tasks/:id/retry                                              */
  /* ---------------------------------------------------------------------- */

  fastify.post('/:id/retry', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    const row = ctx.dbh.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, user.id)))
      .get();
    if (!row) throw new AppError('NOT_FOUND', 'Task not found');

    if (deletingTasks.has(id)) throw new AppError('CONFLICT', 'Task deletion in progress');

    if (row.status === 'running' || row.status === 'muxing' || row.status === 'queued') {
      throw new AppError('CONFLICT', 'Task is already active; stop it before retrying');
    }

    const updatedAt = nowIso();
    ctx.dbh.db
      .update(tasks)
      .set({
        status: 'queued',
        progress: 0,
        isLive: false,
        downloadedBytes: 0,
        totalBytes: null,
        speedBytesPerSecond: null,
        errorCode: null,
        errorMessage: null,
        outputPath: null,
        startedAt: null,
        finishedAt: null,
        retryCount: Number(row.retryCount ?? 0) + 1,
        updatedAt,
      })
      .where(eq(tasks.id, id))
      .run();

    ctx.recorder.forgetLogs(id);
    ctx.recorder.schedule();
    ctx.hub.pushTaskUpdateById(id);

    const updated = ctx.dbh.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!updated) throw new AppError('NOT_FOUND', 'Task not found');
    return reply.code(200).send(toTaskRecord(updated));
  });

  /* ---------------------------------------------------------------------- */
  /* DELETE /api/tasks/:id                                                  */
  /* ---------------------------------------------------------------------- */

  fastify.delete('/:id', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    // `?deleteFiles=true` additionally removes the produced media file(s) and the
    // temporary segment tree. Without it, deleting a task only removes the task
    // record (the finished recording stays in the media library).
    const query = request.query as Record<string, unknown> | undefined;
    const deleteFiles = query?.deleteFiles === 'true' || query?.deleteFiles === '1';
    const row = ctx.dbh.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, user.id)))
      .get();
    if (!row) throw new AppError('NOT_FOUND', 'Task not found');

    if (deletingTasks.has(id)) throw new AppError('CONFLICT', 'Task deletion in progress');
    deletingTasks.add(id);
    try {
      // Cancel queued tasks as well: cleanup awaits filesystem I/O, during which
      // the queue could otherwise start a recorder in the directory being swept.
      if (row.status === 'running' || row.status === 'muxing' || row.status === 'queued') {
        await ctx.recorder.stopTask(id, deleteFiles ? 'delete' : 'user');
      }

      const scratch = await ctx.storage.removeDirectory(ctx.storage.userTaskTempPath(user.id, id));
      let removedBytes = 0;
      let mediaRecords = 0;
      if (deleteFiles) {
        if (!scratch.removed) throw new AppError('INTERNAL_ERROR', 'Could not remove recording segments');
        const output = await ctx.storage.removeDirectory(ctx.storage.userTaskDownloadPath(user.id, id));
        if (!output.removed) throw new AppError('INTERNAL_ERROR', 'Could not remove recording files');
        removedBytes = output.freedBytes;
      }

      ctx.dbh.db.transaction((tx) => {
        if (deleteFiles) {
          const ownedFiles = and(eq(mediaFiles.taskId, id), eq(mediaFiles.userId, user.id), eq(mediaFiles.isDeleted, false));
          const relatedFiles = tx.select({ id: mediaFiles.id }).from(mediaFiles).where(ownedFiles).all();
          for (const file of relatedFiles) ctx.tickets.revokeForFile(file.id);
          mediaRecords = tx.update(mediaFiles).set({ isDeleted: true, updatedAt: nowIso() })
            .where(ownedFiles).run().changes;
        }
        tx.delete(tasks).where(eq(tasks.id, id)).run();
      });
      ctx.recorder.forgetLogs(id);
      ctx.hub.dropTaskSubscriptions(id);
      if (deleteFiles) ctx.recorder.recalcUserUsage(user.id);

      ctx.audit.record({
        userId: user.id,
        username: user.username,
        action: 'task.deleted',
        targetType: 'task',
        targetId: id,
        details: { deleteFiles, removedBytes, mediaRecords },
        ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
      });
    } finally {
      deletingTasks.delete(id);
    }

    return reply.code(204).send();
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/tasks/:id/logs                                                */
  /* ---------------------------------------------------------------------- */

  fastify.get('/:id/logs', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    const parsed = LogQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const row = ctx.dbh.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, user.id)))
      .get();
    if (!row) throw new AppError('NOT_FOUND', 'Task not found');

    const lines = ctx.recorder.getLogLines(id, parsed.data.limit ?? 1000);
    return { taskId: id, status: row.status, lines };
  });

};

/** Merge batch-level shared options under per-item options. */
function mergeOptions(
  shared: Record<string, unknown> | undefined,
  perItem: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return { ...(shared ?? {}), ...(perItem ?? {}) };
}

/**
 * Layer 1 SSRF gate: validate the recording URL and any user-supplied proxy.
 *
 * `iptvAllowPrivateProxy` is the single admin switch meaning "private/LAN
 * recording and proxies are acceptable" (default `false`). It is read per request,
 * so a change applies to the next task without a restart.
 *
 * A policy violation becomes `SSRF_BLOCKED`; a resolver failure is *not* a policy
 * decision and is allowed through (the egress proxy re-checks at connect time).
 */
async function assertEgressAllowedAsync(
  target: { readonly url: string; readonly customProxy?: string | undefined },
  ctx: AppContext,
): Promise<void> {
  const allowPrivate = ctx.settings.get().iptvAllowPrivateProxy === true;
  try {
    await assertEgressAllowed(target, allowPrivate);
  } catch (error) {
    if (error instanceof SsrfError) {
      throw new AppError('SSRF_BLOCKED', error.reason, { target: error.target });
    }
    throw error;
  }
}

function maskUrlForAudit(_ctx: AppContext, url: string): string {
  try {
    const parsed = new URL(url);
    // Audit rows are visible to admins; never persist query strings (tokens live there).
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

export default taskRoutes;

/** Statuses that occupy a concurrency slot. */
export const TASK_ACTIVE_STATUSES = ['queued', 'running', 'muxing'] as const;
