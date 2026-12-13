import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  RecordingOptionsSchema,
  type GroupIptvAccess,
  type IptvChannel,
  type IptvSource,
  type RecordingOptions,
} from '@m3u8-studio/shared';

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

/**
 * Query for the authenticated stream relay.
 *
 * `url` is only ever taken from a rewritten playlist that the server itself
 * produced for a channel the caller may see; the channel row stays the authority
 * for the group ACL, so an `http://` channel can never be used to reach an
 * arbitrary host.
 */
const StreamProxyQuerySchema = z
  .object({
    channelId: z.string().trim().min(1).max(128),
    url: z.string().trim().min(1).max(4096).optional(),
    /** Expiry (unix seconds) and HMAC for a rewritten child URL. */
    exp: z.coerce.number().int().nonnegative().optional(),
    sig: z.string().trim().max(128).optional(),
    token: z.string().optional(),
    access_token: z.string().optional(),
  })
  .passthrough();

const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;
/** A rewritten playlist is text; anything larger is not a manifest. */
const MAX_PROXIED_PLAYLIST_BYTES = 2 * 1024 * 1024;
/** Single media segment / init section / key cap for the relay. */
const MAX_PROXIED_SEGMENT_BYTES = 32 * 1024 * 1024;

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

/** How long a rewritten child URL stays valid (playlists refresh far sooner). */
const STREAM_PROXY_SIGNATURE_TTL_SECONDS = 6 * 60 * 60;

/** HMAC over `channelId + url + exp`, truncated to keep URLs readable. */
export function signStreamProxyTarget(
  secret: string,
  channelId: string,
  url: string,
  exp: number,
): string {
  return createHmac('sha256', secret)
    .update(`${channelId}\n${url}\n${exp}`)
    .digest('hex')
    .slice(0, 32);
}

/** Verify a child URL signature and its expiry. */
export function verifyStreamProxyTarget(
  secret: string,
  channelId: string,
  url: string,
  sig: string | undefined,
  exp: number | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!sig || exp === undefined) return false;
  if (exp < nowSeconds) return false;
  const expected = signStreamProxyTarget(secret, channelId, url, exp);
  if (expected.length !== sig.length) return false;
  return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(sig, 'utf8'));
}

/**
 * Rewrite an HLS manifest so every child request goes back through this server.
 *
 * Two things must be rewritten: plain URI lines (segments, sub-playlists) and the
 * `URI="…"` attributes inside tags such as `#EXT-X-KEY`, `#EXT-X-MAP`,
 * `#EXT-X-MEDIA` and `#EXT-X-I-FRAME-STREAM-INF` (encryption keys and init
 * sections). Relative references are resolved against the manifest's own URL
 * first, because the browser would otherwise resolve them against our origin.
 *
 * Each child URL is HMAC-signed and given an expiry: without that, `?url=` would
 * turn the relay into an authenticated open proxy for any public host. The
 * signature is per channel, so a signature minted for one channel cannot be
 * replayed against another.
 *
 * Only `http(s)` targets are proxied; anything else is left untouched so a
 * malformed playlist cannot smuggle another scheme through the relay.
 */
export function rewriteHlsPlaylist(
  content: string,
  baseUrl: string,
  channelId: string,
  token: string | null,
  signingSecret: string,
): string {
  const exp = Math.floor(Date.now() / 1000) + STREAM_PROXY_SIGNATURE_TTL_SECONDS;

  const proxyUrl = (target: string): string => {
    let resolved: URL;
    try {
      resolved = new URL(target, baseUrl);
    } catch {
      return target;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return target;
    const query = new URLSearchParams({
      channelId,
      url: resolved.href,
      exp: String(exp),
      sig: signStreamProxyTarget(signingSecret, channelId, resolved.href, exp),
    });
    if (token !== null && token.length > 0) query.set('token', token);
    return `/api/iptv/stream-proxy?${query.toString()}`;
  };

  const hasBom = content.startsWith('\uFEFF');
  const body = hasBom ? content.slice(1) : content;

  const rewritten = body
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite every quoted URI attribute on a tag line.
        return line.replace(/URI="([^"]*)"/g, (whole, uri: string) => {
          const next = proxyUrl(uri);
          return next === uri ? whole : `URI="${next}"`;
        });
      }
      return proxyUrl(trimmed);
    })
    .join('\n');

  return hasBom ? `\uFEFF${rewritten}` : rewritten;
}

