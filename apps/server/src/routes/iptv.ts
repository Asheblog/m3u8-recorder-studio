import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { GroupIptvAccess, IptvChannel, IptvSource } from '@m3u8-studio/shared';

import type { AppContext } from '../context.js';
import { groupIptvAccess, iptvChannels, iptvSources, taskGroups } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { assertRecordingUrlAllowed } from '../security/egressGuard.js';
import { requireUser, extractBearerToken, type AuthenticatedUser } from '../security/rbac.js';
import { safeFetch, safeFetchImage, SsrfError } from '../security/ssrf.js';
import { clientIp } from '../services/audit.js';
import { parseStringArray } from '../services/mappers.js';

/**
 * `/api/iptv` — sources, channels, per-group access and the logo image proxy.
 *
 * Two hardening rules dominate this module:
 * 1. **Every server-side fetch is SSRF-checked** (`safeFetch`) — playlist refresh
 *    and the image proxy both follow redirects manually and re-validate each hop.
 * 2. **Group ACLs are enforced on read *and* refresh.** A channel that a user
 *    cannot see must never be reachable through `image-proxy` or `record` either.
 */

const ChannelsQuerySchema = z
  .object({
    sourceId: z.string().trim().min(1).max(128).optional(),
    q: z.string().trim().max(200).optional(),
    groupTitle: z.string().trim().max(128).optional(),
    category: z.string().trim().max(64).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();

const ImageProxyQuerySchema = z
  .object({
    url: z.string().trim().min(1).max(2048),
    token: z.string().optional(),
    access_token: z.string().optional(),
  })
  .passthrough();

const RecordChannelsSchema = z
  .object({
    channelIds: z.array(z.string().trim().min(1).max(128)).min(1).max(100),
    groupId: z.string().trim().min(1).max(128).nullable().optional(),
    options: z.record(z.unknown()).optional(),
  })
  .strict();

const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;

/* -------------------------------------------------------------------------- */
/* Playlist parsing                                                           */
/* -------------------------------------------------------------------------- */

interface ParsedChannel {
  readonly externalId: string;
  readonly name: string;
  readonly url: string;
  readonly logoUrl: string | null;
  readonly groupTitle: string | null;
  readonly tvgId: string | null;
}

/** Parse an extended M3U/M3U8 playlist into channels. */
export function parseM3uPlaylist(content: string): ParsedChannel[] {
  const lines = content.split(/\r?\n/);
  const channels: ParsedChannel[] = [];
  let pending: {
    name: string;
    logoUrl: string | null;
    groupTitle: string | null;
    tvgId: string | null;
  } | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (line.startsWith('#EXTINF')) {
      const attrs = line.slice(line.indexOf(':') + 1);
      const attribute = (key: string): string | null => {
        const match = new RegExp(`${key}="([^"]*)"`, 'i').exec(attrs);
        return match?.[1]?.trim() ?? null;
      };
      // The display name follows the first comma that is outside the attributes.
      const lastComma = attrs.lastIndexOf(',');
      const displayName = lastComma >= 0 ? attrs.slice(lastComma + 1).trim() : '';
      pending = {
        name: displayName.length > 0 ? displayName : (attribute('tvg-name') ?? '未命名频道'),
        logoUrl: attribute('tvg-logo'),
        groupTitle: attribute('group-title'),
        tvgId: attribute('tvg-id'),
      };
      continue;
    }

    if (line.startsWith('#')) continue;

    // A URL line: pair it with the preceding #EXTINF when present.
    if (!/^https?:\/\//i.test(line)) continue;
    const name = pending?.name ?? line.split('/').pop() ?? '未命名频道';
    const externalId =
      pending?.tvgId ?? `ch_${hashString(line)}`;
    channels.push({
      externalId: externalId.slice(0, 256),
      name: name.slice(0, 200),
      url: line.slice(0, 2048),
      logoUrl: pending?.logoUrl ?? null,
      groupTitle: pending?.groupTitle ?? null,
      tvgId: pending?.tvgId ?? null,
    });
    pending = null;
  }

  return channels;
}

/** Parse `name,url` lines (the `txt` source type). */
export function parseTxtPlaylist(content: string): ParsedChannel[] {
  const channels: ParsedChannel[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const parts = line.split(',');
    if (parts.length < 2) continue;
    const url = parts[parts.length - 1]?.trim() ?? '';
    const name = parts.slice(0, -1).join(',').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    channels.push({
      externalId: `ch_${hashString(url)}`.slice(0, 256),
      name: (name.length > 0 ? name : url).slice(0, 200),
      url: url.slice(0, 2048),
      logoUrl: null,
      groupTitle: null,
      tvgId: null,
    });
  }
  return channels;
}

function hashString(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/* -------------------------------------------------------------------------- */
/* Routes                                                                     */
/* -------------------------------------------------------------------------- */

const iptvRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (fastify, opts) => {
  const { ctx } = opts;
  const syncingSources = new Set<string>();

  const requireIptvEnabled = (): void => {
    if (!ctx.settings.get().iptvEnabled) {
      throw new AppError('FORBIDDEN', 'The IPTV feature is disabled on this instance');
    }
  };

  /** Source ids this user may read (own sources + group-granted globals). */
  const allowedSourceIds = (user: AuthenticatedUser): 'all' | string[] => {
    if (user.role === 'admin') return 'all';

    const own = ctx.dbh.db
      .select({ id: iptvSources.id })
      .from(iptvSources)
      .where(eq(iptvSources.userId, user.id))
      .all()
      .map((row) => row.id);

    if (!user.groupId) return own;

    const access = ctx.dbh.db
      .select()
      .from(groupIptvAccess)
      .where(eq(groupIptvAccess.groupId, user.groupId))
      .get();

    if (!access) return own;
    const granted = parseStringArray(access.sourceIdsJson);
    const globals = ctx.dbh.db
      .select({ id: iptvSources.id })
      .from(iptvSources)
      .where(and(isNull(iptvSources.userId), access.allowAllSources ? undefined : inArray(iptvSources.id, granted)))
      .all();
    return [...own, ...globals.map((row) => row.id)];
  };

  const assertSourceVisible = (user: AuthenticatedUser, sourceId: string): void => {
    const allowed = allowedSourceIds(user);
    if (allowed === 'all') return;
    if (!allowed.includes(sourceId)) {
      throw new AppError('NOT_FOUND', 'IPTV source not found');
    }
  };

  const channelConditions = (user: AuthenticatedUser, { sourceId, q }: z.infer<typeof ChannelsQuerySchema>) => {
    const allowed = allowedSourceIds(user);
    const conditions = [eq(iptvChannels.isEnabled, true), sql`EXISTS (
      SELECT 1 FROM ${iptvSources} WHERE ${iptvSources.id} = ${iptvChannels.sourceId}
        AND ${iptvSources.isEnabled} = 1
    )`];
    if (sourceId !== undefined) {
      assertSourceVisible(user, sourceId);
      conditions.push(eq(iptvChannels.sourceId, sourceId));
    } else if (allowed !== 'all') {
      conditions.push(allowed.length === 0 ? sql`FALSE` : sql`${iptvChannels.sourceId} IN (${sql.join(allowed.map((id) => sql`${id}`), sql`, `)})`);
    }
    if (q) {
      const needle = q.toLowerCase();
      conditions.push(sql`(INSTR(LOWER(${iptvChannels.name}), ${needle}) > 0 OR INSTR(LOWER(${iptvChannels.groupTitle}), ${needle}) > 0)`);
    }
    return conditions;
  };

  /* ---------------------------------------------------------------------- */
  /* GET /api/iptv/sources                                                  */
  /* ---------------------------------------------------------------------- */

  fastify.get('/sources', { preHandler: fastify.requireAuth }, async (request) => {
    requireIptvEnabled();
    const user = requireUser(request);
    const allowed = allowedSourceIds(user);

    const rows =
      allowed === 'all'
        ? ctx.dbh.db.select().from(iptvSources).all()
        : allowed.length === 0
          ? []
          : ctx.dbh.db
              .select()
              .from(iptvSources)
              .where(sql`id IN (${sql.join(allowed.map((id) => sql`${id}`), sql`, `)})`)
              .all();

    return rows.map((row) => toIptvSource(row, user.role === 'admin' || row.userId === user.id));
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/iptv/channels                                                 */
  /* ---------------------------------------------------------------------- */

  fastify.get('/channels', { preHandler: fastify.requireAuth }, async (request, reply) => {
    requireIptvEnabled();
    const user = requireUser(request);
    const parsed = ChannelsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const { groupTitle, category, limit = 200, offset = 0 } = parsed.data;
    const conditions = channelConditions(user, parsed.data);
    if (groupTitle) conditions.push(eq(iptvChannels.groupTitle, groupTitle));
    if (category) conditions.push(eq(iptvChannels.category, category));

    const rows = ctx.dbh.db
      .select()
      .from(iptvChannels)
      .where(and(...conditions))
      .orderBy(sql`sort_order ASC`, sql`name ASC`)
      .limit(limit)
      .offset(offset)
      .all();

    const totalRow = ctx.dbh.db
      .select({ count: sql<number>`COUNT(*)` })
      .from(iptvChannels)
      .where(and(...conditions))
      .get();

    reply.header('X-Total-Count', String(Number(totalRow?.count ?? rows.length)));
    return rows.map((row) => toIptvChannel(row));
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/iptv/channels/groups                                          */
  /* ---------------------------------------------------------------------- */

  fastify.get('/channels/groups', { preHandler: fastify.requireAuth }, async (request) => {
    requireIptvEnabled();
    const user = requireUser(request);
    const parsed = ChannelsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid query');
    }
    const { groupTitle, category } = parsed.data;
    const conditions = channelConditions(user, parsed.data);
    if (category) conditions.push(eq(iptvChannels.category, category));

    const groupRows = ctx.dbh.db
      .select({ groupTitle: iptvChannels.groupTitle })
      .from(iptvChannels)
      .where(
        and(
          ...conditions,
          sql`${iptvChannels.groupTitle} IS NOT NULL AND ${iptvChannels.groupTitle} <> ''`,
        ),
      )
      .groupBy(iptvChannels.groupTitle)
      .all();
    const groups = groupRows
      .map((row) => row.groupTitle)
      .filter((value): value is string => value !== null && value !== '')
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));

    // Keep all category choices available while reporting only the selected category's count.
    if (groupTitle) conditions.push(eq(iptvChannels.groupTitle, groupTitle));
    const totalRow = ctx.dbh.db
      .select({ count: sql<number>`COUNT(*)` })
      .from(iptvChannels)
      .where(and(...conditions))
      .get();
    const total = Number(totalRow?.count ?? 0);

    return { groups, total };
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/iptv/access/me                                                */
  /* ---------------------------------------------------------------------- */

  fastify.get('/access/me', { preHandler: fastify.requireAuth }, async (request) => {
    const user = requireUser(request);
    if (!user.groupId) {
      return {
        groupId: user.id,
        groupName: null,
        allowAllSources: false,
        sourceIds: [],
        speedLimitKbps: null,
      } satisfies GroupIptvAccess;
    }
    const access = ctx.dbh.db
      .select()
      .from(groupIptvAccess)
      .where(eq(groupIptvAccess.groupId, user.groupId))
      .get();
    return {
      groupId: user.groupId,
      groupName: user.groupName,
      allowAllSources: access?.allowAllSources === true || user.role === 'admin',
      sourceIds: access ? parseStringArray(access.sourceIdsJson) : [],
      speedLimitKbps:
        access?.speedLimitKbps === null || access?.speedLimitKbps === undefined
          ? null
          : Number(access.speedLimitKbps),
    };
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/iptv/sources/:id/refresh (+ /sync alias)                     */
  /* ---------------------------------------------------------------------- */

  const refreshHandler = async (request: FastifyRequest) => {
    requireIptvEnabled();
    const user = requireUser(request);
    const { id } = request.params as { id: string };
    assertSourceVisible(user, id);

    const source = ctx.dbh.db.select().from(iptvSources).where(eq(iptvSources.id, id)).get();
    if (!source) throw new AppError('NOT_FOUND', 'IPTV source not found');
    // Only the owner or an admin may trigger a refresh (it performs a network call).
    if (source.userId !== user.id && user.role !== 'admin') {
      throw new AppError('FORBIDDEN', 'You cannot refresh this IPTV source');
    }
    if (!source.isEnabled) throw new AppError('CONFLICT', 'Enable this source before refreshing it');
    if (syncingSources.has(id)) throw new AppError('CONFLICT', 'This source is already syncing');

    const settings = ctx.settings.get();
    const updatedAt = nowIso();

    if (source.url === null || source.url.length === 0) {
      ctx.dbh.db
        .update(iptvSources)
        .set({
          syncStatus: 'failed',
          lastSyncError: 'Source has no URL',
          updatedAt,
        })
        .where(eq(iptvSources.id, id))
        .run();
      throw new AppError('VALIDATION_FAILED', 'This IPTV source has no URL to refresh from');
    }

    ctx.dbh.db
      .update(iptvSources)
      .set({ syncStatus: 'syncing', lastSyncError: null, updatedAt })
      .where(eq(iptvSources.id, id))
      .run();

    syncingSources.add(id);
    try {
      let playlistUrl = source.url;
      if (source.type === 'xtream') {
        if (!source.username || !source.password) {
          throw new AppError('VALIDATION_FAILED', 'This Xtream source needs a username and password');
        }
        const url = new URL(source.url);
        url.pathname = url.pathname.replace(/\/$/, '') + '/get.php';
        url.search = new URLSearchParams({
          username: source.username,
          password: source.password,
          type: 'm3u_plus',
          output: 'm3u8',
        }).toString();
        playlistUrl = url.href;
      }
      const response = await safeFetch(playlistUrl, {
        allowPrivate: settings.iptvAllowPrivateProxy,
        ...(source.customProxy ? { proxyUrl: source.customProxy } : {}),
        maxBytes: MAX_PLAYLIST_BYTES,
        timeoutMs: 20_000,
        maxRedirects: 3,
      });

      if (response.status < 200 || response.status >= 300) {
        throw new AppError('UPSTREAM_ERROR', `Playlist server responded with HTTP ${response.status}`);
      }
      if (response.truncated) {
        throw new AppError('UPSTREAM_ERROR', 'Playlist is too large to process');
      }

      const content = response.body.toString('utf8');
      const parsed =
        source.type === 'txt' ? parseTxtPlaylist(content) : parseM3uPlaylist(content);

      if (parsed.length === 0) {
        throw new AppError('UPSTREAM_ERROR', 'No channels were found in the playlist');
      }

      // Replace the channel set atomically.
      const replace = ctx.dbh.sqlite.transaction(() => {
        ctx.dbh.db.delete(iptvChannels).where(eq(iptvChannels.sourceId, id)).run();
        let sortOrder = 0;
        for (const channel of parsed) {
          ctx.dbh.db
            .insert(iptvChannels)
            .values({
              id: newId(),
              sourceId: id,
              externalId: channel.externalId,
              name: channel.name,
              url: channel.url,
              logoUrl: channel.logoUrl,
              groupTitle: channel.groupTitle,
              tvgId: channel.tvgId,
              category: null,
              isEnabled: true,
              sortOrder,
              createdAt: updatedAt,
              updatedAt,
            })
            .run();
          sortOrder += 1;
        }
        ctx.dbh.db
          .update(iptvSources)
          .set({
            channelCount: parsed.length,
            syncStatus: 'success',
            lastSyncedAt: updatedAt,
            lastSyncError: null,
            updatedAt,
          })
          .where(eq(iptvSources.id, id))
          .run();
      });
      replace();

      const refreshed = ctx.dbh.db.select().from(iptvSources).where(eq(iptvSources.id, id)).get();
      if (!refreshed) throw new AppError('NOT_FOUND', 'IPTV source not found');
      return toIptvSource(refreshed, true);
    } catch (error) {
      const message =
        error instanceof SsrfError
          ? `Blocked: ${error.reason}`
          : error instanceof AppError
            ? error.message
            : 'Failed to fetch or import the playlist';

      ctx.dbh.db
        .update(iptvSources)
        .set({ syncStatus: 'failed', lastSyncError: message.slice(0, 500), updatedAt: nowIso() })
        .where(eq(iptvSources.id, id))
        .run();

      if (error instanceof SsrfError) {
        throw new AppError('SSRF_BLOCKED', message);
      }
      if (error instanceof AppError) throw error;
      throw new AppError('UPSTREAM_ERROR', message);
    } finally {
      syncingSources.delete(id);
    }
  };

  fastify.post('/sources/:id/refresh', { preHandler: fastify.requireAuth }, refreshHandler);
  fastify.post('/sources/:id/sync', { preHandler: fastify.requireAuth }, refreshHandler);

  /* ---------------------------------------------------------------------- */
  /* GET /api/iptv/image-proxy                                              */
  /* ---------------------------------------------------------------------- */

  fastify.get('/image-proxy', async (request, reply) => {
    requireIptvEnabled();

    // This route is intentionally *not* behind `requireAuth` as a preHandler:
    // browsers load `<img src>` without custom headers, so we accept either an
    // `Authorization: Bearer` header (fetch+blob mode, preferred) or a `?token=`
    // access-token fallback valid on this route only.
    let user = request.authUser;
    if (!user) {
      const headerToken = extractBearerToken(request);
      const parsedQuery = ImageProxyQuerySchema.safeParse(request.query);
      const token =
        headerToken ??
        (parsedQuery.success === true
          ? (parsedQuery.data.token ?? parsedQuery.data.access_token ?? null)
          : null);
      if (token === null) {
        throw new AppError('UNAUTHENTICATED', 'Image proxy requires authentication');
      }
      try {
        const payload = ctx.tokens.verifyAccessToken(token);
        user = ctx.rbacLoadUser(payload.sub);
      } catch {
        throw new AppError('UNAUTHENTICATED', 'Invalid access token');
      }
      if (!user) throw new AppError('UNAUTHENTICATED', 'Account no longer exists');
      if (!user.isActive || user.status !== 'approved') {
        throw new AppError('FORBIDDEN', 'Account is not active');
      }
    }

    const parsed = ImageProxyQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', 'A valid ?url= parameter is required');
    }

    const settings = ctx.settings.get();
    try {
      const image = await safeFetchImage(parsed.data.url, {
        allowPrivate: settings.iptvAllowPrivateProxy,
        timeoutMs: 10_000,
      });

      return reply
        .code(200)
        .header('Content-Type', image.contentType)
        .header('Content-Length', String(image.bytes.byteLength))
        .header('Cache-Control', 'private, max-age=300')
        .header('X-Content-Type-Options', 'nosniff')
        // Fully sandbox the response: an image must never be able to run script or
        // navigate the top level even if a browser sniffs it.
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .send(image.bytes);
    } catch (error) {
      if (error instanceof SsrfError) {
        throw new AppError('SSRF_BLOCKED', error.reason);
      }
      throw new AppError('UPSTREAM_ERROR', (error as Error).message);
    }
  });

  /* ---------------------------------------------------------------------- */
  /* POST /api/iptv/channels/record                                         */
  /* ---------------------------------------------------------------------- */

  fastify.post('/channels/record', { preHandler: fastify.requireAuth }, async (request, reply) => {
    requireIptvEnabled();
    const user = requireUser(request);
    const parsed = RecordChannelsSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid payload');
    }
    const { channelIds, groupId } = parsed.data;

    if (groupId) {
      const group = ctx.dbh.db
        .select()
        .from(taskGroups)
        .where(and(eq(taskGroups.id, groupId), eq(taskGroups.userId, user.id)))
        .get();
      if (!group) throw new AppError('NOT_FOUND', 'Task group not found');
    }

    const rows = ctx.dbh.db
      .select()
      .from(iptvChannels)
      .where(and(
        ...channelConditions(user, {}),
        sql`${iptvChannels.id} IN (${sql.join(channelIds.map((id) => sql`${id}`), sql`, `)})`,
      ))
      .all();

    if (rows.length !== channelIds.length) {
      throw new AppError('NOT_FOUND', 'One or more channels were not found');
    }

    // Channel URLs come from a playlist that was itself fetched, so a private
    // target can legitimately appear here (or be planted in a hostile playlist).
    // The same SSRF gate that guards `POST /api/tasks` applies before any task is
    // created, so a blocked channel never reaches the queue.
    const allowPrivate = ctx.settings.get().iptvAllowPrivateProxy === true;
    for (const row of rows) {
      try {
        await assertRecordingUrlAllowed(row.url, allowPrivate);
      } catch (error) {
        if (error instanceof SsrfError) {
          throw new AppError(
            'SSRF_BLOCKED',
            `Channel "${row.name}" points at a blocked target: ${error.reason}`,
            { channelId: row.id },
          );
        }
        throw error;
      }
    }

    const created = ctx.recorder.enqueueBatch(
      rows.map((row) => ({
        userId: user.id,
        url: row.url,
        title: row.name,
        groupId: groupId ?? null,
        priority: 50,
        options: {},
      })),
    );

    ctx.audit.record({
      userId: user.id,
      username: user.username,
      action: 'task.created',
      targetType: 'iptv',
      details: { channelCount: created.length, source: 'iptv' },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
    });

    return reply.code(201).send(created);
  });
};

/* -------------------------------------------------------------------------- */
/* Row mappers                                                                */
/* -------------------------------------------------------------------------- */

function toIptvSource(row: typeof iptvSources.$inferSelect, canManage: boolean): IptvSource {
  return {
    id: row.id,
    userId: row.userId ?? null,
    name: row.name,
    description: row.description ?? null,
    type: row.type,
    url: row.url ?? null,
    ...(canManage ? { customProxy: row.customProxy } : {}),
    channelCount: Number(row.channelCount ?? 0),
    isEnabled: row.isEnabled === true,
    syncIntervalMinutes: Number(row.syncIntervalMinutes ?? 0),
    syncStatus: row.syncStatus,
    lastSyncedAt: row.lastSyncedAt ? new Date(row.lastSyncedAt).toISOString() : null,
    lastSyncError: row.lastSyncError ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function toIptvChannel(row: typeof iptvChannels.$inferSelect): IptvChannel {
  return {
    id: row.id,
    sourceId: row.sourceId,
    externalId: row.externalId,
    name: row.name,
    url: row.url,
    logoUrl: row.logoUrl ?? null,
    groupTitle: row.groupTitle ?? null,
    tvgId: row.tvgId ?? null,
    category: row.category ?? null,
    isEnabled: row.isEnabled === true,
    sortOrder: Number(row.sortOrder ?? 0),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export default iptvRoutes;
