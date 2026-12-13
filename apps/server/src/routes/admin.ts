import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { and, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AdminCreateUserSchema,
  AdminUpdateUserSchema,
  CreateGroupSchema,
  CreateIptvSourceSchema,
  TaskStatusSchema,
  UpdateGroupIptvAccessSchema,
  UpdateGroupSchema,
  UpdateIptvSourceSchema,
  UpdateSystemSettingsSchema,
  UserRoleSchema,
  UserStatusSchema,
  formatBytes,
  type AuthUser,
  type AuditLog,
  type GroupIptvAccess,
  type IptvSource,
  type MediaFile,
  type SystemSettings,
  type TaskRecord,
  type UserGroup,
} from '@m3u8-studio/shared';

import type { AppContext } from '../context.js';
import {
  groupIptvAccess,
  iptvChannels,
  iptvSources,
  mediaFiles,
  tasks,
  userGroups,
  users,
} from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { requireAdminUser } from '../security/rbac.js';
import { clientIp, clientUserAgent } from '../services/audit.js';
import { ensureDefaultIptvSources, hashPassword } from '../services/bootstrap.js';
import { toAdminAuthUser, toMediaFile, toTaskRecord, toUserGroup } from '../services/mappers.js';
import { parseStringArray } from '../services/mappers.js';

/**
 * `/api/admin` — every route here is mounted behind `requireAdmin`.
 *
 * Two deliberate details:
 * - User rows are returned through an **explicit column projection** so
 *   `password_hash` can never be serialised, even if the table grows a new column.
 * - `GET /users` / `GET /groups` include a `X-Total-Count` header for pagination.
 */