/** True when the response body looks like an HLS manifest rather than a segment. */
export function looksLikeHlsPlaylist(body: Buffer, contentType: string, finalUrl: string): boolean {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type.includes('mpegurl') || type === 'audio/x-m3u' || type === 'application/x-mpegurl') {
    return true;
  }
  try {
    if (/\.m3u8?$/i.test(new URL(finalUrl).pathname)) return true;
  } catch {
    /* a non-URL final target is simply not a playlist by path */
  }
  const head = body.subarray(0, 16).toString('latin1').replace(/^\uFEFF/, '');
  return head.trimStart().startsWith('#EXTM3U');
}

/** Content type for a relayed media segment; never echoes an unsafe upstream type. */
export function segmentContentType(pathname: string, upstream: string): string {
  const extension = pathname.split('?')[0]?.split('.').pop()?.toLowerCase() ?? '';
  switch (extension) {
    case 'ts':
      return 'video/mp2t';
    case 'm4s':
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'aac':
      return 'audio/aac';
    case 'mp3':
      return 'audio/mpeg';
    case 'vtt':
      return 'text/vtt';
    case 'key':
      return 'application/octet-stream';
    default: {
      // Only forward a type that is safe to hand to a media element.
      const type = upstream.split(';')[0]?.trim().toLowerCase() ?? '';
      const safe = /^(video|audio)\/[a-z0-9.+-]+$/.test(type) || type === 'text/vtt';
      return safe ? type : 'application/octet-stream';
    }
  }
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

      // Replace the channel set atomically.
      phase = 'persist';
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
  /* Media proxy authentication (shared by image-proxy / stream-proxy)      */
  /* ---------------------------------------------------------------------- */

  /**
   * Resolve the caller of a media route.
   *
   * `<img src>` and hls.js cannot attach an `Authorization` header to every
   * request, so these two routes also accept the access token as `?token=`.
   * That fallback is scoped to this route only — it is never accepted by the
   * rest of the API.
   */
  const resolveMediaProxyUser = (
    request: FastifyRequest,
    token: string | null,
  ): { user: AuthenticatedUser; rawToken: string | null } => {
    let user = request.authUser;
    let rawToken: string | null = token;
    if (!user) {
      const headerToken = extractBearerToken(request);
      const candidate = headerToken ?? token;
      if (candidate === null || candidate.length === 0) {
        throw new AppError('UNAUTHENTICATED', 'This media route requires authentication');
      }
      rawToken = candidate;
      try {
        const payload = ctx.tokens.verifyAccessToken(candidate);
        user = ctx.rbacLoadUser(payload.sub);
      } catch {
        throw new AppError('UNAUTHENTICATED', 'Invalid access token');
      }
      if (!user) throw new AppError('UNAUTHENTICATED', 'Account no longer exists');
      if (!user.isActive || user.status !== 'approved') {
        throw new AppError('FORBIDDEN', 'Account is not active');
      }
    }
    return { user, rawToken };
  };

  /* ---------------------------------------------------------------------- */
  /* GET /api/iptv/stream-proxy                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * Same-origin relay for HLS playback.
   *
   * A browser on `https://…` refuses to load an `http://…` playlist (mixed
   * content) and a stream without CORS headers is unplayable too. Proxying the
   * manifest *and* its children through this origin fixes both, while every hop
   * still goes through `safeFetch`: protocol allow-list, DNS resolution checks,
   * per-redirect re-validation, pinned socket and a byte cap.
   */
  fastify.get('/stream-proxy', async (request, reply) => {
    requireIptvEnabled();

    const parsed = StreamProxyQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', 'A valid ?channelId= parameter is required');
    }

    const { user, rawToken } = resolveMediaProxyUser(
      request,
      parsed.data.token ?? parsed.data.access_token ?? null,
    );

    // The channel row — filtered by the caller's group ACL — is the authority:
    // `url=` may only point somewhere the playlist of *this* channel pointed.
    const channel = ctx.dbh.db
      .select()
      .from(iptvChannels)
      .where(
        and(
          ...channelConditions(user, {}),
          eq(iptvChannels.id, parsed.data.channelId),
        ),
      )
      .get();

    if (!channel) throw new AppError('NOT_FOUND', 'Channel not found');

    // A child URL (segment / init / key / sub-playlist) is only accepted when it
    // carries a signature this server minted for THIS channel. Without it the
    // relay would be an authenticated open proxy for arbitrary public hosts.
    if (parsed.data.url !== undefined) {
      const valid = verifyStreamProxyTarget(
        ctx.env.jwtSecret,
        channel.id,
        parsed.data.url,
        parsed.data.sig,
        parsed.data.exp,
      );
      if (!valid) {
        throw new AppError('FORBIDDEN', 'Invalid or expired stream proxy signature');
      }
    }

    const target = parsed.data.url ?? channel.url;
    const settings = ctx.settings.get();

    let upstream;
    try {
      upstream = await safeFetch(target, {
        allowPrivate: settings.iptvAllowPrivateProxy,
        maxBytes: MAX_PROXIED_SEGMENT_BYTES,
        timeoutMs: 20_000,
        maxRedirects: 5,
      });
    } catch (error) {
      if (error instanceof SsrfError) {
        throw new AppError('SSRF_BLOCKED', error.message);
      }
      throw new AppError('UPSTREAM_ERROR', `Playback relay failed: ${(error as Error).message}`);
    }

    if (upstream.status < 200 || upstream.status >= 300) {
      throw new AppError('UPSTREAM_ERROR', `Upstream stream responded with HTTP ${upstream.status}`);
    }
    if (upstream.truncated) {
      throw new AppError('UPSTREAM_ERROR', 'Stream object exceeds the proxy size limit');
    }

    const rawContentType = upstream.headers['content-type'];
    const contentTypeHeader = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
    const contentType = contentTypeHeader ?? '';

    if (looksLikeHlsPlaylist(upstream.body, contentType, upstream.finalUrl)) {
      if (upstream.body.byteLength > MAX_PROXIED_PLAYLIST_BYTES) {
        throw new AppError('UPSTREAM_ERROR', 'Playlist is too large to rewrite');
      }
      const rewritten = rewriteHlsPlaylist(
        upstream.body.toString('utf8'),
        upstream.finalUrl,
        channel.id,
        rawToken,
        ctx.env.jwtSecret,
      );
      return reply
        .code(200)
        .header('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(rewritten);
    }

    let pathname = '';
    try {
      pathname = new URL(upstream.finalUrl).pathname;
    } catch {
      pathname = '';
    }

    return reply
      .code(200)
      .header('Content-Type', segmentContentType(pathname, contentType))
      .header('Content-Length', String(upstream.body.byteLength))
      .header('Cache-Control', 'private, max-age=10')
      .header('X-Content-Type-Options', 'nosniff')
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
    const parsedQuery = ImageProxyQuerySchema.safeParse(request.query);
    resolveMediaProxyUser(
      request,
      parsedQuery.success === true
        ? (parsedQuery.data.token ?? parsedQuery.data.access_token ?? null)
        : null,
    );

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

    // Channel recordings are live by definition: always auto-select a stream and
    // merge segments in real time, so stopping keeps a playable file. Caller
    // options still win, so an explicit `muxFormat` / limit is honoured.
    let recordingOptions: RecordingOptions = { autoSelect: true, liveRealTimeMerge: true };
    if (parsed.data.options !== undefined) {
      const options = RecordingOptionsSchema.safeParse(parsed.data.options);
      if (!options.success) {
        throw new AppError(
          'VALIDATION_FAILED',
          options.error.issues[0]?.message ?? 'Invalid recording options',
        );
      }
      recordingOptions = { ...recordingOptions, ...options.data };
    }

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
        options: { autoSelect: true, liveRealTimeMerge: true, ...recordingOptions },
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
