import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { eq } from 'drizzle-orm';

import { AppError } from '../lib/errors.js';
import type { DbHandle } from '../db/client.js';
import { userGroups, users } from '../db/schema.js';
import type { TokenService } from './jwt.js';

/**
 * Role based access control.
 *
 * `requireAuth` is the *only* way an authenticated identity enters a request:
 * it validates the bearer token signature, then re-reads the account from SQLite
 * so a disabled/rejected/pending account loses access immediately (a JWT is
 * stateless — trusting its claims alone would let a banned user keep working for
 * the remaining 15 minutes).
 */

export interface AuthenticatedUser {
  readonly id: string;
  readonly username: string;
  readonly role: 'admin' | 'user';
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly isActive: boolean;
  readonly email: string | null;
  readonly groupId: string | null;
  readonly groupName: string | null;
  readonly storageQuotaBytes: number;
  readonly storageUsedBytes: number;
  readonly maxConcurrentTasks: number;
  readonly groupSpeedLimitKbps: number | null;
  readonly canUseIptv: boolean;
  readonly canUseProxy: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastLoginAt: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by `requireAuth`; `null` on public routes. */
    authUser: AuthenticatedUser | null;
    /** Raw bearer token of the current request, when present. */
    authToken: string | null;
  }
  interface FastifyInstance {
    requireAuth: preHandlerHookHandler;
    requireAdmin: preHandlerHookHandler;
    /** Optional auth: populates `authUser` when a valid token is present. */
    optionalAuth: preHandlerHookHandler;
  }
}

export interface RbacDeps {
  readonly dbh: DbHandle;
  readonly tokens: TokenService;
  /** Default per-user concurrency when neither group nor settings define one. */
  readonly defaultMaxConcurrentTasks: () => number;
}

interface UserWithGroupRow {
  id: string;
  username: string;
  role: 'admin' | 'user';
  status: 'pending' | 'approved' | 'rejected';
  isActive: boolean;
  email: string | null;
  groupId: string | null;
  storageQuotaBytes: number;
  storageUsedBytes: number;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
  groupName: string | null;
  groupMaxConcurrentTasks: number | null;
  groupSpeedLimitKbps: number | null;
  groupCanUseIptv: boolean | null;
  groupCanUseProxy: boolean | null;
}

export function loadUser(dbh: DbHandle, userId: string): AuthenticatedUser | null {
  const row = dbh.sqlite
    .prepare(
      `SELECT u.id, u.username, u.role, u.status, u.is_active AS isActive, u.email,
              u.group_id AS groupId, u.storage_quota_bytes AS storageQuotaBytes,
              u.storage_used_bytes AS storageUsedBytes, u.created_at AS createdAt,
              u.updated_at AS updatedAt, u.last_login_at AS lastLoginAt,
              g.name AS groupName,
              g.max_concurrent_tasks AS groupMaxConcurrentTasks,
              g.default_speed_limit_kbps AS groupSpeedLimitKbps,
              g.can_use_iptv AS groupCanUseIptv,
              g.can_use_proxy AS groupCanUseProxy
         FROM users u
    LEFT JOIN user_groups g ON g.id = u.group_id
        WHERE u.id = ?`,
    )
    .get(userId) as UserWithGroupRow | undefined;

  if (!row) return null;

  return {
    id: row.id,
    username: row.username,
    role: row.role,
    status: row.status,
    isActive: row.isActive === true || Number(row.isActive) === 1,
    email: row.email,
    groupId: row.groupId,
    groupName: row.groupName,
    storageQuotaBytes: Number(row.storageQuotaBytes ?? 0),
    storageUsedBytes: Number(row.storageUsedBytes ?? 0),
    maxConcurrentTasks: Number(row.groupMaxConcurrentTasks ?? 0) || 2,
    groupSpeedLimitKbps:
      row.groupSpeedLimitKbps === null || row.groupSpeedLimitKbps === undefined
        ? null
        : Number(row.groupSpeedLimitKbps),
    canUseIptv: row.groupCanUseIptv === true || Number(row.groupCanUseIptv) === 1,
    canUseProxy: row.groupCanUseProxy === true || Number(row.groupCanUseProxy) === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastLoginAt: row.lastLoginAt,
  };
}

