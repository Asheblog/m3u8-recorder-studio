import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { and, eq, isNull, lt } from 'drizzle-orm';

import { newId, randomSecret } from '../lib/ids.js';
import { addSecondsIso, nowIso } from '../lib/time.js';
import { AppError } from '../lib/errors.js';
import type { DbHandle } from '../db/client.js';
import { refreshTokens, users } from '../db/schema.js';

/**
 * Access + refresh token issuing, verification and rotation.
 *
 * Design:
 * - **Access token**: short-lived (15 min) JWT, `HS256`, carries `sub` (user id),
 *   `usr` (username), `rol` (role) and `typ: 'access'`. Stateless: verified with
 *   `jwt.verify` (never `jwt.decode`) so the signature is always checked.
 * - **Refresh token**: long-lived (7 d) JWT, `typ: 'refresh'`, but *also* recorded
 *   in `refresh_tokens` as a SHA-256 hash. Rotation is enforced: refreshing burns
 *   the presented row and issues a new one in the same `family_id`. Presenting an
 *   already-rotated token is treated as theft and revokes the entire family.
 */

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface AccessTokenPayload {
  readonly sub: string;
  readonly usr: string;
  readonly rol: 'admin' | 'user';
  readonly typ: 'access';
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
}

export interface RefreshTokenPayload {
  readonly sub: string;
  readonly typ: 'refresh';
  readonly fam: string;
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
}

export interface TokenServiceOptions {
  readonly secret: string;
  readonly accessTtlSeconds?: number;
  readonly refreshTtlSeconds?: number;
}

