import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { MediaFile, StorageUsage } from '@m3u8-studio/shared';

import type { AppContext } from '../context.js';
import { mediaFiles } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { nowIso } from '../lib/time.js';
import { requireUser } from '../security/rbac.js';
import { toMediaFile } from '../services/mappers.js';
import { mimeTypeFor, sanitizeStoredFileName } from '../services/storage.js';
import { clientIp } from '../services/audit.js';

/**
 * `/api/files` — the media library plus the **only** way to read a file.
 *
 * There is intentionally no `@fastify/static` mount for the downloads directory:
 * the storage tree is neither guessable nor reachable, so the sole read path is
 * `POST /:id/ticket` -> `GET /download/:ticket`, which enforces ownership, expiry
 * and optional rate limiting, and supports HTTP Range for video scrubbing.
 */

const ListQuerySchema = z
  .object({
    q: z.string().trim().max(200).optional(),
    extension: z.string().trim().max(16).optional(),
    // Accept both the canonical enum (`newest`/`oldest`/…) and the UI's
    // `{sort, order}` pair (`createdAt`/`size`/`name` + `asc`/`desc`).
    sort: z
      .enum(['newest', 'oldest', 'largest', 'smallest', 'name', 'createdAt', 'size', 'updatedAt'])
      .optional(),
    order: z.enum(['asc', 'desc']).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();

const DownloadQuerySchema = z
  .object({
    inline: z.union([z.literal('1'), z.literal('0'), z.literal('true'), z.literal('false')]).optional(),
  })
  .passthrough();

const fileRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (fastify, opts) => {
  const { ctx } = opts;

  /* ---------------------------------------------------------------------- */
  /* GET /api/files                                                         */
  /* ---------------------------------------------------------------------- */

  fastify.get('/', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const parsed = ListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const { q, extension, sort = 'newest', order, limit = 200, offset = 0 } = parsed.data;

    const conditions = [eq(mediaFiles.userId, user.id), eq(mediaFiles.isDeleted, false)];
    if (q) conditions.push(sql`LOWER(${mediaFiles.name}) LIKE ${`%${q.toLowerCase()}%`}`);
    if (extension) conditions.push(eq(mediaFiles.extension, extension.replace(/^\./, '').toLowerCase()));

    // Normalise the two accepted sort dialects into one SQL order-by.
    let orderBy = sql`created_at DESC`;
    if (sort === 'oldest') {
      orderBy = sql`created_at ASC`;
    } else if (sort === 'largest') {
      orderBy = sql`size_bytes DESC`;
    } else if (sort === 'smallest') {
      orderBy = sql`size_bytes ASC`;
    } else if (sort === 'name') {
      orderBy = order === 'desc' ? sql`name DESC` : sql`name ASC`;
    } else if (sort === 'createdAt') {
      orderBy = order === 'asc' ? sql`created_at ASC` : sql`created_at DESC`;
    } else if (sort === 'updatedAt') {
      orderBy = order === 'asc' ? sql`updated_at ASC` : sql`updated_at DESC`;
    } else if (sort === 'size') {
      orderBy = order === 'asc' ? sql`size_bytes ASC` : sql`size_bytes DESC`;
    } else {
      // `newest` (default)
      orderBy = sql`created_at DESC`;
    }

    const rows = ctx.dbh.db
      .select()
      .from(mediaFiles)
      .where(and(...conditions))
      .orderBy(orderBy)
      .limit(limit)
      .offset(offset)
      .all();

    const totalRow = ctx.dbh.db
      .select({ count: sql<number>`COUNT(*)` })
      .from(mediaFiles)
      .where(and(...conditions))
      .get();

    reply.header('X-Total-Count', String(Number(totalRow?.count ?? rows.length)));
    return rows.map(toMediaFile) satisfies MediaFile[];
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/files/storage (+ /usage alias)                                */
  /* ---------------------------------------------------------------------- */

  const storageHandler = async (request: FastifyRequest) => {
    const user = requireUser(request);
    const usedRow = ctx.dbh.sqlite
      .prepare(
        `SELECT COALESCE(SUM(size_bytes), 0) AS total, COUNT(*) AS count
           FROM media_files WHERE user_id = ? AND is_deleted = 0`,
      )
      .get(user.id) as { total: number; count: number } | undefined;

    const usedBytes = Number(usedRow?.total ?? 0);
    const quotaBytes = ctx.recorder.effectiveQuotaBytes(user.id);
    const unlimited = quotaBytes <= 0;
    const temporaryBytes = await ctx.storage.directorySize(ctx.storage.userTempRoot(user.id));

    const body: StorageUsage = {
      userId: user.id,
      usedBytes,
      quotaBytes: unlimited ? null : quotaBytes,
      availableBytes: unlimited ? null : Math.max(0, quotaBytes - usedBytes),
      fileCount: Number(usedRow?.count ?? 0),
      temporaryBytes,
      unlimited,
      updatedAt: nowIso(),
    };
    return body;
  };

  fastify.get('/storage', { preHandler: fastify.requireAuth }, storageHandler);
  fastify.get('/usage', { preHandler: fastify.requireAuth }, storageHandler);

  /* ---------------------------------------------------------------------- */
  /* POST /api/files/:id/ticket                                             */
  /* ---------------------------------------------------------------------- */

  fastify.post('/:id/ticket', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };

    // Absolute origin: honour the reverse-proxy headers 1Panel/nginx send.
    const forwardedProto = request.headers['x-forwarded-proto'];
    const proto =
      (typeof forwardedProto === 'string' ? forwardedProto.split(',')[0]?.trim() : undefined) ||
      request.protocol ||
      'http';
    const forwardedHost = request.headers['x-forwarded-host'];
    const host =
      (typeof forwardedHost === 'string' ? forwardedHost.split(',')[0]?.trim() : undefined) ||
      request.headers.host ||
      `${ctx.env.host}:${ctx.env.port}`;

    const issued = ctx.tickets.issue(id, user.id, `${proto}://${host}`);
    return issued.response;
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/files/download/:ticket                                        */
  /* ---------------------------------------------------------------------- */

  fastify.get('/download/:ticket', async (request, reply) => {
    const { ticket } = request.params as { ticket: string };
    const parsed = DownloadQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', 'Invalid query');
    }
    const inline = parsed.data.inline === '1' || parsed.data.inline === 'true';

    const { file, ticketHash } = ctx.tickets.resolve(ticket);

    const candidates: string[] = [];
    try {
      candidates.push(ctx.storage.resolveStoredFile(file.relativePath));
    } catch {
      throw new AppError('NOT_FOUND', 'File path is invalid');
    }
    // Legacy rows were stored with an over-eager sanitiser that rewrote spaces,
    // parentheses and CJK characters, so `relativePath` may not match the file
    // the recorder actually produced. Fall back to the physical file name.
    if (file.taskId) {
      try {
        candidates.push(
          path.join(
            ctx.storage.userTaskDownloadDir(file.userId, file.taskId),
            sanitizeStoredFileName(file.name),
          ),
        );
      } catch {
        /* ignore: the primary candidate is still attempted below */
      }
    }

    let absolutePath = candidates[0] as string;
    let stat: fs.Stats | null = null;
    for (const candidate of candidates) {
      try {
        const candidateStat = await fsp.stat(candidate);
        if (candidateStat.isFile() && candidateStat.size > 0) {
          absolutePath = candidate;
          stat = candidateStat;
          break;
        }
      } catch {
        /* try the next candidate */
      }
    }
    if (stat === null) {
      throw new AppError('NOT_FOUND', 'File is no longer on disk');
    }

    // Range negotiation happens **before** any content header is set: once
    // `Content-Type: video/mp4` is on the reply, Fastify can no longer serialise a
    // JSON error body, which would turn a legitimate 416 into a 500.
    const rangeHeader = request.headers.range;
    let start = 0;
    let end = stat.size - 1;
    let partial = false;

    if (typeof rangeHeader === 'string' && rangeHeader.length > 0) {
      const range = parseRangeHeader(rangeHeader, stat.size);
      if (range === 'unsatisfiable') {
        // Plain-text body keeps this a valid 416 regardless of the content type.
        return reply
          .code(416)
          .header('Content-Range', `bytes */${stat.size}`)
          .type('text/plain; charset=utf-8')
          .send(`Requested range not satisfiable (file size ${stat.size} bytes)\n`);
      }
      if (range !== null) {
        start = range.start;
        end = range.end;
        partial = true;
      }
    }

    const contentType = file.mimeType ?? mimeTypeFor(file.extension ?? '');
    const disposition = inline ? 'inline' : 'attachment';
    // RFC 5987 encoding keeps non-ASCII (Chinese) file names intact.
    const encodedName = encodeURIComponent(file.name).replace(/'/g, '%27');
    const asciiFallback = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');

    const contentLength = end - start + 1;
    reply.header('Accept-Ranges', 'bytes');
    reply.header('Content-Type', contentType);
    reply.header(
      'Content-Disposition',
      `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
    );
    reply.header('Content-Length', String(contentLength));
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, max-age=0, must-revalidate');
    if (partial) {
      reply.code(206);
      reply.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    }

    ctx.tickets.markUsed(ticketHash);
    ctx.audit.record({
      userId: file.userId,
      action: 'file.downloaded',
      targetType: 'file',
      targetId: file.id,
      details: { name: file.name, sizeBytes: contentLength, inline, partial },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
    });

    const throttle = resolveSpeedLimit(ctx, file.userId);
    return reply.send(throttledStream(absolutePath, start, end, throttle, request.raw));
  });

  /* ---------------------------------------------------------------------- */
  /* DELETE /api/files/:id                                                  */
  /* ---------------------------------------------------------------------- */

  fastify.delete('/:id', { preHandler: fastify.requireAuth }, async (request, reply) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };

    const file = ctx.dbh.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.id, id), eq(mediaFiles.userId, user.id), eq(mediaFiles.isDeleted, false)))
      .get();
    if (!file) throw new AppError('NOT_FOUND', 'File not found');

    // Revoke any outstanding ticket first so a cached link cannot outlive the file.
    ctx.tickets.revokeForFile(file.id);

    try {
      const absolutePath = ctx.storage.resolveStoredFile(file.relativePath);
      await fsp.rm(absolutePath, { force: true });
      const dir = absolutePath.slice(0, Math.max(0, absolutePath.lastIndexOf('/')));
      if (dir.length > 0) await fsp.rmdir(dir).catch(() => undefined);
    } catch {
      /* the DB row still gets soft-deleted */
    }

    ctx.dbh.db
      .update(mediaFiles)
      .set({ isDeleted: true, updatedAt: nowIso() })
      .where(eq(mediaFiles.id, file.id))
      .run();
    ctx.recorder.recalcUserUsage(user.id);

    ctx.audit.record({
      userId: user.id,
      username: user.username,
      action: 'file.deleted',
      targetType: 'file',
      targetId: file.id,
      details: { name: file.name, sizeBytes: Number(file.sizeBytes) },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
    });

    return reply.code(204).send();
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/files/clean-temp (+ DELETE /temp alias)                      */
  /* ---------------------------------------------------------------------- */

  const cleanTempHandler = async (request: FastifyRequest) => {
    const user = requireUser(request);
    const activeTaskIds = new Set(
      ctx.recorder
        .getRunningSnapshot()
        .filter((entry) => entry.userId === user.id)
        .map((entry) => entry.taskId),
    );

    // Only this user's temp tree is cleaned.
    const userTempRoot = ctx.storage.userTempRoot(user.id);
    let freedBytes = 0;
    let removedDirs = 0;
    try {
      const entries = await fsp.readdir(userTempRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || activeTaskIds.has(entry.name)) continue;
        const result = await ctx.storage.removeDirectory(`${userTempRoot}/${entry.name}`);
        if (result.removed) {
          freedBytes += result.freedBytes;
          removedDirs += 1;
        }
      }
    } catch {
      /* no temp dir yet */
    }

    return { freedBytes, removedDirs };
  };

  fastify.post('/clean-temp', { preHandler: fastify.requireAuth }, cleanTempHandler);
  fastify.delete('/temp', { preHandler: fastify.requireAuth }, cleanTempHandler);

  /* ---------------------------------------------------------------------- */
  /* GET /api/files/:id (metadata; used by the preview modal)               */
  /* ---------------------------------------------------------------------- */

  fastify.get('/:id', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    const file = ctx.dbh.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.id, id), eq(mediaFiles.userId, user.id), eq(mediaFiles.isDeleted, false)))
      .get();
    if (!file) throw new AppError('NOT_FOUND', 'File not found');
    return toMediaFile(file);
  });
};

export default fileRoutes;

/* -------------------------------------------------------------------------- */
/* Range + throttling helpers                                                 */
/* -------------------------------------------------------------------------- */

export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Parse a single-range `Range: bytes=...` header.
 *
 * @returns `null` for an absent/unsupported (multi-range) header, `'unsatisfiable'`
 *          for a syntactically valid but out-of-bounds request.
 */
export function parseRangeHeader(header: string, size: number): ByteRange | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null; // multi-range or malformed: fall back to a full 200
  const [, rawStart, rawEnd] = match;

  if (rawStart === '' && rawEnd === '') return null;

  if (rawStart === '') {
    // Suffix range: `-500` => the last 500 bytes.
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return 'unsatisfiable';
    const start = Math.max(0, size - suffixLength);
    return { start, end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isFinite(start) || start < 0 || start >= size) return 'unsatisfiable';

  if (rawEnd === '') return { start, end: size - 1 };

  const end = Number(rawEnd);
  if (!Number.isFinite(end) || end < start) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

function resolveSpeedLimit(ctx: AppContext, userId: string): number {
  const settings = ctx.settings.get();
  const groupRow = ctx.dbh.sqlite
    .prepare(
      `SELECT g.default_speed_limit_kbps AS groupLimit
         FROM users u JOIN user_groups g ON g.id = u.group_id
        WHERE u.id = ?`,
    )
    .get(userId) as { groupLimit: number | null } | undefined;

  const candidates = [
    Number(settings.globalSpeedLimitKbps ?? 0),
    Number(settings.downloadSpeedLimitKbps ?? 0),
    Number(groupRow?.groupLimit ?? 0),
  ].filter((value) => Number.isFinite(value) && value > 0);

  // The most restrictive limit wins (0/absent = unlimited).
  return candidates.length === 0 ? 0 : Math.min(...candidates);
}

/**
 * Stream a byte range, optionally paced to `limitKbps`.
 *
 * When no limit is configured the read stream is returned unchanged (fast path).
 * Otherwise chunks are released on a timer so the client cannot pull faster than
 * the quota. The read stream is destroyed when the client disconnects, so an
 * aborted download stops reading from disk immediately.
 */
function throttledStream(
  filePath: string,
  start: number,
  end: number,
  limitKbps: number,
  request: { on: (event: string, cb: () => void) => void },
): NodeJS.ReadableStream {
  const stream = fs.createReadStream(filePath, { start, end });

  request.on('close', () => {
    stream.destroy();
  });

  if (limitKbps <= 0) return stream;

  const chunkSize = 64 * 1024;
  const bytesPerSecond = (limitKbps * 1000) / 8;
  const delayPerChunkMs = Math.max(1, (chunkSize / bytesPerSecond) * 1000);

  const output = new PassThrough();
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let waiting = false;

  stream.on('data', (chunk: Buffer | string) => {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    pending.push(buffer);
    pendingBytes += buffer.length;
    if (pendingBytes < chunkSize || waiting) return;

    waiting = true;
    const payload = Buffer.concat(pending);
    pending = [];
    pendingBytes = 0;
    output.pause();
    output.push(payload);
    const timer = setTimeout(() => {
      output.resume();
      waiting = false;
      // Flush anything that accumulated while we were sleeping.
      if (pendingBytes >= chunkSize) output.emit('data', Buffer.alloc(0));
    }, delayPerChunkMs);
    timer.unref?.();
  });

  stream.on('end', () => {
    if (pending.length > 0) output.push(Buffer.concat(pending));
    pending = [];
    output.push(null);
  });
  stream.on('error', (error) => output.destroy(error));

  return output;
}

/** Request helper type kept for symmetry with the other route modules. */
export type FileRequest = FastifyRequest;
