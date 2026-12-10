import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { and, eq, isNotNull, or } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateTaskGroupSchema,
  CreateTaskPresetSchema,
  UpdateTaskGroupSchema,
  UpdateTaskPresetSchema,
  type TaskGroup,
} from '@m3u8-studio/shared';

import type { AppContext } from '../context.js';
import { taskGroups, taskPresets, tasks } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { requireUser } from '../security/rbac.js';
import { toTaskGroup, toTaskPreset } from '../services/mappers.js';

/**
 * `/api/presets` — reusable recording option templates (system + per-user).
 * `/api/task-groups` — alias of the per-user task folder API under `/api/tasks/groups`.
 */

const presetRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (fastify, opts) => {
  const { ctx } = opts;

  fastify.get('/', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const rows = ctx.dbh.db
      .select()
      .from(taskPresets)
      .where(or(eq(taskPresets.isSystem, true), eq(taskPresets.userId, user.id)))
      .all();
    return rows
      .map(toTaskPreset)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name));
  });

  fastify.post('/', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const parsed = CreateTaskPresetSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid preset payload');
    }
    const payload = parsed.data;
    const id = newId();
    const createdAt = nowIso();

    ctx.dbh.db
      .insert(taskPresets)
      .values({
        id,
        userId: user.id,
        isSystem: false,
        name: payload.name,
        description: payload.description ?? null,
        nameTemplate: payload.nameTemplate ?? null,
        optionsJson: JSON.stringify(payload.options),
        sortOrder: payload.sortOrder ?? 100,
        createdAt,
        updatedAt: createdAt,
      })
      .run();

    const row = ctx.dbh.db.select().from(taskPresets).where(eq(taskPresets.id, id)).get();
    if (!row) throw new AppError('INTERNAL_ERROR', 'Failed to create preset');
    return reply.code(201).send(toTaskPreset(row));
  });

  const loadOwnedPreset = (presetId: string, userId: string) => {
    const row = ctx.dbh.db.select().from(taskPresets).where(eq(taskPresets.id, presetId)).get();
    if (!row) throw new AppError('NOT_FOUND', 'Preset not found');
    if (row.isSystem) {
      throw new AppError('FORBIDDEN', 'Built-in presets are read-only; duplicate it to customise');
    }
    if (row.userId !== userId) throw new AppError('NOT_FOUND', 'Preset not found');
    return row;
  };

  const updateHandler = async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    loadOwnedPreset(id, user.id);

    const parsed = UpdateTaskPresetSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid preset payload');
    }
    const patch = parsed.data;

    ctx.dbh.db
      .update(taskPresets)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.nameTemplate !== undefined ? { nameTemplate: patch.nameTemplate } : {}),
        ...(patch.options !== undefined ? { optionsJson: JSON.stringify(patch.options) } : {}),
        ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
        updatedAt: nowIso(),
      })
      .where(eq(taskPresets.id, id))
      .run();

    const row = ctx.dbh.db.select().from(taskPresets).where(eq(taskPresets.id, id)).get();
    if (!row) throw new AppError('NOT_FOUND', 'Preset not found');
    return toTaskPreset(row);
  };

  fastify.put('/:id', { preHandler: fastify.requireAuth }, updateHandler);
  fastify.patch('/:id', { preHandler: fastify.requireAuth }, updateHandler);

  fastify.delete('/:id', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    loadOwnedPreset(id, user.id);
    ctx.dbh.db.delete(taskPresets).where(eq(taskPresets.id, id)).run();
    return reply.code(204).send();
  });
};

/* -------------------------------------------------------------------------- */
/* /api/task-groups alias                                                    */
/* -------------------------------------------------------------------------- */

const AliasGroupSchema = CreateTaskGroupSchema;

export const taskGroupAliasRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (fastify, opts) => {
  const { ctx } = opts;

  fastify.addHook('preHandler', fastify.requireAuth);

  fastify.get('/', async (request) => {
    const user = requireUser(request);
    const rows = ctx.dbh.sqlite
      .prepare(
        `SELECT g.id, g.user_id AS userId, g.name, g.description, g.color,
                g.sort_order AS sortOrder, g.created_at AS createdAt, g.updated_at AS updatedAt,
                (SELECT COUNT(*) FROM tasks t WHERE t.group_id = g.id) AS taskCount
           FROM task_groups g WHERE g.user_id = ?
       ORDER BY g.sort_order ASC, g.created_at ASC`,
      )
      .all(user.id) as Array<Record<string, unknown>>;

    return rows.map((row) =>
      toTaskGroup({
        id: String(row.id),
        userId: String(row.userId),
        name: String(row.name),
        description: (row.description as string | null) ?? null,
        color: (row.color as string | null) ?? null,
        sortOrder: Number(row.sortOrder ?? 0),
        taskCount: Number(row.taskCount ?? 0),
        createdAt: String(row.createdAt),
        updatedAt: String(row.updatedAt),
      }),
    ) satisfies TaskGroup[];
  });

  fastify.post('/', async (request, reply) => {
    const user = requireUser(request);
    const parsed = AliasGroupSchema.safeParse(request.body);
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
    return reply.code(201).send(toTaskGroup({ ...row, taskCount: 0 }));
  });

  const updateAliasHandler = async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    const existing = ctx.dbh.db
      .select()
      .from(taskGroups)
      .where(and(eq(taskGroups.id, id), eq(taskGroups.userId, user.id)))
      .get();
    if (!existing) throw new AppError('NOT_FOUND', 'Task group not found');

    const parsed = UpdateTaskGroupSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid group payload');
    }
    const patch = parsed.data;
    ctx.dbh.db
      .update(taskGroups)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.color !== undefined ? { color: patch.color } : {}),
        ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
        updatedAt: nowIso(),
      })
      .where(eq(taskGroups.id, id))
      .run();
    const row = ctx.dbh.db.select().from(taskGroups).where(eq(taskGroups.id, id)).get();
    if (!row) throw new AppError('NOT_FOUND', 'Task group not found');
    return toTaskGroup(row);
  };

  fastify.put('/:id', updateAliasHandler);
  fastify.patch('/:id', updateAliasHandler);

  fastify.delete('/:id', async (request, reply) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    const existing = ctx.dbh.db
      .select()
      .from(taskGroups)
      .where(and(eq(taskGroups.id, id), eq(taskGroups.userId, user.id)))
      .get();
    if (!existing) throw new AppError('NOT_FOUND', 'Task group not found');

    ctx.dbh.db.update(tasks).set({ groupId: null, updatedAt: nowIso() }).where(eq(tasks.groupId, id)).run();
    ctx.dbh.db.delete(taskGroups).where(eq(taskGroups.id, id)).run();
    return reply.code(204).send();
  });

  fastify.post('/:id/stop', async (request) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    const existing = ctx.dbh.db
      .select()
      .from(taskGroups)
      .where(and(eq(taskGroups.id, id), eq(taskGroups.userId, user.id)))
      .get();
    if (!existing) throw new AppError('NOT_FOUND', 'Task group not found');
    const stopped = await ctx.recorder.stopGroup(user.id, id);
    return { stopped };
  });
};

export default presetRoutes;

/** Unused guards. */
void isNotNull;
void z;