const UsersQuerySchema = z
  .object({
    q: z.string().trim().max(200).optional(),
    status: UserStatusSchema.optional(),
    role: UserRoleSchema.optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();

const TasksQuerySchema = z
  .object({
    status: TaskStatusSchema.optional(),
    userId: z.string().trim().min(1).max(128).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();

const AuditQuerySchema = z
  .object({
    action: z.string().trim().max(64).optional(),
    userId: z.string().trim().max(128).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();

/** Explicit projection: `password_hash` is physically absent from this list. */
const USER_LIST_SQL = `
  SELECT u.id            AS id,
         u.username      AS username,
         u.role          AS role,
         u.status        AS status,
         u.email         AS email,
         u.group_id      AS groupId,
         g.name          AS groupName,
         u.storage_quota_bytes  AS storageQuotaBytes,
         u.storage_used_bytes   AS storageUsedBytes,
         u.is_active     AS isActive,
         u.last_login_at AS lastLoginAt,
         u.created_at    AS createdAt,
         u.updated_at    AS updatedAt
    FROM users u
    LEFT JOIN user_groups g ON g.id = u.group_id
`;

const adminRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (fastify, opts) => {
  const { ctx } = opts;

  // Every route in this plugin requires an administrator.
  fastify.addHook('preHandler', fastify.requireAdmin);

  const meta = (request: FastifyRequest) => ({
    ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
    userAgent: clientUserAgent(request.headers as Record<string, unknown>),
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/admin/stats                                                   */
  /* ---------------------------------------------------------------------- */

  fastify.get('/stats', async () => {
    const scalar = (sqlText: string): number => {
      const row = ctx.dbh.sqlite.prepare(sqlText).get() as { value: number } | undefined;
      return Number(row?.value ?? 0);
    };

    const storageRow = ctx.dbh.sqlite
      .prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS used FROM media_files WHERE is_deleted = 0`)
      .get() as { used: number } | undefined;

    const quotaRow = ctx.dbh.sqlite
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN u.storage_quota_bytes > 0 THEN u.storage_quota_bytes
                                  ELSE COALESCE(g.storage_quota_bytes, 0) END), 0) AS total
           FROM users u LEFT JOIN user_groups g ON g.id = u.group_id`,
      )
      .get() as { total: number } | undefined;

    return {
      totalUsers: scalar(`SELECT COUNT(*) AS value FROM users`),
      activeUsers: scalar(`SELECT COUNT(*) AS value FROM users WHERE is_active = 1 AND status = 'approved'`),
      pendingApprovals: scalar(`SELECT COUNT(*) AS value FROM users WHERE status = 'pending'`),
      totalTasks: scalar(`SELECT COUNT(*) AS value FROM tasks`),
      activeTasks: scalar(`SELECT COUNT(*) AS value FROM tasks WHERE status IN ('running','muxing')`),
      queuedTasks: scalar(`SELECT COUNT(*) AS value FROM tasks WHERE status = 'queued'`),
      completedTasks: scalar(`SELECT COUNT(*) AS value FROM tasks WHERE status = 'completed'`),
      failedTasks: scalar(`SELECT COUNT(*) AS value FROM tasks WHERE status = 'failed'`),
      totalStorageUsedBytes: Number(storageRow?.used ?? 0),
      totalStorageQuotaBytes: Number(quotaRow?.total ?? 0),
      iptvSourceCount: scalar(`SELECT COUNT(*) AS value FROM iptv_sources`),
      iptvChannelCount: scalar(`SELECT COUNT(*) AS value FROM iptv_channels`),
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: nowIso(),
    };
  });

  /* ---------------------------------------------------------------------- */
  /* Users                                                                  */
  /* ---------------------------------------------------------------------- */

  fastify.get('/users', async (request, reply) => {
    const parsed = UsersQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const { q, status, role, limit = 200, offset = 0 } = parsed.data;

    const conditions: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (q) {
      conditions.push('(LOWER(u.username) LIKE ? OR LOWER(COALESCE(u.email, \'\')) LIKE ?)');
      params.push(`%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`);
    }
    if (status) {
      conditions.push('u.status = ?');
      params.push(status);
    }
    if (role) {
      conditions.push('u.role = ?');
      params.push(role);
    }

    const rows = ctx.dbh.sqlite
      .prepare(
        `${USER_LIST_SQL} WHERE ${conditions.join(' AND ')}
         ORDER BY u.created_at ASC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Parameters<typeof toAdminAuthUser>[0][];

    const totalRow = ctx.dbh.sqlite
      .prepare(`SELECT COUNT(*) AS value FROM users u WHERE ${conditions.join(' AND ')}`)
      .get(...params) as { value: number } | undefined;

    reply.header('X-Total-Count', String(Number(totalRow?.value ?? rows.length)));
    return rows.map(toAdminAuthUser) satisfies AuthUser[];
  });

  fastify.get('/users/pending', async () => {
    const rows = ctx.dbh.sqlite
      .prepare(`${USER_LIST_SQL} WHERE u.status = 'pending' ORDER BY u.created_at ASC`)
      .all() as Parameters<typeof toAdminAuthUser>[0][];
    return rows.map(toAdminAuthUser) satisfies AuthUser[];
  });

  fastify.post('/users', async (request, reply) => {
    const admin = requireAdminUser(request);
    const parsed = AdminCreateUserSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid user payload');
    }
    const payload = parsed.data;

    const existing = ctx.dbh.db.select().from(users).where(eq(users.username, payload.username)).get();
    if (existing) throw new AppError('CONFLICT', 'That username is already taken');

    if (payload.groupId) {
      const group = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, payload.groupId)).get();
      if (!group) throw new AppError('NOT_FOUND', 'User group not found');
    }

    const passwordHash = await hashPassword(payload.password);
    const createdAt = nowIso();
    const userId = newId();

    ctx.dbh.db
      .insert(users)
      .values({
        id: userId,
        username: payload.username,
        passwordHash,
        role: payload.role,
        status: payload.status,
        email: payload.email ?? null,
        groupId: payload.groupId ?? null,
        storageQuotaBytes: payload.storageQuotaBytes ?? 0,
        storageUsedBytes: 0,
        isActive: true,
        createdAt,
        updatedAt: createdAt,
      })
      .run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'user.created',
      targetType: 'user',
      targetId: userId,
      details: { username: payload.username, role: payload.role, status: payload.status },
      ...meta(request),
    });

    const row = ctx.dbh.sqlite.prepare(`${USER_LIST_SQL} WHERE u.id = ?`).get(userId) as
      | Parameters<typeof toAdminAuthUser>[0]
      | undefined;
    if (!row) throw new AppError('INTERNAL_ERROR', 'Failed to read back the created user');
    return reply.code(201).send(toAdminAuthUser(row));
  });

  /** Resolve `:identifier` as a username *or* an id (the UI uses both). */
  const findUserRow = (identifier: string) => {
    const byId = ctx.dbh.sqlite
      .prepare(`${USER_LIST_SQL} WHERE u.id = ?`)
      .get(identifier) as Parameters<typeof toAdminAuthUser>[0] | undefined;
    if (byId) return byId;
    return ctx.dbh.sqlite
      .prepare(`${USER_LIST_SQL} WHERE u.username = ?`)
      .get(identifier) as Parameters<typeof toAdminAuthUser>[0] | undefined;
  };

  const updateUserHandler = async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { identifier } = request.params as { identifier: string };
    const target = findUserRow(identifier);
    if (!target) throw new AppError('NOT_FOUND', 'User not found');

    const parsed = AdminUpdateUserSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid user payload');
    }
    const patch = parsed.data;

    // Guard rails: an admin cannot lock themselves out of their own instance.
    if (target.id === admin.id) {
      if (patch.role !== undefined && patch.role !== 'admin') {
        throw new AppError('CONFLICT', 'You cannot demote your own administrator account');
      }
      if (patch.isActive === false) {
        throw new AppError('CONFLICT', 'You cannot disable your own administrator account');
      }
      if (patch.status !== undefined && patch.status !== 'approved') {
        throw new AppError('CONFLICT', 'You cannot change your own approval status');
      }
    }

    if (patch.groupId) {
      const group = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, patch.groupId)).get();
      if (!group) throw new AppError('NOT_FOUND', 'User group not found');
    }

    const updates: Record<string, unknown> = { updatedAt: nowIso() };
    if (patch.role !== undefined) updates.role = patch.role;
    if (patch.status !== undefined) updates.status = patch.status;
    if (patch.email !== undefined) updates.email = patch.email;
    if (patch.groupId !== undefined) updates.groupId = patch.groupId;
    if (patch.storageQuotaBytes !== undefined) updates.storageQuotaBytes = patch.storageQuotaBytes;
    if (patch.isActive !== undefined) updates.isActive = patch.isActive;
    if (patch.password !== undefined) updates.passwordHash = await hashPassword(patch.password);

    ctx.dbh.db.update(users).set(updates).where(eq(users.id, target.id)).run();

    // Any credential/permission change invalidates every existing session.
    if (
      patch.password !== undefined ||
      patch.isActive === false ||
      (patch.status !== undefined && patch.status !== 'approved')
    ) {
      ctx.tokens.revokeAllForUser(ctx.dbh, target.id);
      // Kill live recordings of a disabled account.
      if (patch.isActive === false || (patch.status !== undefined && patch.status !== 'approved')) {
        for (const entry of ctx.recorder.getRunningSnapshot()) {
          if (entry.userId === target.id) await ctx.recorder.stopTask(entry.taskId, 'admin');
        }
      }
    }

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'user.updated',
      targetType: 'user',
      targetId: target.id,
      details: { changed: Object.keys(patch) },
      ...meta(request),
    });

    const row = findUserRow(target.id);
    if (!row) throw new AppError('NOT_FOUND', 'User not found');
    return toAdminAuthUser(row);
  };

  fastify.put('/users/:identifier', updateUserHandler);
  fastify.patch('/users/:identifier', updateUserHandler);

  const approveHandler = async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { identifier } = request.params as { identifier: string };
    const target = findUserRow(identifier);
    if (!target) throw new AppError('NOT_FOUND', 'User not found');

    ctx.dbh.db
      .update(users)
      .set({ status: 'approved', isActive: true, updatedAt: nowIso() })
      .where(eq(users.id, target.id))
      .run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'user.approved',
      targetType: 'user',
      targetId: target.id,
      ...meta(request),
    });

    const row = findUserRow(target.id);
    if (!row) throw new AppError('NOT_FOUND', 'User not found');
    return toAdminAuthUser(row);
  };

  const rejectHandler = async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { identifier } = request.params as { identifier: string };
    const target = findUserRow(identifier);
    if (!target) throw new AppError('NOT_FOUND', 'User not found');
    if (target.id === admin.id) throw new AppError('CONFLICT', 'You cannot reject your own account');

    ctx.dbh.db
      .update(users)
      .set({ status: 'rejected', isActive: false, updatedAt: nowIso() })
      .where(eq(users.id, target.id))
      .run();
    ctx.tokens.revokeAllForUser(ctx.dbh, target.id);

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'user.rejected',
      targetType: 'user',
      targetId: target.id,
      ...meta(request),
    });

    const row = findUserRow(target.id);
    if (!row) throw new AppError('NOT_FOUND', 'User not found');
    return toAdminAuthUser(row);
  };

  fastify.post('/users/:identifier/approve', approveHandler);
  fastify.post('/users/:identifier/reject', rejectHandler);

  fastify.delete('/users/:identifier', async (request, reply) => {
    const admin = requireAdminUser(request);
    const { identifier } = request.params as { identifier: string };
    const target = findUserRow(identifier);
    if (!target) throw new AppError('NOT_FOUND', 'User not found');
    if (target.id === admin.id) throw new AppError('CONFLICT', 'You cannot delete your own account');

    // Last-admin protection.
    if (target.role === 'admin') {
      const otherAdmins = ctx.dbh.sqlite
        .prepare(`SELECT COUNT(*) AS value FROM users WHERE role = 'admin' AND id <> ?`)
        .get(target.id) as { value: number } | undefined;
      if (Number(otherAdmins?.value ?? 0) === 0) {
        throw new AppError('CONFLICT', 'The last administrator account cannot be deleted');
      }
    }

    for (const entry of ctx.recorder.getRunningSnapshot()) {
      if (entry.userId === target.id) await ctx.recorder.stopTask(entry.taskId, 'admin');
    }
    ctx.tokens.revokeAllForUser(ctx.dbh, target.id);

    // Remove the user's files from disk before the cascade deletes the rows.
    const files = ctx.dbh.db.select().from(mediaFiles).where(eq(mediaFiles.userId, target.id)).all();
    for (const file of files) {
      try {
        await ctx.storage.removeDirectory(ctx.storage.userTaskTempDir(target.id, file.taskId ?? 'orphan'));
      } catch {
        /* ignore */
      }
    }
    await ctx.storage.removeDirectory(ctx.storage.userDownloadRoot(target.id)).catch(() => undefined);

    ctx.dbh.db.delete(users).where(eq(users.id, target.id)).run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'user.deleted',
      targetType: 'user',
      targetId: target.id,
      details: { username: target.username },
      ...meta(request),
    });

    return reply.code(204).send();
  });

  /* ---------------------------------------------------------------------- */
  /* Groups                                                                 */
  /* ---------------------------------------------------------------------- */

  fastify.get('/groups', async () => {
    const rows = ctx.dbh.sqlite
      .prepare(
        `SELECT g.*, (SELECT COUNT(*) FROM users u WHERE u.group_id = g.id) AS memberCount
           FROM user_groups g ORDER BY g.is_default DESC, g.created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) =>
      toUserGroup({
        id: String(row.id),
        name: String(row.name),
        description: (row.description as string | null) ?? null,
        storageQuotaBytes: Number(row.storage_quota_bytes ?? row.storageQuotaBytes ?? 0),
        maxConcurrentTasks: Number(row.max_concurrent_tasks ?? row.maxConcurrentTasks ?? 2),
        defaultSpeedLimitKbps:
          row.default_speed_limit_kbps === null || row.default_speed_limit_kbps === undefined
            ? null
            : Number(row.default_speed_limit_kbps),
        canUseIptv: Number(row.can_use_iptv ?? 0) === 1,
        canUseProxy: Number(row.can_use_proxy ?? 0) === 1,
        isDefault: Number(row.is_default ?? 0) === 1,
        memberCount: Number(row.memberCount ?? 0),
        createdAt: String(row.created_at ?? row.createdAt),
        updatedAt: String(row.updated_at ?? row.updatedAt),
      }),
    ) satisfies UserGroup[];
  });

  fastify.post('/groups', async (request, reply) => {
    const admin = requireAdminUser(request);
    const parsed = CreateGroupSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid group payload');
    }
    const payload = parsed.data;

    const duplicate = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.name, payload.name)).get();
    if (duplicate) throw new AppError('CONFLICT', 'A group with that name already exists');

    const id = newId();
    const createdAt = nowIso();

    if (payload.isDefault) {
      // Only one group may be the default landing group.
      ctx.dbh.sqlite.prepare(`UPDATE user_groups SET is_default = 0`).run();
    }

    ctx.dbh.db
      .insert(userGroups)
      .values({
        id,
        name: payload.name,
        description: payload.description ?? null,
        storageQuotaBytes: payload.storageQuotaBytes,
        maxConcurrentTasks: payload.maxConcurrentTasks,
        defaultSpeedLimitKbps: payload.defaultSpeedLimitKbps ?? null,
        canUseIptv: payload.canUseIptv,
        canUseProxy: payload.canUseProxy,
        isDefault: payload.isDefault,
        createdAt,
        updatedAt: createdAt,
      })
      .run();

    ctx.dbh.db
      .insert(groupIptvAccess)
      .values({
        groupId: id,
        allowAllSources: payload.canUseIptv,
        sourceIdsJson: '[]',
        speedLimitKbps: null,
        createdAt,
        updatedAt: createdAt,
      })
      .run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'group.created',
      targetType: 'group',
      targetId: id,
      details: { name: payload.name },
      ...meta(request),
    });

    const row = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (!row) throw new AppError('INTERNAL_ERROR', 'Failed to create group');
    return reply.code(201).send(toUserGroup({ ...row, memberCount: 0 }));
  });

  fastify.put('/groups/:id', async (request) => {
    const admin = requireAdminUser(request);
    const { id } = request.params as { id: string };
    const existing = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (!existing) throw new AppError('NOT_FOUND', 'Group not found');

    const parsed = UpdateGroupSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid group payload');
    }
    const patch = parsed.data;

    if (patch.isDefault === true) {
      ctx.dbh.sqlite.prepare(`UPDATE user_groups SET is_default = 0 WHERE id <> ?`).run(id);
    }

    ctx.dbh.db
      .update(userGroups)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.storageQuotaBytes !== undefined ? { storageQuotaBytes: patch.storageQuotaBytes } : {}),
        ...(patch.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: patch.maxConcurrentTasks } : {}),
        ...(patch.defaultSpeedLimitKbps !== undefined
          ? { defaultSpeedLimitKbps: patch.defaultSpeedLimitKbps }
          : {}),
        ...(patch.canUseIptv !== undefined ? { canUseIptv: patch.canUseIptv } : {}),
        ...(patch.canUseProxy !== undefined ? { canUseProxy: patch.canUseProxy } : {}),
        ...(patch.isDefault !== undefined ? { isDefault: patch.isDefault } : {}),
        updatedAt: nowIso(),
      })
      .where(eq(userGroups.id, id))
      .run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'group.updated',
      targetType: 'group',
      targetId: id,
      details: { changed: Object.keys(patch) },
      ...meta(request),
    });

    const row = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (!row) throw new AppError('NOT_FOUND', 'Group not found');
    const memberRow = ctx.dbh.sqlite
      .prepare(`SELECT COUNT(*) AS value FROM users WHERE group_id = ?`)
      .get(id) as { value: number } | undefined;
    return toUserGroup({ ...row, memberCount: Number(memberRow?.value ?? 0) });
  });

  fastify.patch('/groups/:id', async (request) => {
    // PATCH behaves like PUT for the group resource (the UI sends both).
    const handler = fastify.put;
    void handler;
    const admin = requireAdminUser(request);
    const { id } = request.params as { id: string };
    const existing = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (!existing) throw new AppError('NOT_FOUND', 'Group not found');

    const parsed = UpdateGroupSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid group payload');
    }
    const patch = parsed.data;

    ctx.dbh.db
      .update(userGroups)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.storageQuotaBytes !== undefined ? { storageQuotaBytes: patch.storageQuotaBytes } : {}),
        ...(patch.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: patch.maxConcurrentTasks } : {}),
        ...(patch.defaultSpeedLimitKbps !== undefined
          ? { defaultSpeedLimitKbps: patch.defaultSpeedLimitKbps }
          : {}),
        ...(patch.canUseIptv !== undefined ? { canUseIptv: patch.canUseIptv } : {}),
        ...(patch.canUseProxy !== undefined ? { canUseProxy: patch.canUseProxy } : {}),
        ...(patch.isDefault !== undefined ? { isDefault: patch.isDefault } : {}),
        updatedAt: nowIso(),
      })
      .where(eq(userGroups.id, id))
      .run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'group.updated',
      targetType: 'group',
      targetId: id,
      details: { changed: Object.keys(patch) },
      ...meta(request),
    });

    const row = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (!row) throw new AppError('NOT_FOUND', 'Group not found');
    return toUserGroup({ ...row, memberCount: 0 });
  });

  fastify.delete('/groups/:id', async (request, reply) => {
    const admin = requireAdminUser(request);
    const { id } = request.params as { id: string };
    const existing = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (!existing) throw new AppError('NOT_FOUND', 'Group not found');

    const remaining = ctx.dbh.sqlite
      .prepare(`SELECT COUNT(*) AS value FROM user_groups WHERE id <> ?`)
      .get(id) as { value: number } | undefined;
    if (Number(remaining?.value ?? 0) === 0) {
      throw new AppError('CONFLICT', 'The last user group cannot be deleted');
    }

    // Detach members (the FK is ON DELETE SET NULL, but be explicit).
    ctx.dbh.sqlite.prepare(`UPDATE users SET group_id = NULL, updated_at = ? WHERE group_id = ?`).run(nowIso(), id);
    ctx.dbh.db.delete(userGroups).where(eq(userGroups.id, id)).run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'group.deleted',
      targetType: 'group',
      targetId: id,
      details: { name: existing.name },
      ...meta(request),
    });
    return reply.code(204).send();
  });

  /* ---------------------------------------------------------------------- */
  /* Group IPTV access                                                      */
  /* ---------------------------------------------------------------------- */

  const toAccess = (groupId: string, groupName: string | null): GroupIptvAccess => {
    const row = ctx.dbh.db.select().from(groupIptvAccess).where(eq(groupIptvAccess.groupId, groupId)).get();
    return {
      groupId,
      groupName,
      allowAllSources: row?.allowAllSources === true,
      sourceIds: row ? parseStringArray(row.sourceIdsJson) : [],
      speedLimitKbps:
        row?.speedLimitKbps === null || row?.speedLimitKbps === undefined ? null : Number(row.speedLimitKbps),
      createdAt: row ? new Date(row.createdAt).toISOString() : undefined,
      updatedAt: row ? new Date(row.updatedAt).toISOString() : undefined,
    };
  };

  fastify.get('/groups/:id/iptv-access', async (request) => {
    const { id } = request.params as { id: string };
    const group = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (!group) throw new AppError('NOT_FOUND', 'Group not found');
    return toAccess(id, group.name);
  });

  fastify.put('/groups/:id/iptv-access', async (request) => {
    const admin = requireAdminUser(request);
    const { id } = request.params as { id: string };
    const group = ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (!group) throw new AppError('NOT_FOUND', 'Group not found');

    const parsed = UpdateGroupIptvAccessSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid access payload');
    }
    const payload = parsed.data;

    const existing = ctx.dbh.db.select().from(groupIptvAccess).where(eq(groupIptvAccess.groupId, id)).get();
    const updatedAt = nowIso();
    if (existing) {
      ctx.dbh.db
        .update(groupIptvAccess)
        .set({
          allowAllSources: payload.allowAllSources,
          sourceIdsJson: JSON.stringify(payload.sourceIds),
          speedLimitKbps: payload.speedLimitKbps ?? null,
          updatedAt,
        })
        .where(eq(groupIptvAccess.groupId, id))
        .run();
    } else {
      ctx.dbh.db
        .insert(groupIptvAccess)
        .values({
          groupId: id,
          allowAllSources: payload.allowAllSources,
          sourceIdsJson: JSON.stringify(payload.sourceIds),
          speedLimitKbps: payload.speedLimitKbps ?? null,
          createdAt: updatedAt,
          updatedAt,
        })
        .run();
    }

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'iptv.access_updated',
      targetType: 'group',
      targetId: id,
      details: { allowAllSources: payload.allowAllSources, sourceCount: payload.sourceIds.length },
      ...meta(request),
    });

    return toAccess(id, group.name);
  });

  /* ---------------------------------------------------------------------- */
  /* Tasks (global view)                                                    */
  /* ---------------------------------------------------------------------- */

  fastify.get('/tasks', async (request, reply) => {
    const parsed = TasksQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const { status, userId, limit = 200, offset = 0 } = parsed.data;

    const conditions = [];
    if (status) conditions.push(eq(tasks.status, status));
    if (userId) conditions.push(eq(tasks.userId, userId));

    const rows = ctx.dbh.db
      .select()
      .from(tasks)
      .where(conditions.length > 0 ? and(...conditions) : sql`1 = 1`)
      .orderBy(sql`created_at DESC`)
      .limit(limit)
      .offset(offset)
      .all();

    const totalRow = ctx.dbh.db
      .select({ count: sql<number>`COUNT(*)` })
      .from(tasks)
      .where(conditions.length > 0 ? and(...conditions) : sql`1 = 1`)
      .get();

    reply.header('X-Total-Count', String(Number(totalRow?.count ?? rows.length)));
    return rows.map(toTaskRecord) satisfies TaskRecord[];
  });

  fastify.post('/tasks/:id/stop', async (request) => {
    const admin = requireAdminUser(request);
    const { id } = request.params as { id: string };
    const row = ctx.dbh.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!row) throw new AppError('NOT_FOUND', 'Task not found');

    await ctx.recorder.stopTask(id, 'admin');
    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'task.cancelled',
      targetType: 'task',
      targetId: id,
      details: { byAdmin: true, ownerId: row.userId },
      ...meta(request),
    });

    const updated = ctx.dbh.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!updated) throw new AppError('NOT_FOUND', 'Task not found');
    return toTaskRecord(updated);
  });

  /* ---------------------------------------------------------------------- */
  /* Settings                                                               */
  /* ---------------------------------------------------------------------- */

  fastify.get('/settings', async () => ctx.settings.get() satisfies SystemSettings);

  const updateSettingsHandler = async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const parsed = UpdateSystemSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid settings payload');
    }
    const updated = ctx.settings.update(parsed.data);
    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'setting.updated',
      targetType: 'setting',
      targetId: 'default',
      details: { changed: Object.keys(parsed.data) },
      ...meta(request),
    });
    return updated satisfies SystemSettings;
  };

  fastify.put('/settings', updateSettingsHandler);
  fastify.patch('/settings', updateSettingsHandler);

  /* ---------------------------------------------------------------------- */
  /* IPTV sources                                                           */
  /* ---------------------------------------------------------------------- */

  fastify.get('/iptv-sources', async () => {
    const rows = ctx.dbh.db.select().from(iptvSources).all();
    // One aggregate query feeds "已排除 N" for every row in the table.
    const disabledRows = ctx.dbh.sqlite
      .prepare(
        `SELECT source_id AS sourceId, COUNT(*) AS disabled
           FROM iptv_channels
          WHERE is_enabled = 0
          GROUP BY source_id`,
      )
      .all() as Array<{ sourceId: string; disabled: number }>;
    const disabled = new Map(disabledRows.map((row) => [row.sourceId, Number(row.disabled ?? 0)]));
    return rows.map((row) =>
      adminSourceMapper(row, disabled.get(row.id) ?? 0),
    ) satisfies IptvSource[];
  });

  /**
   * Import the built-in subscriptions shipped with this build.
   *
   * Idempotent by URL, so an operator can press it on an existing deployment
   * without creating duplicates — and can re-add one they removed earlier.
   */
  fastify.post('/iptv-sources/seed-defaults', async (request) => {
    const admin = requireAdminUser(request);
    const result = ensureDefaultIptvSources(ctx.dbh);
    ctx.audit.record({
      userId: admin.id,
      action: 'iptv.source_created',
      targetType: 'iptv_source',
      targetId: null,
      details: { added: result.added },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
    });
    return { added: result.added, sources: result.sources.map(adminSourceMapper) };
  });

  fastify.post('/iptv-sources', async (request, reply) => {
    const admin = requireAdminUser(request);
    const parsed = CreateIptvSourceSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid source payload');
    }
    const payload = parsed.data;
    const id = newId();
    const createdAt = nowIso();

    ctx.dbh.db
      .insert(iptvSources)
      .values({
        id,
        userId: null, // admin-created sources are global
        name: payload.name,
        description: payload.description ?? null,
        type: payload.type,
        url: payload.url ?? null,
        username: payload.username ?? null,
        password: payload.password ?? null,
        customProxy: payload.customProxy ?? null,
        channelCount: 0,
        isEnabled: payload.isEnabled,
        syncIntervalMinutes: payload.syncIntervalMinutes,
        syncStatus: 'idle',
        createdAt,
        updatedAt: createdAt,
      })
      .run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'iptv.source_created',
      targetType: 'iptv_source',
      targetId: id,
      details: { name: payload.name, type: payload.type },
      ...meta(request),
    });

    const row = ctx.dbh.db.select().from(iptvSources).where(eq(iptvSources.id, id)).get();
    if (!row) throw new AppError('INTERNAL_ERROR', 'Failed to create IPTV source');
    return reply.code(201).send(adminSourceMapper(row));
  });

  const updateIptvSourceHandler = async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { id } = request.params as { id: string };
    const existing = ctx.dbh.db.select().from(iptvSources).where(eq(iptvSources.id, id)).get();
    if (!existing) throw new AppError('NOT_FOUND', 'IPTV source not found');

    const parsed = UpdateIptvSourceSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid source payload');
    }
    const patch = parsed.data;

    ctx.dbh.db
      .update(iptvSources)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.url !== undefined ? { url: patch.url } : {}),
        ...(patch.username !== undefined ? { username: patch.username } : {}),
        ...(patch.password !== undefined ? { password: patch.password } : {}),
        ...(patch.customProxy !== undefined ? { customProxy: patch.customProxy } : {}),
        ...(patch.isEnabled !== undefined ? { isEnabled: patch.isEnabled } : {}),
        ...(patch.syncIntervalMinutes !== undefined ? { syncIntervalMinutes: patch.syncIntervalMinutes } : {}),
        updatedAt: nowIso(),
      })
      .where(eq(iptvSources.id, id))
      .run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'iptv.source_updated',
      targetType: 'iptv_source',
      targetId: id,
      details: { changed: Object.keys(patch) },
      ...meta(request),
    });

    const row = ctx.dbh.db.select().from(iptvSources).where(eq(iptvSources.id, id)).get();
    if (!row) throw new AppError('NOT_FOUND', 'IPTV source not found');
    return adminSourceMapper(row);
  };

  fastify.put('/iptv-sources/:id', updateIptvSourceHandler);
  fastify.patch('/iptv-sources/:id', updateIptvSourceHandler);

  fastify.delete('/iptv-sources/:id', async (request, reply) => {
    const admin = requireAdminUser(request);
    const { id } = request.params as { id: string };
    const existing = ctx.dbh.db.select().from(iptvSources).where(eq(iptvSources.id, id)).get();
    if (!existing) throw new AppError('NOT_FOUND', 'IPTV source not found');

    ctx.dbh.db.delete(iptvSources).where(eq(iptvSources.id, id)).run();

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'iptv.source_deleted',
      targetType: 'iptv_source',
      targetId: id,
      details: { name: existing.name },
      ...meta(request),
    });
    return reply.code(204).send();
  });

  /* ---------------------------------------------------------------------- */
  /* Audit log                                                              */
  /* ---------------------------------------------------------------------- */

  const auditHandler = async (request: FastifyRequest, reply: { header: (k: string, v: string) => void }) => {
    const parsed = AuditQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const rows = ctx.audit.list(parsed.data);
    reply.header('X-Total-Count', String(ctx.audit.countAll()));
    return rows satisfies AuditLog[];
  };

  fastify.get('/audit-logs', auditHandler);
  fastify.get('/audit', auditHandler);

  /* ---------------------------------------------------------------------- */
  /* Global files (all users) + temp dir inspection                          */
  /* ---------------------------------------------------------------------- */

  const AdminFilesQuerySchema = z
    .object({
      q: z.string().trim().max(200).optional(),
      userId: z.string().trim().min(1).max(128).optional(),
      extension: z.string().trim().max(16).optional(),
      sort: z.enum(['newest', 'oldest', 'largest', 'smallest', 'name']).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      offset: z.coerce.number().int().min(0).optional(),
    })
    .strict();

  fastify.get('/files', async (request, reply) => {
    const parsed = AdminFilesQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const { q, userId, extension, sort = 'newest', limit = 200, offset = 0 } = parsed.data;

    const conditions = [eq(mediaFiles.isDeleted, false)];
    if (userId) conditions.push(eq(mediaFiles.userId, userId));
    if (extension) {
      conditions.push(eq(mediaFiles.extension, extension.replace(/^\./, '').toLowerCase()));
    }
    if (q) conditions.push(sql`LOWER(${mediaFiles.name}) LIKE ${`%${q.toLowerCase()}%`}`);

    const orderBy =
      sort === 'oldest'
        ? sql`created_at ASC`
        : sort === 'largest'
          ? sql`size_bytes DESC`
          : sort === 'smallest'
            ? sql`size_bytes ASC`
            : sort === 'name'
              ? sql`name ASC`
              : sql`created_at DESC`;

    const rows = ctx.dbh.db
      .select()
      .from(mediaFiles)
      .where(and(...conditions))
      .orderBy(orderBy, mediaFiles.id)
      .limit(limit)
      .offset(offset)
      .all();

    const totalRow = ctx.dbh.db
      .select({ count: sql<number>`COUNT(*)` })
      .from(mediaFiles)
      .where(and(...conditions))
      .get();

    const usernames = new Map<string, string>();
    for (const row of rows) {
      if (usernames.has(row.userId)) continue;
      const owner = ctx.dbh.db.select().from(users).where(eq(users.id, row.userId)).get();
      usernames.set(row.userId, owner?.username ?? row.userId);
    }

    reply.header('X-Total-Count', String(Number(totalRow?.count ?? rows.length)));
    return rows.map((row) => ({
      ...toMediaFile(row),
      username: usernames.get(row.userId) ?? null,
    })) satisfies Array<MediaFile & { username: string | null }>;
  });

  fastify.delete('/files/:id', async (request, reply) => {
    const admin = requireAdminUser(request);
    const { id } = request.params as { id: string };
    const file = ctx.dbh.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.id, id), eq(mediaFiles.isDeleted, false)))
      .get();
    if (!file) throw new AppError('NOT_FOUND', 'File not found');

    const absolutePath = ctx.storage.resolveMediaFile(file);
    await fsp.rm(absolutePath, { force: true });
    ctx.tickets.revokeForFile(file.id);
    await fsp.rmdir(path.dirname(absolutePath)).catch(() => undefined);

    ctx.dbh.db
      .update(mediaFiles)
      .set({ isDeleted: true, updatedAt: nowIso() })
      .where(eq(mediaFiles.id, file.id))
      .run();
    ctx.recorder.recalcUserUsage(file.userId);

    ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'file.deleted',
      targetType: 'file',
      targetId: file.id,
      details: { name: file.name, sizeBytes: Number(file.sizeBytes), viaAdmin: true },
      ...meta(request),
    });

    return reply.code(204).send();
  });

  fastify.get('/temp-dirs', async () => {
    const entries = await ctx.storage.listTempDirs(new Set(ctx.recorder.activeTaskIds()));
    const usernames = new Map<string, string>();
    const enrich = entries.map((entry) => {
      if (!usernames.has(entry.userId)) {
        const owner = ctx.dbh.db.select().from(users).where(eq(users.id, entry.userId)).get();
        usernames.set(entry.userId, owner?.username ?? entry.userId);
      }
      const task = ctx.dbh.db.select().from(tasks).where(eq(tasks.id, entry.taskId)).get();
      return {
        ...entry,
        username: usernames.get(entry.userId) ?? null,
        taskTitle: task?.title ?? null,
        taskStatus: task?.status ?? null,
      };
    });
    enrich.sort((a, b) => b.sizeBytes - a.sizeBytes);
    return enrich;
  });

  fastify.delete('/temp-dirs/:userId/:taskId', async (request) => {
    const admin = requireAdminUser(request);
    const { userId, taskId } = request.params as { userId: string; taskId: string };
    const result = await ctx.storage.removeTempDir(
      userId,
      taskId,
      (id) => ctx.recorder.isRunning(id),
    );
    if (result.active) {
      throw new AppError('CONFLICT', 'This temp directory belongs to an active task');
    }
    if (result.removed) ctx.audit.record({
      userId: admin.id,
      username: admin.username,
      action: 'file.deleted',
      targetType: 'temp_dir',
      targetId: `${userId}/${taskId}`,
      details: { freedBytes: result.freedBytes, viaAdmin: true },
      ...meta(request),
    });
    return { freedBytes: result.freedBytes, removed: result.removed };
  });

  /* ---------------------------------------------------------------------- */
  /* Maintenance                                                            */
  /* ---------------------------------------------------------------------- */

  fastify.post('/maintenance/cleanup', async () => {
    const removed = await ctx.storage.cleanTemp((id) => ctx.recorder.isRunning(id));
    const prunedAudit = ctx.audit.prune();
    const prunedTickets = ctx.tickets.prune();
    return {
      freedBytes: removed.freedBytes,
      removedDirs: removed.removedDirs,
      prunedAuditRows: prunedAudit,
      prunedTickets,
      storageReport: formatBytes(removed.freedBytes),
    };
  });
};

/* -------------------------------------------------------------------------- */
/* Mappers                                                                    */
/* -------------------------------------------------------------------------- */

function adminSourceMapper(
  row: typeof iptvSources.$inferSelect,
  disabledChannelCount = 0,
): IptvSource {
  return {
    id: row.id,
    userId: row.userId ?? null,
    name: row.name,
    description: row.description ?? null,
    type: row.type,
    url: row.url ?? null,
    customProxy: row.customProxy ?? null,
    channelCount: Number(row.channelCount ?? 0),
    disabledChannelCount,
    isEnabled: row.isEnabled === true,
    syncIntervalMinutes: Number(row.syncIntervalMinutes ?? 0),
    syncStatus: row.syncStatus,
    lastSyncedAt: row.lastSyncedAt ? new Date(row.lastSyncedAt).toISOString() : null,
    lastSyncError: row.lastSyncError ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export default adminRoutes;

/** Unused import guards. */
void ne;
void iptvChannels;
