import { z } from 'zod';
import { BytesSchema, DescriptionSchema, IdSchema, IsoDateTimeSchema } from './common.js';
import { HttpUrlSchema } from './recording.js';

/**
 * IPTV source / channel / per-group access contracts.
 */

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

/** `m3u` = plain M3U/M3U8 playlist, `txt` = `name,url` lines, `xtream` = Xtream Codes API. */
export const IptvSourceTypeSchema = z.enum(['m3u', 'txt', 'xtream']);
export type IptvSourceType = z.infer<typeof IptvSourceTypeSchema>;

export const IptvSyncStatusSchema = z.enum(['idle', 'syncing', 'success', 'failed']);
export type IptvSyncStatus = z.infer<typeof IptvSyncStatusSchema>;

/**
 * Last recorded reachability of a channel's stream.
 *
 * `unknown` is the state every freshly imported channel starts in: a playlist
 * import never touches the network per channel, so only an explicit health check
 * may claim a channel is playable (or not).
 */
export const IptvChannelHealthStatusSchema = z.enum(['unknown', 'online', 'offline']);
export type IptvChannelHealthStatus = z.infer<typeof IptvChannelHealthStatusSchema>;

/** Lifecycle of a batch availability check. */
export const IptvHealthCheckStatusSchema = z.enum([
  'running',
  'completed',
  'cancelled',
  'failed',
]);
export type IptvHealthCheckStatus = z.infer<typeof IptvHealthCheckStatusSchema>;

const IptvProxyUrlSchema = HttpUrlSchema.refine((value) => {
  try {
    const url = new URL(value);
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return false;
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return true;
  } catch {
    return false;
  }
}, '请输入支持 CONNECT 的 HTTP(S) 代理地址').pipe(z.string().max(512));

/* -------------------------------------------------------------------------- */
/* Source                                                                      */
/* -------------------------------------------------------------------------- */

export const IptvSourceSchema = z
  .object({
    id: IdSchema,
    /** Owner; `null` for a global/admin-managed source. */
    userId: IdSchema.nullable().optional(),
    name: z.string().trim().min(1).max(64),
    description: DescriptionSchema.nullable().optional(),
    type: IptvSourceTypeSchema,
    /** Playlist URL (or Xtream base URL). http/https only. */
    url: HttpUrlSchema.nullable().optional(),
    /** Optional proxy for fetching the playlist. */
    customProxy: z.string().max(512).nullable().optional(),
    /** Whether http(s)-only or proxies are required; enforced server side. */
    channelCount: z.number().int().nonnegative().optional(),
    /**
     * Channels hidden because a health check found them unreachable.
     *
     * Kept separate from `channelCount` so the UI can offer "restore excluded"
     * without a second request, and so an operator can see how much of a source
     * is dead rather than watching the count silently shrink.
     */
    disabledChannelCount: z.number().int().nonnegative().optional(),
    isEnabled: z.boolean(),
    syncIntervalMinutes: z.number().int().min(0).max(1440).optional(),
    syncStatus: IptvSyncStatusSchema.optional(),
    lastSyncedAt: IsoDateTimeSchema.nullable().optional(),
    lastSyncError: z.string().max(500).nullable().optional(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type IptvSource = z.infer<typeof IptvSourceSchema>;

export const CreateIptvSourceSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    description: DescriptionSchema.nullable().optional(),
    type: IptvSourceTypeSchema,
    /** Playlist URL or Xtream server base URL. */
    url: HttpUrlSchema,
    /** Used by the `xtream` type only. */
    username: z.string().trim().min(1).max(128).optional(),
    password: z.string().min(1).max(128).optional(),
    customProxy: IptvProxyUrlSchema.nullable().optional(),
    isEnabled: z.boolean().default(true),
    syncIntervalMinutes: z.number().int().min(0).max(1440).default(0),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.type === 'xtream' && (value.username === undefined || value.password === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['username'],
        message: 'username and password are required for xtream sources',
      });
    }
  });
export type CreateIptvSource = z.infer<typeof CreateIptvSourceSchema>;

export const UpdateIptvSourceSchema = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    description: DescriptionSchema.nullable().optional(),
    url: HttpUrlSchema.optional(),
    username: z.string().trim().min(1).max(128).optional(),
    password: z.string().min(1).max(128).optional(),
    customProxy: IptvProxyUrlSchema.nullable().optional(),
    isEnabled: z.boolean().optional(),
    syncIntervalMinutes: z.number().int().min(0).max(1440).optional(),
  })
  .strict();
export type UpdateIptvSource = z.infer<typeof UpdateIptvSourceSchema>;

/* -------------------------------------------------------------------------- */
/* Channel                                                                     */
/* -------------------------------------------------------------------------- */