export interface IssuedTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresIn: number;
  readonly refreshExpiresIn: number;
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export class TokenService {
  private readonly secret: string;
  readonly accessTtlSeconds: number;
  readonly refreshTtlSeconds: number;

  constructor(options: TokenServiceOptions) {
    if (!options.secret || options.secret.length < 16) {
      throw new Error('TokenService requires a secret of at least 16 characters');
    }
    this.secret = options.secret;
    this.accessTtlSeconds = options.accessTtlSeconds ?? ACCESS_TOKEN_TTL_SECONDS;
    this.refreshTtlSeconds = options.refreshTtlSeconds ?? REFRESH_TOKEN_TTL_SECONDS;
  }

  /* ---------------------------------------------------------------------- */
  /* Sign / verify                                                          */
  /* ---------------------------------------------------------------------- */

  signAccessToken(user: { id: string; username: string; role: 'admin' | 'user' }): string {
    const payload: Omit<AccessTokenPayload, 'iat' | 'exp'> = {
      sub: user.id,
      usr: user.username,
      rol: user.role,
      typ: 'access',
      jti: newId(),
    };
    return jwt.sign(payload, this.secret, {
      algorithm: 'HS256',
      expiresIn: this.accessTtlSeconds,
      issuer: 'm3u8-recorder-studio',
      audience: 'm3u8-recorder-studio-api',
    });
  }

  signRefreshToken(userId: string, familyId: string): string {
    const payload: Omit<RefreshTokenPayload, 'iat' | 'exp'> = {
      sub: userId,
      typ: 'refresh',
      fam: familyId,
      jti: newId(),
    };
    return jwt.sign(payload, this.secret, {
      algorithm: 'HS256',
      expiresIn: this.refreshTtlSeconds,
      issuer: 'm3u8-recorder-studio',
      audience: 'm3u8-recorder-studio-refresh',
    });
  }

  /**
   * Verify an access token.
   *
   * Always uses `jwt.verify` with an explicit algorithm allow-list, so an
   * attacker cannot swap in `alg: none` or an asymmetric algorithm confusion
   * (`HS256` with the public key).
   */
  verifyAccessToken(token: string): AccessTokenPayload {
    let decoded: unknown;
    try {
      decoded = jwt.verify(token, this.secret, {
        algorithms: ['HS256'],
        issuer: 'm3u8-recorder-studio',
        audience: 'm3u8-recorder-studio-api',
        clockTolerance: 5,
      });
    } catch (error) {
      const message =
        (error as { name?: string }).name === 'TokenExpiredError'
          ? 'Access token expired'
          : 'Invalid access token';
      throw new AppError('UNAUTHENTICATED', message);
    }

    const payload = decoded as Partial<AccessTokenPayload> | string;
    if (typeof payload === 'string' || payload === null) {
      throw new AppError('UNAUTHENTICATED', 'Invalid access token payload');
    }
    if (payload.typ !== 'access' || typeof payload.sub !== 'string') {
      throw new AppError('UNAUTHENTICATED', 'Invalid access token type');
    }
    if (payload.rol !== 'admin' && payload.rol !== 'user') {
      throw new AppError('UNAUTHENTICATED', 'Invalid access token role');
    }

    return {
      sub: payload.sub,
      usr: String(payload.usr ?? ''),
      rol: payload.rol,
      typ: 'access',
      iat: Number(payload.iat ?? 0),
      exp: Number(payload.exp ?? 0),
      jti: String(payload.jti ?? ''),
    };
  }

  /** Verify a refresh token (signature + type + audience). */
  verifyRefreshToken(token: string): RefreshTokenPayload {
    let decoded: unknown;
    try {
      decoded = jwt.verify(token, this.secret, {
        algorithms: ['HS256'],
        issuer: 'm3u8-recorder-studio',
        audience: 'm3u8-recorder-studio-refresh',
        clockTolerance: 5,
      });
    } catch {
      throw new AppError('INVALID_REFRESH_TOKEN', 'Invalid or expired refresh token');
    }

    const payload = decoded as Partial<RefreshTokenPayload> | string;
    if (typeof payload === 'string' || payload === null) {
      throw new AppError('INVALID_REFRESH_TOKEN', 'Invalid refresh token payload');
    }
    if (payload.typ !== 'refresh' || typeof payload.sub !== 'string' || typeof payload.fam !== 'string') {
      throw new AppError('INVALID_REFRESH_TOKEN', 'Invalid refresh token type');
    }
    return {
      sub: payload.sub,
      typ: 'refresh',
      fam: payload.fam,
      iat: Number(payload.iat ?? 0),
      exp: Number(payload.exp ?? 0),
      jti: String(payload.jti ?? ''),
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Issuing / rotation                                                     */
  /* ---------------------------------------------------------------------- */

  /** Issue a brand-new login session (new refresh family). */
  issueSession(
    dbh: DbHandle,
    user: { id: string; username: string; role: 'admin' | 'user' },
    meta: { userAgent?: string | null; ipAddress?: string | null } = {},
  ): IssuedTokens {
    const familyId = newId();
    return this.issueRotated(dbh, user, familyId, meta);
  }

  private issueRotated(
    dbh: DbHandle,
    user: { id: string; username: string; role: 'admin' | 'user' },
    familyId: string,
    meta: { userAgent?: string | null; ipAddress?: string | null },
  ): IssuedTokens {
    const accessToken = this.signAccessToken(user);
    const refreshToken = this.signRefreshToken(user.id, familyId);
    const tokenHash = hashToken(refreshToken);

    dbh.db
      .insert(refreshTokens)
      .values({
        id: newId(),
        userId: user.id,
        tokenHash,
        familyId,
        expiresAt: addSecondsIso(this.refreshTtlSeconds),
        userAgent: meta.userAgent ?? null,
        ipAddress: meta.ipAddress ?? null,
        createdAt: nowIso(),
      })
      .run();

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: this.accessTtlSeconds,
      refreshExpiresIn: this.refreshTtlSeconds,
    };
  }

  /**
   * Rotate a refresh token.
   *
   * Replay of an already-rotated token revokes the whole family — this is the
   * standard OAuth 2.1 refresh-token-reuse detection and it means a stolen token
   * can be used at most once before both parties are logged out.
   */
  rotate(
    dbh: DbHandle,
    presentedToken: string,
    meta: { userAgent?: string | null; ipAddress?: string | null } = {},
  ): IssuedTokens & { userId: string } {
    const payload = this.verifyRefreshToken(presentedToken);
    const tokenHash = hashToken(presentedToken);

    const row = dbh.db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .get();

    if (!row) {
      // Signed by us but unknown: revoked-and-purged, or a forged signature with
      // a valid-looking body. Both are treated as an attack on the family.
      this.revokeFamily(dbh, payload.fam);
      throw new AppError('INVALID_REFRESH_TOKEN', 'Refresh token is no longer valid');
    }

    if (row.revokedAt !== null) {
      // Reuse of a rotated token => assume theft and kill the whole family.
      this.revokeFamily(dbh, row.familyId);
      throw new AppError('INVALID_REFRESH_TOKEN', 'Refresh token was already used; session revoked');
    }

    if (Date.parse(row.expiresAt) <= Date.now()) {
      throw new AppError('INVALID_REFRESH_TOKEN', 'Refresh token expired');
    }

    const user = dbh.db.select().from(users).where(eq(users.id, row.userId)).get();
    if (!user) {
      this.revokeFamily(dbh, row.familyId);
      throw new AppError('INVALID_REFRESH_TOKEN', 'Account no longer exists');
    }
    if (!user.isActive || user.status !== 'approved') {
      this.revokeFamily(dbh, row.familyId);
      throw new AppError('ACCOUNT_DISABLED', 'Account is not active');
    }

    const issued = this.issueRotated(
      dbh,
      { id: user.id, username: user.username, role: user.role },
      row.familyId,
      meta,
    );

    dbh.db
      .update(refreshTokens)
      .set({ revokedAt: nowIso(), replacedByHash: hashToken(issued.refreshToken) })
      .where(eq(refreshTokens.id, row.id))
      .run();

    // Opportunistic housekeeping: drop rows that expired long ago.
    this.purgeExpired(dbh);

    return { ...issued, userId: user.id };
  }

  /** Revoke the single presented refresh token (logout on this device). */
  revokeToken(dbh: DbHandle, token: string): boolean {
    let payload: RefreshTokenPayload;
    try {
      payload = this.verifyRefreshToken(token);
    } catch {
      // Logout must be idempotent; an unparsable token simply means "nothing to do".
      return false;
    }
    const tokenHash = hashToken(token);
    const result = dbh.db
      .update(refreshTokens)
      .set({ revokedAt: nowIso() })
      .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt)))
      .run();
    if (result.changes === 0) {
      // Unknown hash: be conservative and drop the family.
      this.revokeFamily(dbh, payload.fam);
    }
    return true;
  }

  /** Revoke every refresh token of a user (password change, disable, delete). */
  revokeAllForUser(dbh: DbHandle, userId: string): number {
    const result = dbh.db
      .update(refreshTokens)
      .set({ revokedAt: nowIso() })
      .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)))
      .run();
    return result.changes;
  }

  revokeFamily(dbh: DbHandle, familyId: string): number {
    const result = dbh.db
      .update(refreshTokens)
      .set({ revokedAt: nowIso() })
      .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)))
      .run();
    return result.changes;
  }

  purgeExpired(dbh: DbHandle): number {
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const result = dbh.db.delete(refreshTokens).where(lt(refreshTokens.expiresAt, cutoff)).run();
    return result.changes;
  }
}

/** Cryptographically random refresh-token family/session identifier. */
export function newFamilyId(): string {
  return randomSecret(24);
}
