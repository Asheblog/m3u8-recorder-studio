import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  RecordingOptionsSchema,
  ReportIptvChannelBitrateSchema,
  StartIptvHealthCheckSchema,
  type GroupIptvAccess,
  type IptvChannel,
  type IptvSource,
} from '@m3u8-studio/shared';

import type { AppContext } from '../context.js';
import { groupIptvAccess, iptvChannels, iptvSources, taskGroups } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { assertCustomProxyPermission, assertEgressAllowed } from '../security/egressGuard.js';
import { requireUser, extractBearerToken, type AuthenticatedUser } from '../security/rbac.js';
import { safeFetch, safeFetchImage, SsrfError } from '../security/ssrf.js';
import { clientIp } from '../services/audit.js';
import {
  buildStreamProxyUrl,
  looksLikeHlsPlaylist,
  MAX_PROXIED_SEGMENT_BYTES,
  rewriteHlsPlaylist,
  segmentContentType,
  StreamProxyQuerySchema,
  StreamTicketSchema,
  STREAM_TICKET_TTL_SECONDS,
  verifyStreamProxyTarget,
} from '../services/iptvStream.js';
import { parseStringArray } from '../services/mappers.js';
import type { HealthCheckChannel } from '../services/iptvHealthChecker.js';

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
    options: RecordingOptionsSchema.optional(),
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

/** Maximum length we persist for the external id column. */
const MAX_EXTERNAL_ID_LENGTH = 256;
/** Maximum length we persist for group / tvg id columns. */
const MAX_LABEL_LENGTH = 128;
/** Maximum length we persist for a logo / stream URL. */
const MAX_URL_LENGTH = 2048;

/**
 * Produce a **guaranteed-unique** `externalId` for a channel within a single
 * playlist import.
 *
 * Real-world playlists (e.g. `live.zbds.top`) reuse the same `tvg-id` many times
 * (or emit duplicate `name,url` lines). Because `iptv_channels` has a
 * `(source_id, external_id)` unique index, an import that reuses an id aborts the
 * whole transaction with `SQLITE_CONSTRAINT_UNIQUE`. Every channel must therefore
 * get its own id while still preserving the original (human-meaningful) id as the
 * base so re-syncs stay stable where possible.
 */
function createUniqueExternalId(
  nextSuffix: Map<string, number>,
  preferredId: string | null,
  url: string,
): string {
  const preferred = preferredId?.trim() ?? '';
  const base =
    preferred.length > 0
      ? preferred.slice(0, 220)
      : `ch_${hashString(url)}`;
  if (!nextSuffix.has(base)) {
    nextSuffix.set(base, 2);
    return base;
  }
  // Same tvg-id but a different URL: disambiguate with the URL hash so distinct
  // backup streams keep their own ids.
  const withHash = `${base}_${hashString(url)}`.slice(0, 240);
  let suffix = nextSuffix.get(withHash);
  if (suffix === undefined) {
    nextSuffix.set(withHash, 2);
    return withHash;
  }
  // Continue where this stem left off rather than rescanning earlier duplicates.
  for (;;) {
    const candidate = `${withHash}_${suffix}`.slice(0, MAX_EXTERNAL_ID_LENGTH);
    suffix += 1;
    if (!nextSuffix.has(candidate)) {
      nextSuffix.set(withHash, suffix);
      nextSuffix.set(candidate, 2);
      return candidate;
    }
  }
}

/**
 * Normalise a `tvg-logo` value: only absolute `http(s)` URLs survive. Empty,
 * relative or non-http schemes (`javascript:`, `data:`, `file:` ...) become `null`
 * so the image proxy never receives an unusable / dangerous target.
 */
function sanitizeLogoUrl(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed.slice(0, MAX_URL_LENGTH);
  } catch {
    return null;
  }
}

/**
 * Locate the first comma outside a quoted attribute. Everything after it is
 * the display name, not metadata.
 */
function findExtinfSeparator(attrs: string): number {
  let inQuotes = false;
  for (let i = 0; i < attrs.length; i += 1) {
    const char = attrs[i];
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (char === ',' && !inQuotes) {
      return i;
    }
  }
  return -1;
}