export const IptvChannelSchema = z
  .object({
    id: IdSchema,
    sourceId: IdSchema,
    /** Stable identity inside the source (tvg-id / stream id / url hash). */
    externalId: z.string().trim().min(1).max(256),
    name: z.string().trim().min(1).max(200),
    /** Playable stream URL. */
    url: HttpUrlSchema,
    logoUrl: HttpUrlSchema.nullable().optional(),
    /** Source-provided grouping, e.g. `Sports`. */
    groupTitle: z.string().max(128).nullable().optional(),
    tvgId: z.string().max(128).nullable().optional(),
    /** Local admin grouping used for access control. */
    category: z.string().max(64).nullable().optional(),
    isEnabled: z.boolean(),
    sortOrder: z.number().int().nonnegative().optional(),
    /** Result of the most recent availability check; `unknown` before the first one. */
    healthStatus: IptvChannelHealthStatusSchema.optional(),
    /** Round-trip time of the successful probe, milliseconds. */
    latencyMs: z.number().int().nonnegative().nullable().optional(),
    /**
     * Average stream bitrate in kbps.
     *
     * Populated without ever downloading media:
     * - an HLS master playlist contributes `AVERAGE-BANDWIDTH`/`BANDWIDTH`;
     * - an HLS media playlist contributes `#EXTINF` + the first segment's
     *   `Content-Length` (or its `#EXT-X-BYTERANGE` length);
     * - the preview player fills in whatever the manifest did not declare.
     *
     * `null` means "not known yet", never "no bitrate".
     */
    bitrateKbps: z.number().int().positive().max(1_000_000).nullable().optional(),
    lastCheckedAt: IsoDateTimeSchema.nullable().optional(),
    /** Short, non-sensitive reason a probe was rejected (e.g. `HTTP 404`). */
    lastCheckError: z.string().max(500).nullable().optional(),
    createdAt: IsoDateTimeSchema.optional(),
    updatedAt: IsoDateTimeSchema.optional(),
  })
  .strict();
export type IptvChannel = z.infer<typeof IptvChannelSchema>;

/**
 * Body of `PATCH /api/iptv/channels/:id/bitrate`.
 *
 * The preview player is the only client-side source of a *measured* bitrate, so
 * it reports the figure it observed rather than patching the whole channel.
 */
export const ReportIptvChannelBitrateSchema = z
  .object({
    bitrateKbps: z.number().int().min(1).max(1_000_000),
  })
  .strict();
export type ReportIptvChannelBitrate = z.infer<typeof ReportIptvChannelBitrateSchema>;

/* -------------------------------------------------------------------------- */
/* Availability check                                                         */
/* -------------------------------------------------------------------------- */

export const StartIptvHealthCheckSchema = z
  .object({
    /** Verify one source; omit to verify every source the caller may manage. */
    sourceId: IdSchema.optional(),
    /** Verify an explicit selection instead of a whole source. */
    channelIds: z.array(IdSchema).min(1).max(500).optional(),
    /** Disable channels that fail the probe (the "排除掉不可用的" default). */
    excludeUnavailable: z.boolean().default(true),
    /** Re-check channels that a previous run already disabled. */
    includeDisabled: z.boolean().default(false),
    /** Per-probe deadline; kept short so a full source finishes quickly. */
    timeoutMs: z.number().int().min(1000).max(15_000).default(3500),
    concurrency: z.number().int().min(1).max(48).default(24),
  })
  .strict();
export type StartIptvHealthCheck = z.infer<typeof StartIptvHealthCheckSchema>;

export const IptvHealthCheckJobSchema = z
  .object({
    id: IdSchema,
    /** `null` when the job spans several sources ("verify everything"). */
    sourceId: IdSchema.nullable(),
    sourceName: z.string().max(128).nullable(),
    status: IptvHealthCheckStatusSchema,
    excludeUnavailable: z.boolean(),
    total: z.number().int().nonnegative(),
    checked: z.number().int().nonnegative(),
    online: z.number().int().nonnegative(),
    offline: z.number().int().nonnegative(),
    /** Channels actually disabled by this run (0 when exclusion is off). */
    excluded: z.number().int().nonnegative(),
    startedAt: IsoDateTimeSchema,
    finishedAt: IsoDateTimeSchema.nullable(),
    error: z.string().max(500).nullable(),
  })
  .strict();
export type IptvHealthCheckJob = z.infer<typeof IptvHealthCheckJobSchema>;

/* -------------------------------------------------------------------------- */
/* Per-group access control                                                    */
/* -------------------------------------------------------------------------- */

export const GroupIptvAccessSchema = z
  .object({
    groupId: IdSchema,
    groupName: z.string().max(64).nullable().optional(),
    /** `true` grants the group access to every global source. */
    allowAllSources: z.boolean(),
    /** Explicit allow-list of source ids (used when `allowAllSources` is false). */
    sourceIds: z.array(IdSchema).max(500),
    /** Per-group override of download speed limit, kbps. */
    speedLimitKbps: z.number().int().nonnegative().nullable().optional(),
    createdAt: IsoDateTimeSchema.optional(),
    updatedAt: IsoDateTimeSchema.optional(),
  })
  .strict();
export type GroupIptvAccess = z.infer<typeof GroupIptvAccessSchema>;

export const UpdateGroupIptvAccessSchema = z
  .object({
    allowAllSources: z.boolean(),
    sourceIds: z.array(IdSchema).max(500),
    speedLimitKbps: z.number().int().nonnegative().nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.allowAllSources && value.sourceIds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sourceIds'],
        message: 'sourceIds must not be empty when allowAllSources is false',
      });
    }
    if (new Set(value.sourceIds).size !== value.sourceIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sourceIds'],
        message: 'sourceIds must not contain duplicates',
      });
    }
  });
export type UpdateGroupIptvAccess = z.infer<typeof UpdateGroupIptvAccessSchema>;

/** Convenience: unused import guard for BytesSchema consumers of this module. */
export const IptvSourceQuotaSchema = z.object({
  sourceId: IdSchema,
  channelCount: z.number().int().nonnegative(),
  maxChannels: BytesSchema.nullable().optional(),
});
export type IptvSourceQuota = z.infer<typeof IptvSourceQuotaSchema>;