/** Extract a bearer token from `Authorization` or the `access_token` cookie. */
export function extractBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.length > 0) {
    const [scheme, ...rest] = header.split(' ');
    const value = rest.join(' ').trim();
    if (scheme && scheme.toLowerCase() === 'bearer' && value.length > 0) {
      return value;
    }
    return null;
  }
  // Cookie fallback is *not* used for the access token: access tokens live in
  // memory on the client. The refresh token cookie is read explicitly by
  // `/api/auth/refresh` and `/api/auth/logout` only.
  return null;
}

export function buildRbac(deps: RbacDeps): {
  requireAuth: preHandlerHookHandler;
  requireAdmin: preHandlerHookHandler;
  optionalAuth: preHandlerHookHandler;
  loadUserById: (userId: string) => AuthenticatedUser | null;
} {
  const { dbh, tokens } = deps;

  const authenticate = (request: FastifyRequest): AuthenticatedUser => {
    const token = extractBearerToken(request);
    if (!token) {
      throw new AppError('UNAUTHENTICATED', 'Missing Authorization: Bearer <token> header');
    }
    request.authToken = token;

    const payload = tokens.verifyAccessToken(token);
    const account = loadUser(dbh, payload.sub);
    if (!account) {
      throw new AppError('UNAUTHENTICATED', 'Account no longer exists');
    }
    if (!account.isActive) {
      throw new AppError('ACCOUNT_DISABLED', 'Account has been disabled by an administrator');
    }
    if (account.status === 'pending') {
      throw new AppError('ACCOUNT_PENDING', 'Account is awaiting administrator approval');
    }
    if (account.status === 'rejected') {
      throw new AppError('ACCOUNT_REJECTED', 'Account registration was rejected');
    }
    return account;
  };

  const requireAuth: preHandlerHookHandler = async (request, _reply) => {
    request.authUser = authenticate(request);
  };

  const requireAdmin: preHandlerHookHandler = async (request, _reply) => {
    const account = request.authUser ?? authenticate(request);
    request.authUser = account;
    if (account.role !== 'admin') {
      throw new AppError('FORBIDDEN', 'Administrator privileges are required');
    }
  };

  const optionalAuth: preHandlerHookHandler = async (request, _reply) => {
    if (!request.headers.authorization) {
      request.authUser = null;
      return;
    }
    try {
      request.authUser = authenticate(request);
    } catch {
      request.authUser = null;
    }
  };

  return {
    requireAuth,
    requireAdmin,
    optionalAuth,
    loadUserById: (userId: string) => loadUser(dbh, userId),
  };
}

/** Assert an authenticated user is present (typed narrowing helper). */
export function requireUser(request: FastifyRequest): AuthenticatedUser {
  const user = request.authUser;
  if (!user) {
    throw new AppError('UNAUTHENTICATED', 'Authentication required');
  }
  return user;
}

/** Assert the caller is an admin. */
export function requireAdminUser(request: FastifyRequest): AuthenticatedUser {
  const user = requireUser(request);
  if (user.role !== 'admin') {
    throw new AppError('FORBIDDEN', 'Administrator privileges are required');
  }
  return user;
}

/** Never let a password hash leave the process. */
export function publicUserProjection(): Record<string, unknown> {
  return {
    id: users.id,
    username: users.username,
    role: users.role,
    status: users.status,
    email: users.email,
    groupId: users.groupId,
    storageQuotaBytes: users.storageQuotaBytes,
    storageUsedBytes: users.storageUsedBytes,
    isActive: users.isActive,
    lastLoginAt: users.lastLoginAt,
    createdAt: users.createdAt,
    updatedAt: users.updatedAt,
  };
}

/** Helper kept for symmetry with the schema module (group lookup by id). */
export function findGroupRow(dbh: DbHandle, groupId: string) {
  return dbh.db.select().from(userGroups).where(eq(userGroups.id, groupId)).get();
}

/** `reply.code(...).send(...)` sugar used by routes. */
export function sendError(reply: FastifyReply, error: AppError): FastifyReply {
  return reply.code(error.statusCode).send(error.toBody());
}
