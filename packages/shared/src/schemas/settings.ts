import { z } from 'zod';
import { BytesSchema, IdSchema, IsoDateTimeSchema } from './common.js';

/**
 * System settings, health probe and audit log contracts.
 */

/* -------------------------------------------------------------------------- */
/* System settings                                                             */
/* -------------------------------------------------------------------------- */

export const SystemSettingsSchema = z
  .object({
    /** Mask sensitive parts (tokens, `key=value`) of URLs shown in the UI/logs. */
    urlMaskingEnabled: z.boolean().default(true),
    /** Global download speed cap in kbps; `0` = unlimited. */
    globalSpeedLimitKbps: z.number().int().min(0).max(10_000_000).default(0),
    /** Per-user download speed cap in kbps; `0` = unlimited. */
    downloadSpeedLimitKbps: z.number().int().min(0).max(10_000_000).default(0),
    /** Default maximum number of concurrently running tasks per user. */
    defaultMaxConcurrentTasks: z.number().int().min(1).max(64).default(2),
    /** Default storage quota per user, bytes. `0` = unlimited. */
    defaultStorageQuotaBytes: BytesSchema.default(0),
    /** New registrations must be approved by an admin before login works. */
    registrationRequiresApproval: z.boolean().default(true),
    /** Master switch for the whole IPTV feature set. */
    iptvEnabled: z.boolean().default(false),
    /**
     * Allow IPTV sources to use a proxy pointing at a private/loopback address.
     * Disabled by default because it turns the proxy field into an SSRF vector.
     */
    iptvAllowPrivateProxy: z.boolean().default(false),
  })
  .strict();
export type SystemSettings = z.infer<typeof SystemSettingsSchema>;

/** PATCH-style settings update: all keys optional, unknowns rejected. */
export const UpdateSystemSettingsSchema = SystemSettingsSchema.partial().strict();
export type UpdateSystemSettings = z.infer<typeof UpdateSystemSettingsSchema>;

/* -------------------------------------------------------------------------- */
/* Health                                                                      */
/* -------------------------------------------------------------------------- */

export const HealthStatusSchema = z.enum(['ok', 'degraded', 'error']);
export type HealthStatus = z.infer<typeof HealthStatusSchema>;

export const HealthDependencySchema = z
  .object({
    name: z.string().min(1).max(64),
    status: HealthStatusSchema,
    /** Round trip / probe latency in ms. */
    latencyMs: z.number().nonnegative().nullable().optional(),
    message: z.string().max(500).nullable().optional(),
  })
  .strict();
export type HealthDependency = z.infer<typeof HealthDependencySchema>;

export const HealthResponseSchema = z
  .object({
    status: HealthStatusSchema,
    /** Server version, e.g. `0.1.0`. */
    version: z.string().min(1).max(64),
    uptimeSeconds: z.number().nonnegative(),
    timestamp: IsoDateTimeSchema,
    /** Node/runtime identifier. */
    runtime: z.string().max(64).optional(),
    dependencies: z.array(HealthDependencySchema).optional(),
  })
  .strict();
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/* -------------------------------------------------------------------------- */
/* Audit log                                                                   */
/* -------------------------------------------------------------------------- */

export const AuditActionSchema = z.enum([
  'user.login',
  'user.login_failed',
  'user.logout',
  'user.register',
  'user.created',
  'user.updated',
  'user.deleted',
  'user.approved',
  'user.rejected',
  'group.created',
  'group.updated',
  'group.deleted',
  'task.created',
  'task.started',
  'task.completed',
  'task.failed',
  'task.cancelled',
  'task.deleted',
  'setting.updated',
  'iptv.source_created',
  'iptv.source_updated',
  'iptv.source_deleted',
  'iptv.access_updated',
  'iptv.health_checked',
  'file.downloaded',
  'file.deleted',
]);
export type AuditAction = z.infer<typeof AuditActionSchema>;

export const AuditLogSchema = z
  .object({
    id: IdSchema,
    /** Actor; `null` for system-generated events. */
    userId: IdSchema.nullable().optional(),
    username: z.string().max(64).nullable().optional(),
    action: AuditActionSchema,
    /** Target entity type, e.g. `task`, `user`, `setting`. */
    targetType: z.string().max(64).nullable().optional(),
    targetId: IdSchema.nullable().optional(),
    /** Structured, non-sensitive details. */
    details: z.record(z.unknown()).nullable().optional(),
    ipAddress: z.string().max(64).nullable().optional(),
    userAgent: z.string().max(512).nullable().optional(),
    success: z.boolean().optional(),
    createdAt: IsoDateTimeSchema,
  })
  .strict();
export type AuditLog = z.infer<typeof AuditLogSchema>;