/** Parse an extended M3U/M3U8 playlist into channels. */
export function parseM3uPlaylist(content: string): ParsedChannel[] {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const channels: ParsedChannel[] = [];
  const externalIdSuffixes = new Map<string, number>();
  // `#EXTGRP:` can appear before or after its `#EXTINF`; carry it forward.
  let pendingGroup: string | null = null;
  let pending: {
    name: string;
    logoUrl: string | null;
    groupTitle: string | null;
    tvgId: string | null;
  } | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (/^#EXTGRP:/i.test(line)) {
      const group = line.slice(line.indexOf(':') + 1).trim();
      if (group.length > 0) {
        const capped = group.slice(0, MAX_LABEL_LENGTH);
        // Standard playlists put `#EXTGRP:` *after* its `#EXTINF`, so fill the
        // pending entry first; otherwise carry it forward to the next channel.
        if (pending !== null && pending.groupTitle === null) {
          pending.groupTitle = capped;
        } else {
          pendingGroup = capped;
        }
      }
      continue;
    }

    if (line.startsWith('#EXTINF')) {
      const extinf = line.slice(line.indexOf(':') + 1);
      const separator = findExtinfSeparator(extinf);
      const attrs = separator === -1 ? extinf : extinf.slice(0, separator);
      const attribute = (key: string): string | null => {
        const match = new RegExp(`(?:^|[\\s,])${key}="([^"]*)"`, 'i').exec(attrs);
        const value = match?.[1]?.trim() ?? '';
        // Never surface an empty string: `tvg-id=""` must become `null`, not `''`.
        return value.length > 0 ? value : null;
      };
      const displayName = separator === -1 ? '' : extinf.slice(separator + 1).trim();
      const groupTitle = attribute('group-title') ?? pendingGroup;
      const tvgId = attribute('tvg-id');
      pending = {
        name:
          displayName.length > 0
            ? displayName
            : (attribute('tvg-name') ?? '未命名频道'),
        logoUrl: sanitizeLogoUrl(attribute('tvg-logo')),
        groupTitle: groupTitle === null ? null : groupTitle.slice(0, MAX_LABEL_LENGTH),
        tvgId: tvgId === null ? null : tvgId.slice(0, MAX_LABEL_LENGTH),
      };
      pendingGroup = null;
      continue;
    }

    if (line.startsWith('#')) continue;

    // A URL line: pair it with the preceding #EXTINF when present.
    if (!/^https?:\/\//i.test(line)) continue;
    const name = pending?.name ?? line.split('/').pop() ?? '未命名频道';
    channels.push({
      externalId: createUniqueExternalId(externalIdSuffixes, pending?.tvgId ?? null, line),
      name: name.slice(0, 200),
      url: line.slice(0, MAX_URL_LENGTH),
      logoUrl: pending?.logoUrl ?? null,
      groupTitle: pending?.groupTitle ?? pendingGroup ?? null,
      tvgId: pending?.tvgId ?? null,
    });
    pending = null;
    pendingGroup = null;
  }

  return channels;
}

