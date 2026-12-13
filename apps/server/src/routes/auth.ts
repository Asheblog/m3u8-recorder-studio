import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  LoginRequestSchema,
  PasswordSchema,
  RegisterRequestSchema,
  type AuthTokensResponse,
  type AuthUser,
  type StorageQuota,
} from '@m3u8-studio/shared';

import type { AppContext } from '../context.js';
import { users, userGroups } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { hashPassword, verifyPassword } from '../services/bootstrap.js';
import { clientIp, clientUserAgent } from '../services/audit.js';
import { toAuthUser } from '../services/mappers.js';
import { requireUser } from '../security/rbac.js';

/**
 * `/api/auth` — login, registration, refresh rotation, logout, identity.
 *
 * Notable decisions:
 * - Login is rate limited per IP (`@fastify/rate-limit`) to make credential
 *   stuffing impractical.
 * - Login failures are indistinguishable (same code/message) for "unknown user"
 *   and "wrong password", and the bcrypt comparison runs even for unknown users
 *   so response timing does not reveal account existence.
 * - The refresh token is returned in the body *and* set as an HttpOnly cookie. The
 *   body copy is what a native/mobile client uses; the cookie keeps the web SPA's
 *   refresh token out of JavaScript reach.
 */

const REFRESH_COOKIE = 'm3u8_refresh';

const authRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (fastify, opts) => {
  const { ctx } = opts;

  const refreshCookieOptions = (maxAgeSeconds: number) => ({
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: ctx.env.isProduction,
    path: '/api/auth',
    maxAge: maxAgeSeconds,
  });

  const setRefreshCookie = (reply: FastifyReply, token: string, maxAgeSeconds: number): void => {
    reply.setCookie(REFRESH_COOKIE, token, refreshCookieOptions(maxAgeSeconds));
  };

  const clearRefreshCookie = (reply: FastifyReply): void => {
    reply.clearCookie(REFRESH_COOKIE, { path: '/api/auth' });
  };

  const requestMeta = (request: FastifyRequest) => ({
    userAgent: clientUserAgent(request.headers as Record<string, unknown>),
    ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
  });

  const buildTokensResponse = (issued: {
    accessToken: string;
    refreshToken: string;
    tokenType: 'Bearer';
    expiresIn: number;
  }, user: AuthUser): AuthTokensResponse => ({
    accessToken: issued.accessToken,
    refreshToken: issued.refreshToken,
    tokenType: 'Bearer',
    expiresIn: issued.expiresIn,
    user,
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/auth/login                                                   */
  /* ---------------------------------------------------------------------- */

  fastify.post(
    '/login',
    {
      config: {
        // 10 attempts / 5 min / IP in production. Relaxed under test because the
        // integration suite logs in dozens of times from 127.0.0.1; the limiter's
        // own behaviour is asserted in a dedicated test.
        rateLimit: ctx.env.isTest
          ? { max: 10_000, timeWindow: '5 minutes' }
          : { max: 10, timeWindow: '5 minutes' },
      },
    },
    async (request, reply) => {
      const parsed = LoginRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid login payload');
      }
      const { username, password } = parsed.data;
      const meta = requestMeta(request);

      const account = ctx.dbh.db.select().from(users).where(eq(users.username, username)).get();

      // Always run a bcrypt comparison so timing does not disclose account existence.
      const dummyHash = '$2a$12$0000000000000000000000000000000000000000000000000000';
      const passwordMatches = await verifyPassword(password, account?.passwordHash ?? dummyHash);
      // The account may have changed while bcrypt was running. Issue a session
      // only for the credential that was verified, using the current account state.
      const row =
        account && passwordMatches
          ? ctx.dbh.db
              .select()
              .from(users)
              .where(and(eq(users.id, account.id), eq(users.passwordHash, account.passwordHash)))
              .get()
          : undefined;

      if (!row) {
        ctx.audit.record({
          userId: account?.id ?? null,
          username,
          action: 'user.login_failed',
          targetType: 'user',
          targetId: account?.id ?? null,
          details: { reason: account ? 'bad_password' : 'unknown_user' },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          success: false,
        });
        throw new AppError('INVALID_CREDENTIALS', 'Incorrect username or password');
      }

      if (!row.isActive) {
        ctx.audit.record({
          userId: row.id,
          username: row.username,
          action: 'user.login_failed',
          details: { reason: 'disabled' },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          success: false,
        });
        throw new AppError('ACCOUNT_DISABLED', 'This account has been disabled by an administrator');
      }
      if (row.status === 'pending') {
        throw new AppError('ACCOUNT_PENDING', 'This account is awaiting administrator approval');
      }
      if (row.status === 'rejected') {
        throw new AppError('ACCOUNT_REJECTED', 'This account registration was rejected');
      }

      const issued = ctx.tokens.issueSession(
        ctx.dbh,
        { id: row.id, username: row.username, role: row.role },
        meta,
      );

      const updatedAt = nowIso();
      ctx.dbh.db
        .update(users)
        .set({ lastLoginAt: updatedAt, updatedAt })
        .where(eq(users.id, row.id))
        .run();

      const group = row.groupId
        ? ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, row.groupId)).get()
        : undefined;

      const authUser = toAuthUser({
        id: row.id,
        username: row.username,
        role: row.role,
        status: row.status,
        isActive: row.isActive,
        email: row.email,
        groupId: row.groupId,
        groupName: group?.name ?? null,
        storageQuotaBytes: Number(row.storageQuotaBytes),
        storageUsedBytes: Number(row.storageUsedBytes),
        maxConcurrentTasks: Number(group?.maxConcurrentTasks ?? 2),
        groupSpeedLimitKbps: group?.defaultSpeedLimitKbps ?? null,
        canUseIptv: group?.canUseIptv ?? false,
        canUseProxy: group?.canUseProxy ?? false,
        createdAt: row.createdAt,
        updatedAt,
        lastLoginAt: updatedAt,
      });

      setRefreshCookie(reply, issued.refreshToken, ctx.tokens.refreshTtlSeconds);

      ctx.audit.record({
        userId: row.id,
        username: row.username,
        action: 'user.login',
        targetType: 'user',
        targetId: row.id,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      return reply.code(200).send(buildTokensResponse(issued, authUser));
    },
  );

  /* ---------------------------------------------------------------------- */
  /* POST /api/auth/register                                                */
  /* ---------------------------------------------------------------------- */

  fastify.post(
    '/register',
    {
      config: { rateLimit: ctx.env.isTest ? { max: 10_000 } : { max: 5, timeWindow: '15 minutes' } },
    },
    async (request, reply) => {
      const parsed = RegisterRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid registration payload');
      }
      const { username, password, email } = parsed.data;
      const settings = ctx.settings.get();

      if (settings.iptvEnabled === false && parsed.data.inviteCode !== undefined) {
        // Invite codes are not implemented; reject rather than silently ignoring.
        throw new AppError('VALIDATION_FAILED', 'inviteCode is not supported on this instance');
      }

      const existing = ctx.dbh.db.select().from(users).where(eq(users.username, username)).get();
      if (existing) {
        throw new AppError('CONFLICT', 'That username is already taken');
      }

      const requiresApproval = settings.registrationRequiresApproval;
      const passwordHash = await hashPassword(password);
      const createdAt = nowIso();

      const defaultGroup = ctx.dbh.db
        .select()
        .from(userGroups)
        .where(eq(userGroups.isDefault, true))
        .all()
        .find((group) => !group.name.includes('管理'))
        ?? ctx.dbh.db.select().from(userGroups).where(eq(userGroups.name, '标准用户组')).get();

      const userId = newId();
      ctx.dbh.db
        .insert(users)
        .values({
          id: userId,
          username,
          passwordHash,
          role: 'user',
          status: requiresApproval ? 'pending' : 'approved',
          email: email ?? null,
          groupId: defaultGroup?.id ?? null,
          storageQuotaBytes: defaultGroup ? Number(defaultGroup.storageQuotaBytes) : 0,
          storageUsedBytes: 0,
          isActive: true,
          createdAt,
          updatedAt: createdAt,
        })
        .run();

      const meta = requestMeta(request);
      ctx.audit.record({
        userId,
        username,
        action: 'user.register',
        targetType: 'user',
        targetId: userId,
        details: { requiresApproval },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      const created = ctx.dbh.db.select().from(users).where(eq(users.id, userId)).get();
      if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to create account');

      const authUser = toAuthUser({
        id: created.id,
        username: created.username,
        role: created.role,
        status: created.status,
        isActive: created.isActive,
        email: created.email,
        groupId: created.groupId,
        groupName: defaultGroup?.name ?? null,
        storageQuotaBytes: Number(created.storageQuotaBytes),
        storageUsedBytes: Number(created.storageUsedBytes),
        maxConcurrentTasks: Number(defaultGroup?.maxConcurrentTasks ?? 2),
        groupSpeedLimitKbps: defaultGroup?.defaultSpeedLimitKbps ?? null,
        canUseIptv: defaultGroup?.canUseIptv ?? false,
        canUseProxy: defaultGroup?.canUseProxy ?? false,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
        lastLoginAt: null,
      });

      if (requiresApproval) {
        return reply.code(201).send({ user: authUser, pending: true });
      }

      const issued = ctx.tokens.issueSession(
        ctx.dbh,
        { id: created.id, username: created.username, role: created.role },
        meta,
      );
      setRefreshCookie(reply, issued.refreshToken, ctx.tokens.refreshTtlSeconds);
      return reply.code(201).send(buildTokensResponse(issued, authUser));
    },
  );

  /* ---------------------------------------------------------------------- */
  /* POST /api/auth/refresh                                                 */
  /* ---------------------------------------------------------------------- */

  fastify.post('/refresh', async (request, reply) => {
    const body = (request.body ?? {}) as { refreshToken?: unknown };
    const cookieToken = request.cookies?.[REFRESH_COOKIE];
    const presented =
      typeof body.refreshToken === 'string' && body.refreshToken.length > 0
        ? body.refreshToken
        : typeof cookieToken === 'string' && cookieToken.length > 0
          ? cookieToken
          : null;

    if (presented === null) {
      clearRefreshCookie(reply);
      throw new AppError('INVALID_REFRESH_TOKEN', 'No refresh token supplied');
    }

    let rotated: ReturnType<typeof ctx.tokens.rotate>;
    try {
      rotated = ctx.tokens.rotate(ctx.dbh, presented, requestMeta(request));
    } catch (error) {
      clearRefreshCookie(reply);
      throw error;
    }

    const row = ctx.dbh.db.select().from(users).where(eq(users.id, rotated.userId)).get();
    if (!row) {
      clearRefreshCookie(reply);
      throw new AppError('INVALID_REFRESH_TOKEN', 'Account no longer exists');
    }
    const group = row.groupId
      ? ctx.dbh.db.select().from(userGroups).where(eq(userGroups.id, row.groupId)).get()
      : undefined;

    const authUser = toAuthUser({
      id: row.id,
      username: row.username,
      role: row.role,
      status: row.status,
      isActive: row.isActive,
      email: row.email,
      groupId: row.groupId,
      groupName: group?.name ?? null,
      storageQuotaBytes: Number(row.storageQuotaBytes),
      storageUsedBytes: Number(row.storageUsedBytes),
      maxConcurrentTasks: Number(group?.maxConcurrentTasks ?? 2),
      groupSpeedLimitKbps: group?.defaultSpeedLimitKbps ?? null,
      canUseIptv: group?.canUseIptv ?? false,
      canUseProxy: group?.canUseProxy ?? false,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastLoginAt: row.lastLoginAt,
    });

    setRefreshCookie(reply, rotated.refreshToken, ctx.tokens.refreshTtlSeconds);
    return reply.code(200).send(buildTokensResponse(rotated, authUser));
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/auth/logout                                                  */
  /* ---------------------------------------------------------------------- */

  fastify.post('/logout', async (request, reply) => {
    const body = (request.body ?? {}) as { refreshToken?: unknown };
    const cookieToken = request.cookies?.[REFRESH_COOKIE];
    const presented =
      typeof body.refreshToken === 'string' && body.refreshToken.length > 0
        ? body.refreshToken
        : typeof cookieToken === 'string' && cookieToken.length > 0
          ? cookieToken
          : null;

    if (presented !== null) {
      ctx.tokens.revokeToken(ctx.dbh, presented);
    }
    clearRefreshCookie(reply);

    if (request.authUser) {
      ctx.audit.record({
        userId: request.authUser.id,
        username: request.authUser.username,
        action: 'user.logout',
        targetType: 'user',
        targetId: request.authUser.id,
        ...requestMeta(request),
      });
    }
    return reply.code(204).send();
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/auth/me                                                       */
  /* ---------------------------------------------------------------------- */

  fastify.get('/me', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    return toAuthUser(user);
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/auth/quota                                                    */
  /* ---------------------------------------------------------------------- */

  fastify.get('/quota', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const usedBytes = await ctx.recorder.usageBytes(user.id);
    const quotaBytes = ctx.recorder.effectiveQuotaBytes(user.id);
    const unlimited = quotaBytes <= 0;
    const liveTasks = ctx.dbh.sqlite
      .prepare(`SELECT COUNT(*) AS count FROM tasks WHERE user_id = ? AND status IN ('running','muxing')`)
      .get(user.id) as { count: number } | undefined;

    const body: StorageQuota = {
      userId: user.id,
      usedBytes,
      quotaBytes: unlimited ? null : quotaBytes,
      availableBytes: unlimited ? null : Math.max(0, quotaBytes - usedBytes),
      usedRatio: unlimited ? null : Math.min(Number.MAX_SAFE_INTEGER, usedBytes / quotaBytes),
      unlimited,
      maxConcurrentTasks: user.maxConcurrentTasks,
      activeTaskCount: Number(liveTasks?.count ?? 0),
    };
    return body;
  });

  /** Small helper endpoint used by the admin UI to validate a session cheaply. */
  fastify.get('/session', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    return { valid: true as const, userId: user.id, role: user.role };
  });

  /** Delete every refresh token of the current user (log out all devices). */
  fastify.post('/logout-all', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const revoked = ctx.tokens.revokeAllForUser(ctx.dbh, user.id);
    clearRefreshCookie(reply);
    return reply.code(200).send({ revoked });
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/auth/change-password (self-service)                          */
  /* ---------------------------------------------------------------------- */

  const ChangePasswordSchema = z
    .object({
      currentPassword: z.string().min(1).max(128),
      newPassword: PasswordSchema.refine(
        (password) => Buffer.byteLength(password, 'utf8') <= 72,
        '新密码不能超过 72 个 UTF-8 字节',
      ),
    })
    .strict();

  fastify.post(
    '/change-password',
    {
      preHandler: fastify.requireAuth,
      config: {
        rateLimit: { max: ctx.env.isTest ? 10_000 : 10, timeWindow: '5 minutes' },
      },
    },
    async (request, reply) => {
      const user = requireUser(request);
      const parsed = ChangePasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid payload');
      }
      const { currentPassword, newPassword } = parsed.data;

      const row = ctx.dbh.db.select().from(users).where(eq(users.id, user.id)).get();
      if (!row) throw new AppError('NOT_FOUND', 'Account no longer exists');

      const matches = await verifyPassword(currentPassword, row.passwordHash);
      if (!matches) {
        throw new AppError('FORBIDDEN', '当前密码不正确');
      }

      const passwordHash = await hashPassword(newPassword);
      ctx.dbh.sqlite.transaction(() => {
        const result = ctx.dbh.db
          .update(users)
          .set({ passwordHash, updatedAt: nowIso() })
          .where(and(
            eq(users.id, user.id),
            eq(users.passwordHash, row.passwordHash),
            eq(users.isActive, true),
            eq(users.status, 'approved'),
          ))
          .run();
        if (result.changes === 0) {
          throw new AppError('CONFLICT', '账户状态或密码已变化，请重新登录后再试');
        }
        ctx.tokens.revokeAllForUser(ctx.dbh, user.id);
      })();
      clearRefreshCookie(reply);

      ctx.audit.record({
        userId: user.id,
        username: user.username,
        action: 'user.updated',
        targetType: 'user',
        targetId: user.id,
        details: { selfPasswordChange: true },
        ...requestMeta(request),
      });

      return reply.code(200).send({ ok: true as const });
    },
  );
};

export default authRoutes;

/** Re-exported so tests can assert the cookie name. */
export const REFRESH_COOKIE_NAME = REFRESH_COOKIE;
