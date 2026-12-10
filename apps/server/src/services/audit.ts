import type { AuditAction, AuditLog } from '@m3u8-studio/shared';

import type { DbHandle } from '../db/client.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';

/**
 * Append-only audit trail.
 *
 * Never store secrets here: `details` is exposed verbatim through
 * `GET /api/admin/audit-logs`, so callers must only pass non-sensitive context
 * (ids, counts, changed field names — never passwords, tokens or URLs with
 * credentials).
 */

export interface AuditEntry {
  readonly userId?: string | null;
  readonly username?: string | null;
  readonly action: AuditAction;
  readonly targetType?: string | null;
  readonly targetId?: string | null;
  readonly details?: Record<string, unknown> | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly success?: boolean;
}

interface AuditRow {
  id: string;
  userId: string | null;
  username: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detailsJson: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  success: number | boolean;
  createdAt: string;
}

export class AuditService {
  constructor(private readonly dbh: DbHandle) {}

  /** Record one event. Never throws — auditing must not break a request. */
  record(entry: AuditEntry): void {
    try {
      this.dbh.sqlite
        .prepare(
          `INSERT INTO audit_logs
             (id, user_id, username, action, target_type, target_id, details_json,
              ip_address, user_agent, success, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId(),
          entry.userId ?? null,
          entry.username ?? null,
          entry.action,
          entry.targetType ?? null,
          entry.targetId ?? null,
          entry.details === undefined || entry.details === null ? null : JSON.stringify(entry.details),
          entry.ipAddress ?? null,
          entry.userAgent ?? null,
          entry.success === false ? 0 : 1,
          nowIso(),
        );
    } catch {
      /* intentionally swallowed: auditing is best-effort */
    }
  }

  list(query: {
    action?: string | undefined;
    userId?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  }): AuditLog[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (query.action) {
      conditions.push('action = ?');
      params.push(query.action);
    }
    if (query.userId) {
      conditions.push('user_id = ?');
      params.push(query.userId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(500, Math.max(1, query.limit ?? 100));
    const offset = Math.max(0, query.offset ?? 0);

    const rows = this.dbh.sqlite
      .prepare(
        `SELECT id, user_id AS userId, username, action, target_type AS targetType,
                target_id AS targetId, details_json AS detailsJson, ip_address AS ipAddress,
                user_agent AS userAgent, success, created_at AS createdAt
           FROM audit_logs
           ${where}
       ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as AuditRow[];

    return rows.map((row) => this.toAuditLog(row));
  }

  countAll(): number {
    const row = this.dbh.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_logs').get() as
      | { count: number }
      | undefined;
    return Number(row?.count ?? 0);
  }

  /** Trim the table so an unattended instance cannot grow it forever. */
  prune(maxRows = 20_000): number {
    const total = this.countAll();
    if (total <= maxRows) return 0;
    const excess = total - maxRows;
    const result = this.dbh.sqlite
      .prepare(
        `DELETE FROM audit_logs WHERE id IN (
           SELECT id FROM audit_logs ORDER BY created_at ASC, rowid ASC LIMIT ?
         )`,
      )
      .run(excess);
    return result.changes;
  }

  private toAuditLog(row: AuditRow): AuditLog {
    let details: Record<string, unknown> | null = null;
    if (row.detailsJson) {
      try {
        const parsed: unknown = JSON.parse(row.detailsJson);
        details =
          parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
      } catch {
        details = null;
      }
    }
    return {
      id: row.id,
      userId: row.userId,
      username: row.username,
      action: row.action as AuditLog['action'],
      targetType: row.targetType,
      targetId: row.targetId,
      details,
      ipAddress: row.ipAddress,
      userAgent: row.userAgent,
      success: row.success === true || Number(row.success) === 1,
      createdAt: row.createdAt,
    };
  }
}

/** Best-effort client IP extraction that tolerates proxies. */
export function clientIp(headers: Record<string, unknown>, fallback: string): string {
  const forwarded = headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const realIp = headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.length > 0) return realIp.slice(0, 64);
  return fallback.slice(0, 64);
}

export function clientUserAgent(headers: Record<string, unknown>): string | null {
  const ua = headers['user-agent'];
  return typeof ua === 'string' && ua.length > 0 ? ua.slice(0, 512) : null;
}