/** Parse `name,url` lines (the `txt` source type). */
export function parseTxtPlaylist(content: string): ParsedChannel[] {
  const channels: ParsedChannel[] = [];
  const externalIdSuffixes = new Map<string, number>();
  const seenUrls = new Set<string>();
  let currentGroup: string | null = null;
  for (const rawLine of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const stream = /,\s*https?:\/\//i.exec(line);
    if (stream === null) {
      // Chinese TXT playlists use `<groupName>,#genre#` section headers.
      const header = /,\s*#genre#$/i.exec(line);
      if (header !== null) {
        const group = line.slice(0, header.index).trim();
        currentGroup = group.length > 0 ? group.slice(0, MAX_LABEL_LENGTH) : null;
      }
      continue;
    }
    const name = line.slice(0, stream.index).trim();
    const url = line.slice(stream.index + 1).trim();
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    channels.push({
      externalId: createUniqueExternalId(externalIdSuffixes, null, url),
      name: (name.length > 0 ? name : url).slice(0, 200),
      url: url.slice(0, MAX_URL_LENGTH),
      logoUrl: null,
      groupTitle: currentGroup,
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

  /**
   * `sourceId -> disabled channel count`, in one aggregate query.
   *
   * The source list shows "已排除 N" next to the channel count, so a health
   * sweep's effect is visible without opening every source. One `GROUP BY` keeps
   * that free even with thousands of channels.
   */
  const disabledCounts = (): Map<string, number> => {
    const rows = ctx.dbh.sqlite
      .prepare(
        `SELECT source_id AS sourceId, COUNT(*) AS disabled
           FROM iptv_channels
          WHERE is_enabled = 0
          GROUP BY source_id`,
      )
      .all() as Array<{ sourceId: string; disabled: number }>;
    return new Map(rows.map((row) => [row.sourceId, Number(row.disabled ?? 0)]));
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

    const disabled = disabledCounts();
    return rows.map((row) =>
      toIptvSource(
        row,
        user.role === 'admin' || row.userId === user.id,
        disabled.get(row.id) ?? 0,
      ),
    );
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
    // A refresh replaces every channel row, which would discard the health
    // results an in-flight sweep is still writing. Serialise the two instead.
    if (ctx.iptvHealthChecker.isSourceChecking(id)) {
      throw new AppError(
        'CONFLICT',
        'This source is currently being verified; wait for the check to finish',
      );
    }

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
    let phase = 'fetch';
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

      phase = 'parse';
      const content = response.body.toString('utf8');
      const parsed =
        source.type === 'txt' ? parseTxtPlaylist(content) : parseM3uPlaylist(content);

      if (parsed.length === 0) {
        throw new AppError(
          'UPSTREAM_ERROR',
          'No HTTP(S) channels were found in the playlist ' +
            '(multicast rtp://, udp:// and other unsupported protocols are skipped)',
        );
      }

      // Keep health results only when the channel still points at the same stream.
      phase = 'persist';
      const replace = ctx.dbh.sqlite.transaction(() => {
        const previous = ctx.dbh.db.select().from(iptvChannels)
          .where(eq(iptvChannels.sourceId, id)).all();
        const byExternalId = new Map(previous.map((channel) => [channel.externalId, channel]));
        ctx.dbh.db.delete(iptvChannels).where(eq(iptvChannels.sourceId, id)).run();
        let sortOrder = 0;
        let enabledCount = 0;
        for (const channel of parsed) {
          const old = byExternalId.get(channel.externalId);
          const health = old?.url === channel.url ? old : undefined;
          const isEnabled = health?.isEnabled ?? true;
          if (isEnabled) enabledCount += 1;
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
              isEnabled,
              ...(health === undefined ? {} : {
                healthStatus: health.healthStatus,
                latencyMs: health.latencyMs,
                bitrateKbps: health.bitrateKbps,
                lastCheckedAt: health.lastCheckedAt,
                lastCheckError: health.lastCheckError,
              }),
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
            channelCount: enabledCount,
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
      return toIptvSource(refreshed, true, parsed.length - refreshed.channelCount);
    } catch (error) {
      const blocked = error instanceof SsrfError;
      const code = blocked ? 'SSRF_BLOCKED' : error instanceof AppError ? error.code : 'UPSTREAM_ERROR';
      // Upstream errors can contain playlist or proxy credentials. Log only controlled fields.
      request.log.warn(
        { sourceId: id, sourceType: source.type, phase, code, ...(blocked ? { ssrfCategory: error.category } : {}) },
        'IPTV source refresh failed',
      );
      const message =
        blocked
          ? `Blocked: ${error.reason}`
          : error instanceof AppError
            ? error.message
            : 'Failed to fetch or import the playlist';

      ctx.dbh.db
        .update(iptvSources)
        .set({ syncStatus: 'failed', lastSyncError: message.slice(0, 500), updatedAt: nowIso() })
        .where(eq(iptvSources.id, id))
        .run();

      if (blocked) {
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
  /* Availability checks ("快速验证直播源可用情况")                          */
  /* ---------------------------------------------------------------------- */

  /**
   * Sources whose channels this user may verify.
   *
   * A check performs outbound network calls in bulk, so it is limited to the
   * same principals that may refresh a source: admins (global sources) and the
   * owner of a personal source. Group-granted read access is *not* enough.
   */
  const verifiableSources = (user: AuthenticatedUser) => {
    const rows = ctx.dbh.db.select().from(iptvSources).all();
    return rows.filter(
      (row) => row.isEnabled && (user.role === 'admin' || row.userId === user.id),
    );
  };

  const viewer = (user: AuthenticatedUser): { userId: string; isAdmin: boolean } => ({
    userId: user.id,
    isAdmin: user.role === 'admin',
  });

  /**
   * `POST /api/iptv/health-check` — start a sweep.
   *
   * Answers `202` with the job snapshot: the caller polls `GET
   * /api/iptv/health-check` for progress instead of holding one long request
   * open (a full source can take tens of seconds).
   */
  fastify.post('/health-check', { preHandler: fastify.requireAuth }, async (request, reply) => {
    requireIptvEnabled();
    const user = requireUser(request);
    const parsed = StartIptvHealthCheckSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_FAILED',
        parsed.error.issues[0]?.message ?? 'Invalid health check payload',
      );
    }
    const { sourceId, channelIds, excludeUnavailable, includeDisabled, timeoutMs, concurrency } =
      parsed.data;

    const manageable = verifiableSources(user);
    if (manageable.length === 0) {
      throw new AppError('FORBIDDEN', 'You have no IPTV source you are allowed to verify');
    }
    const manageableIds = new Set(manageable.map((row) => row.id));
    // A sync deletes and re-inserts every channel row, which would orphan the ids
    // this sweep is about to write. Refuse instead of racing it.
    const syncing = manageable.find((row) =>
      (sourceId === undefined || sourceId === row.id) && syncingSources.has(row.id),
    );
    if (syncing !== undefined) {
      throw new AppError(
        'CONFLICT',
        `Source "${syncing.name}" is syncing; verify it once the sync finishes`,
      );
    }
    const proxyBySource = new Map(manageable.map((row) => [row.id, row.customProxy ?? null]));

    let targetSource: { id: string; name: string } | null = null;
    if (sourceId !== undefined) {
      const source = manageable.find((row) => row.id === sourceId);
      if (!source) throw new AppError('NOT_FOUND', 'IPTV source not found');
      targetSource = { id: source.id, name: source.name };
    }

    const conditions = [
      sql`${iptvChannels.sourceId} IN (${sql.join([...manageableIds].map((id) => sql`${id}`), sql`, `)})`,
    ];
    if (targetSource !== null) conditions.push(eq(iptvChannels.sourceId, targetSource.id));
    if (channelIds !== undefined) {
      conditions.push(
        sql`${iptvChannels.id} IN (${sql.join(channelIds.map((id) => sql`${id}`), sql`, `)})`,
      );
    }
    if (!includeDisabled) conditions.push(eq(iptvChannels.isEnabled, true));

    const rows = ctx.dbh.db
      .select()
      .from(iptvChannels)
      .where(and(...conditions))
      .all();

    if (channelIds !== undefined && rows.length !== new Set(channelIds).size) {
      throw new AppError('NOT_FOUND', 'One or more channels were not found');
    }

    const channels: HealthCheckChannel[] = rows.map((row) => ({
      id: row.id,
      sourceId: row.sourceId,
      url: row.url,
      name: row.name,
      proxyUrl: proxyBySource.get(row.sourceId) ?? null,
    }));

    const job = ctx.iptvHealthChecker.start({
      userId: user.id,
      isAdmin: user.role === 'admin',
      sourceId: targetSource?.id ?? null,
      sourceName: targetSource?.name ?? null,
      channels,
      excludeUnavailable,
      timeoutMs,
      concurrency,
    });

    ctx.audit.record({
      userId: user.id,
      username: user.username,
      action: 'iptv.health_checked',
      targetType: 'iptv_source',
      targetId: targetSource?.id ?? null,
      details: {
        jobId: job.id,
        channelCount: job.total,
        excludeUnavailable,
        includeDisabled,
      },
      ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
    });

    return reply.code(202).send(job);
  });

  /** Latest job for this caller (or any job for an admin). */
  fastify.get('/health-check', { preHandler: fastify.requireAuth }, async (request) => {
    requireIptvEnabled();
    const user = requireUser(request);
    return { job: ctx.iptvHealthChecker.getLatest(viewer(user)) };
  });

  fastify.get('/health-check/:jobId', { preHandler: fastify.requireAuth }, async (request) => {
    requireIptvEnabled();
    const user = requireUser(request);
    const { jobId } = request.params as { jobId: string };
    const job = ctx.iptvHealthChecker.getJob(jobId, viewer(user));
    if (!job) throw new AppError('NOT_FOUND', 'Health check job not found');
    return job;
  });

  fastify.post(
    '/health-check/:jobId/cancel',
    { preHandler: fastify.requireAuth },
    async (request) => {
      requireIptvEnabled();
      const user = requireUser(request);
      const { jobId } = request.params as { jobId: string };
      return ctx.iptvHealthChecker.cancel(jobId, viewer(user));
    },
  );

  /**
   * `POST /api/iptv/sources/:id/restore-channels` — undo an exclusion pass.
   *
   * Re-enabling is deliberately one click: an over-eager sweep (or a temporary
   * upstream outage) must never leave an operator with a permanently gutted
   * source. Health state is reset to `unknown` because nothing has been verified
   * since.
   */
  fastify.post(
    '/sources/:id/restore-channels',
    { preHandler: fastify.requireAuth },
    async (request, reply) => {
      requireIptvEnabled();
      const user = requireUser(request);
      const { id } = request.params as { id: string };

      const source = ctx.dbh.db.select().from(iptvSources).where(eq(iptvSources.id, id)).get();
      if (!source) throw new AppError('NOT_FOUND', 'IPTV source not found');
      if (source.userId !== user.id && user.role !== 'admin') {
        throw new AppError('FORBIDDEN', 'You cannot restore channels for this IPTV source');
      }
      if (ctx.iptvHealthChecker.isSourceChecking(id)) {
        throw new AppError('CONFLICT', 'This source is currently being verified');
      }
      if (syncingSources.has(id)) {
        throw new AppError('CONFLICT', 'This source is currently syncing');
      }

      const updatedAt = nowIso();
      let restored = 0;
      const apply = ctx.dbh.sqlite.transaction(() => {
        const result = ctx.dbh.sqlite
          .prepare(
            `UPDATE iptv_channels
                SET is_enabled = 1,
                    health_status = 'unknown',
                    latency_ms = NULL,
                    bitrate_kbps = NULL,
                    last_checked_at = NULL,
                    last_check_error = NULL,
                    updated_at = @updatedAt
              WHERE source_id = @sourceId AND is_enabled = 0`,
          )
          .run({ sourceId: id, updatedAt });
        restored = Number(result.changes ?? 0);

        ctx.dbh.sqlite
          .prepare(
            `UPDATE iptv_sources
                SET channel_count = (
                      SELECT COUNT(*) FROM iptv_channels
                       WHERE source_id = iptv_sources.id AND is_enabled = 1
                    ),
                    updated_at = @updatedAt
              WHERE id = @sourceId`,
          )
          .run({ sourceId: id, updatedAt });
      });
      apply();

      if (restored > 0) {
        ctx.audit.record({
          userId: user.id,
          username: user.username,
          action: 'iptv.source_updated',
          targetType: 'iptv_source',
          targetId: id,
          details: { restored, reason: 'health-check-restore' },
          ipAddress: clientIp(request.headers as Record<string, unknown>, request.ip),
        });
      }

      const refreshed = ctx.dbh.db.select().from(iptvSources).where(eq(iptvSources.id, id)).get();
      if (!refreshed) throw new AppError('NOT_FOUND', 'IPTV source not found');
      return reply.send({
        restored,
        source: toIptvSource(refreshed, true, 0),
      });
    },
  );

  const requireMediaProxyUser = (userId: string): AuthenticatedUser => {
    const user = ctx.rbacLoadUser(userId);
    if (!user || !user.isActive || user.status !== 'approved') {
      throw new AppError('FORBIDDEN', 'Account is not active');
    }
    return user;
  };

  const requirePlayableChannel = (user: AuthenticatedUser, id: string) => {
    const channel = ctx.dbh.db.select().from(iptvChannels)
      .where(and(...channelConditions(user, {}), eq(iptvChannels.id, id))).get();
    if (!channel) throw new AppError('NOT_FOUND', 'Channel not found');
    return channel;
  };

  /** Exchange API authentication for a credential limited to one channel. */
  fastify.post('/stream-ticket', { preHandler: fastify.requireAuth }, async (request, reply) => {
    requireIptvEnabled();
    const user = requireUser(request);
    const parsed = StreamTicketSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError('VALIDATION_FAILED', 'A valid channelId is required');

    const channel = requirePlayableChannel(user, parsed.data.channelId);
    const exp = Math.floor(Date.now() / 1000) + STREAM_TICKET_TTL_SECONDS;
    return reply.header('Cache-Control', 'no-store').send({
      url: buildStreamProxyUrl(ctx.env.jwtSecret, channel.url, { channelId: channel.id, userId: user.id, exp }),
    });
  });

  /**
   * `PATCH /api/iptv/channels/:id/bitrate` — persist a bitrate the preview
   * measured from segments it was already downloading.
   *
   * Only the preview player can measure the *true* rate of a stream whose
   * manifest declares nothing (raw MPEG-TS, chunked HLS), and it can do so for
   * free. The endpoint therefore records that single observation and nothing
   * else; a later health check treats the existing value as better information
   * than a missing manifest.
   */
  fastify.patch('/channels/:id/bitrate', { preHandler: fastify.requireAuth }, async (request) => {
    requireIptvEnabled();
    const user = requireUser(request);
    const { id } = request.params as { id: string };

    const parsed = ReportIptvChannelBitrateSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_FAILED',
        parsed.error.issues[0]?.message ?? 'A positive integer bitrateKbps is required',
      );
    }

    // Same ACL gate as playback: a channel this caller cannot play must not be
    // writable either.
    requirePlayableChannel(user, id);

    ctx.dbh.db
      .update(iptvChannels)
      .set({ bitrateKbps: parsed.data.bitrateKbps, updatedAt: nowIso() })
      .where(eq(iptvChannels.id, id))
      .run();

    const updated = ctx.dbh.db.select().from(iptvChannels).where(eq(iptvChannels.id, id)).get();
    if (!updated) throw new AppError('NOT_FOUND', 'Channel not found');
    return toIptvChannel(updated);
  });

  /** Same-origin HLS playback, including each playlist's signed children. */
  fastify.get('/stream-proxy', async (request, reply) => {
    requireIptvEnabled();

    const parsed = StreamProxyQuerySchema.safeParse(request.query);
    if (!parsed.success) throw new AppError('FORBIDDEN', 'Invalid stream proxy signature');

    const { channelId, userId, exp, url } = parsed.data;
    const channel = requirePlayableChannel(requireMediaProxyUser(userId), channelId);
    const secret = ctx.env.jwtSecret;
    if (!verifyStreamProxyTarget(secret, channel.url, parsed.data)) {
      throw new AppError('FORBIDDEN', 'Invalid or expired stream proxy signature');
    }

    // The root manifest is always read in full. HLS byte-range segments and
    // init sections request a single range of a shared media file.
    const range = url === undefined ? undefined : request.headers.range;
    if (range !== undefined && !/^bytes=(?:\d+-\d*|-\d+)$/i.test(range)) {
      throw new AppError('VALIDATION_FAILED', 'Only a single byte range is supported');
    }

    let upstream;
    try {
      upstream = await safeFetch(url ?? channel.url, {
        allowPrivate: ctx.settings.get().iptvAllowPrivateProxy,
        maxBytes: MAX_PROXIED_SEGMENT_BYTES,
        timeoutMs: 20_000,
        maxRedirects: 5,
        ...(range === undefined ? {} : { headers: { range } }),
      });
    } catch (error) {
      if (error instanceof SsrfError) throw new AppError('SSRF_BLOCKED', error.reason);
      throw new AppError('UPSTREAM_ERROR', 'Playback relay could not reach the upstream stream');
    }

    const contentRange = upstream.headers['content-range'];
    if (range !== undefined && upstream.status === 416 && /^bytes \*\/\d+$/i.test(contentRange ?? '')) {
      return reply.code(416).header('Content-Range', contentRange).send();
    }
    if (upstream.status < 200 || upstream.status >= 300) {
      throw new AppError('UPSTREAM_ERROR', 'Upstream stream responded with HTTP ' + upstream.status);
    }
    if (upstream.truncated) throw new AppError('UPSTREAM_ERROR', 'Stream object exceeds the proxy size limit');

    const partial = upstream.status === 206;
    if (partial) {
      if (range === undefined || !/^bytes \d+-\d+\/(?:\d+|\*)$/i.test(contentRange ?? '')) {
        throw new AppError('UPSTREAM_ERROR', 'Invalid upstream byte-range response');
      }
      reply.header('Content-Range', contentRange).header('Accept-Ranges', 'bytes');
    }

    const target = new URL(upstream.finalUrl);
    const type = upstream.headers['content-type'] ?? '';
    reply.header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Referrer-Policy', 'no-referrer');

    if (!partial && looksLikeHlsPlaylist(upstream.body, type, target)) {
      const playlist = rewriteHlsPlaylist(upstream.body, target, (child) =>
        buildStreamProxyUrl(secret, channel.url, { channelId, userId, exp, url: child }),
      );
      return reply.type('application/vnd.apple.mpegurl; charset=utf-8')
        .header('Cache-Control', 'no-store').send(playlist);
    }

    return reply.code(partial ? 206 : 200)
      .type(segmentContentType(target.pathname, type))
      .header('Cache-Control', 'private, max-age=10')
      .send(upstream.body);
  });

  /* ---------------------------------------------------------------------- */
  /* GET /api/iptv/image-proxy                                              */
  /* ---------------------------------------------------------------------- */

  fastify.get('/image-proxy', async (request, reply) => {
    requireIptvEnabled();

    // This route is intentionally *not* behind `requireAuth` as a preHandler:
    // browsers load `<img src>` without custom headers, so we accept either an
    // `Authorization: Bearer` header (fetch+blob mode, preferred) or a `?token=`
    // access-token fallback valid on this route only.
    const parsed = ImageProxyQuerySchema.safeParse(request.query);
    const token = extractBearerToken(request) ?? (parsed.success
      ? parsed.data.token ?? parsed.data.access_token ?? null
      : null);
    if (!token) throw new AppError('UNAUTHENTICATED', 'Image proxy requires authentication');
    const { sub } = ctx.tokens.verifyAccessToken(token);
    requireMediaProxyUser(sub);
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
    const { channelIds, groupId, options } = parsed.data;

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
    const allowPrivate = ctx.settings.get().iptvAllowPrivateProxy;
    assertCustomProxyPermission(options?.customProxy, user.canUseProxy, allowPrivate);
    for (const row of rows) {
      try {
        await assertEgressAllowed({ url: row.url, customProxy: options?.customProxy }, allowPrivate);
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
        options: { autoSelect: true, liveRealTimeMerge: true, ...options },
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

function toIptvSource(
  row: typeof iptvSources.$inferSelect,
  canManage: boolean,
  disabledChannelCount = 0,
): IptvSource {
  return {
    id: row.id,
    userId: row.userId ?? null,
    name: row.name,
    description: row.description ?? null,
    type: row.type,
    url: row.url ?? null,
    ...(canManage ? { customProxy: row.customProxy } : {}),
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
    healthStatus: row.healthStatus ?? 'unknown',
    latencyMs: row.latencyMs === null || row.latencyMs === undefined ? null : Number(row.latencyMs),
    bitrateKbps:
      row.bitrateKbps === null || row.bitrateKbps === undefined ? null : Number(row.bitrateKbps),
    lastCheckedAt: row.lastCheckedAt ? new Date(row.lastCheckedAt).toISOString() : null,
    lastCheckError: row.lastCheckError ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export default iptvRoutes;
