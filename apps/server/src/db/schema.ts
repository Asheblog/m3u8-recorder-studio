import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * Drizzle table definitions mirroring the versioned SQL migrations in
 * `migrate.ts`. All ids are UUID v4 strings, all timestamps are ISO-8601 UTC
 * strings (SQLite has no native date type and string comparison is correct for
 * lexicographically sortable ISO-8601).
 */

const createdAt = () => text('created_at').notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);
const updatedAt = () => text('updated_at').notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);

/* -------------------------------------------------------------------------- */
/* User groups                                                                */
/* -------------------------------------------------------------------------- */

export const userGroups = sqliteTable('user_groups', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  storageQuotaBytes: integer('storage_quota_bytes').notNull().default(0),
  maxConcurrentTasks: integer('max_concurrent_tasks').notNull().default(2),
  defaultSpeedLimitKbps: integer('default_speed_limit_kbps'),
  canUseIptv: integer('can_use_iptv', { mode: 'boolean' }).notNull().default(false),
  canUseProxy: integer('can_use_proxy', { mode: 'boolean' }).notNull().default(false),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/* -------------------------------------------------------------------------- */
/* Users                                                                      */
/* -------------------------------------------------------------------------- */

export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull(),
    /** bcrypt hash — never selected by list endpoints. */
    passwordHash: text('password_hash').notNull(),
    role: text('role', { enum: ['admin', 'user'] }).notNull().default('user'),
    status: text('status', { enum: ['pending', 'approved', 'rejected'] })
      .notNull()
      .default('pending'),
    email: text('email'),
    groupId: text('group_id').references(() => userGroups.id, { onDelete: 'set null' }),
    storageQuotaBytes: integer('storage_quota_bytes').notNull().default(0),
    /** Denormalised counter, reconciled against `media_files` on boot. */
    storageUsedBytes: integer('storage_used_bytes').notNull().default(0),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    lastLoginAt: text('last_login_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    usernameUnique: uniqueIndex('users_username_unique').on(table.username),
    groupIdx: index('users_group_idx').on(table.groupId),
    statusIdx: index('users_status_idx').on(table.status),
  }),
);

/* -------------------------------------------------------------------------- */
/* Refresh tokens                                                              */
/* -------------------------------------------------------------------------- */

export const refreshTokens = sqliteTable(
  'refresh_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 hex of the JWT string. Raw tokens are never persisted. */
    tokenHash: text('token_hash').notNull(),
    /** Rotation lineage: all children of one login share a family id. */
    familyId: text('family_id').notNull(),
    /** Set when the token was rotated / revoked; reuse triggers family revocation. */
    revokedAt: text('revoked_at'),
    replacedByHash: text('replaced_by_hash'),
    expiresAt: text('expires_at').notNull(),
    userAgent: text('user_agent'),
    ipAddress: text('ip_address'),
    createdAt: createdAt(),
  },
  (table) => ({
    tokenHashUnique: uniqueIndex('refresh_tokens_hash_unique').on(table.tokenHash),
    userIdx: index('refresh_tokens_user_idx').on(table.userId),
    familyIdx: index('refresh_tokens_family_idx').on(table.familyId),
    expiresIdx: index('refresh_tokens_expires_idx').on(table.expiresAt),
  }),
);

/* -------------------------------------------------------------------------- */
/* IPTV access control                                                        */
/* -------------------------------------------------------------------------- */

export const groupIptvAccess = sqliteTable(
  'group_iptv_access',
  {
    groupId: text('group_id')
      .primaryKey()
      .references(() => userGroups.id, { onDelete: 'cascade' }),
    allowAllSources: integer('allow_all_sources', { mode: 'boolean' }).notNull().default(false),
    /** JSON array of source ids; used when `allow_all_sources` is false. */
    sourceIdsJson: text('source_ids_json').notNull().default('[]'),
    speedLimitKbps: integer('speed_limit_kbps'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    groupIdx: index('group_iptv_access_group_idx').on(table.groupId),
  }),
);

/* -------------------------------------------------------------------------- */
/* Per-user task groups (folders)                                             */
/* -------------------------------------------------------------------------- */

export const taskGroups = sqliteTable(
  'task_groups',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    color: text('color'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    userIdx: index('task_groups_user_idx').on(table.userId),
    userUnique: uniqueIndex('task_groups_user_name_unique').on(table.userId, table.name),
  }),
);

/* -------------------------------------------------------------------------- */
/* Tasks                                                                      */
/* -------------------------------------------------------------------------- */

export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    groupId: text('group_id').references(() => taskGroups.id, { onDelete: 'set null' }),
    url: text('url').notNull(),
    title: text('title'),
    status: text('status', {
      enum: ['queued', 'running', 'muxing', 'completed', 'failed', 'cancelled'],
    })
      .notNull()
      .default('queued'),
    progress: integer('progress').notNull().default(0),
    isLive: integer('is_live', { mode: 'boolean' }).notNull().default(false),
    speedBytesPerSecond: integer('speed_bytes_per_second'),
    downloadedBytes: integer('downloaded_bytes').notNull().default(0),
    totalBytes: integer('total_bytes'),
    outputPath: text('output_path'),
    fileName: text('file_name'),
    muxFormat: text('mux_format', { enum: ['mp4', 'mkv', 'ts'] })
      .notNull()
      .default('mp4'),
    /** Validated `RecordingOptions` JSON (strict allow-list, already parsed). */
    optionsJson: text('options_json').notNull().default('{}'),
    presetId: text('preset_id'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    retryCount: integer('retry_count').notNull().default(0),
    priority: integer('priority').notNull().default(50),
    pid: integer('pid'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
  },
  (table) => ({
    userIdx: index('tasks_user_idx').on(table.userId),
    statusIdx: index('tasks_status_idx').on(table.status),
    groupIdx: index('tasks_group_idx').on(table.groupId),
    createdIdx: index('tasks_created_idx').on(table.createdAt),
  }),
);

/* -------------------------------------------------------------------------- */
/* Media files                                                                */
/* -------------------------------------------------------------------------- */

export const mediaFiles = sqliteTable(
  'media_files',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    relativePath: text('relative_path').notNull(),
    sizeBytes: integer('size_bytes').notNull().default(0),
    mimeType: text('mime_type'),
    extension: text('extension'),
    durationSeconds: integer('duration_seconds'),
    checksumSha256: text('checksum_sha256'),
    isDeleted: integer('is_deleted', { mode: 'boolean' }).notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    userIdx: index('media_files_user_idx').on(table.userId),
    taskIdx: index('media_files_task_idx').on(table.taskId),
    deletedIdx: index('media_files_deleted_idx').on(table.isDeleted),
  }),
);

/* -------------------------------------------------------------------------- */
/* Download tickets                                                           */
/* -------------------------------------------------------------------------- */

export const downloadTickets = sqliteTable(
  'download_tickets',
  {
    /** SHA-256 hex of the opaque ticket handed to the client. */
    ticketHash: text('ticket_hash').primaryKey(),
    fileId: text('file_id')
      .notNull()
      .references(() => mediaFiles.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: text('expires_at').notNull(),
    usedAt: text('used_at'),
    createdAt: createdAt(),
  },
  (table) => ({
    fileIdx: index('download_tickets_file_idx').on(table.fileId),
    userIdx: index('download_tickets_user_idx').on(table.userId),
    expiresIdx: index('download_tickets_expires_idx').on(table.expiresAt),
  }),
);

/* -------------------------------------------------------------------------- */
/* IPTV                                                                       */
/* -------------------------------------------------------------------------- */

export const iptvSources = sqliteTable(
  'iptv_sources',
  {
    id: text('id').primaryKey(),
    /** `null` => global source managed by admins. */
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    type: text('type', { enum: ['m3u', 'txt', 'xtream'] })
      .notNull()
      .default('m3u'),
    url: text('url'),
    /** AES-free: Xtream credentials are stored but never serialised back out. */
    username: text('username'),
    password: text('password'),
    customProxy: text('custom_proxy'),
    channelCount: integer('channel_count').notNull().default(0),
    isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull().default(true),
    syncIntervalMinutes: integer('sync_interval_minutes').notNull().default(0),
    syncStatus: text('sync_status', { enum: ['idle', 'syncing', 'success', 'failed'] })
      .notNull()
      .default('idle'),
    lastSyncedAt: text('last_synced_at'),
    lastSyncError: text('last_sync_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    userIdx: index('iptv_sources_user_idx').on(table.userId),
  }),
);

export const iptvChannels = sqliteTable(
  'iptv_channels',
  {
    id: text('id').primaryKey(),
    sourceId: text('source_id')
      .notNull()
      .references(() => iptvSources.id, { onDelete: 'cascade' }),
    externalId: text('external_id').notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    logoUrl: text('logo_url'),
    groupTitle: text('group_title'),
    tvgId: text('tvg_id'),
    category: text('category'),
    isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    /** `unknown` until an availability check has actually probed the stream. */
    healthStatus: text('health_status', { enum: ['unknown', 'online', 'offline'] })
      .notNull()
      .default('unknown'),
    /** Round-trip time of the last successful probe, milliseconds. */
    latencyMs: integer('latency_ms'),
    /**
     * Average stream bitrate in kbps.
     *
     * Filled from data that was fetched anyway (a health-check manifest, or the
     * preview player's own segments), so displaying it costs no extra traffic.
     */
    bitrateKbps: integer('bitrate_kbps'),
    lastCheckedAt: text('last_checked_at'),
    /** Short, non-sensitive rejection reason (`HTTP 404`, `DNS lookup failed`). */
    lastCheckError: text('last_check_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    sourceIdx: index('iptv_channels_source_idx').on(table.sourceId),
    externalUnique: uniqueIndex('iptv_channels_source_external_unique').on(
      table.sourceId,
      table.externalId,
    ),
    nameIdx: index('iptv_channels_name_idx').on(table.name),
    sourceEnabledIdx: index('iptv_channels_source_enabled_idx').on(
      table.sourceId,
      table.isEnabled,
    ),
  }),
);

/* -------------------------------------------------------------------------- */
/* System settings (single row keyed by `id = 'default'`)                      */
/* -------------------------------------------------------------------------- */

export const systemSettings = sqliteTable('system_settings', {
  id: text('id').primaryKey(),
  urlMaskingEnabled: integer('url_masking_enabled', { mode: 'boolean' }).notNull().default(true),
  globalSpeedLimitKbps: integer('global_speed_limit_kbps').notNull().default(0),
  downloadSpeedLimitKbps: integer('download_speed_limit_kbps').notNull().default(0),
  defaultMaxConcurrentTasks: integer('default_max_concurrent_tasks').notNull().default(2),
  defaultStorageQuotaBytes: integer('default_storage_quota_bytes').notNull().default(0),
  registrationRequiresApproval: integer('registration_requires_approval', { mode: 'boolean' })
    .notNull()
    .default(true),
  iptvEnabled: integer('iptv_enabled', { mode: 'boolean' }).notNull().default(false),
  iptvAllowPrivateProxy: integer('iptv_allow_private_proxy', { mode: 'boolean' })
    .notNull()
    .default(false),
  updatedAt: updatedAt(),
});

/* -------------------------------------------------------------------------- */
/* Audit log                                                                  */
/* -------------------------------------------------------------------------- */

export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    username: text('username'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    detailsJson: text('details_json'),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    success: integer('success', { mode: 'boolean' }).notNull().default(true),
    createdAt: createdAt(),
  },
  (table) => ({
    userIdx: index('audit_logs_user_idx').on(table.userId),
    actionIdx: index('audit_logs_action_idx').on(table.action),
    createdIdx: index('audit_logs_created_idx').on(table.createdAt),
  }),
);

/* -------------------------------------------------------------------------- */
/* Task presets (not in the mandated table list, but required by the UI)      */
/* -------------------------------------------------------------------------- */

export const taskPresets = sqliteTable(
  'task_presets',
  {
    id: text('id').primaryKey(),
    /** `null` => system preset (read-only for non-admins). */
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    isSystem: integer('is_system', { mode: 'boolean' }).notNull().default(false),
    name: text('name').notNull(),
    description: text('description'),
    nameTemplate: text('name_template'),
    optionsJson: text('options_json').notNull().default('{}'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    userIdx: index('task_presets_user_idx').on(table.userId),
  }),
);

/* -------------------------------------------------------------------------- */
/* Scheduled recordings                                                       */
/* -------------------------------------------------------------------------- */

export const scheduledRecordings = sqliteTable(
  'scheduled_recordings',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    url: text('url').notNull(),
    channelId: text('channel_id'),
    scheduleType: text('schedule_type', { enum: ['once', 'daily', 'weekly', 'cron'] }).notNull(),
    runAt: text('run_at'),
    timeOfDay: text('time_of_day'),
    /** JSON array of weekdays (0 = Sunday); only used by `weekly`. */
    daysOfWeekJson: text('days_of_week_json'),
    cronExpr: text('cron_expr'),
    timezone: text('timezone').notNull().default('Asia/Shanghai'),
    durationSeconds: integer('duration_seconds').notNull().default(3600),
    groupId: text('group_id').references(() => taskGroups.id, { onDelete: 'set null' }),
    presetId: text('preset_id').references(() => taskPresets.id, { onDelete: 'set null' }),
    optionsJson: text('options_json').notNull().default('{}'),
    isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull().default(true),
    nextRunAt: text('next_run_at'),
    lastRunAt: text('last_run_at'),
    lastTaskId: text('last_task_id'),
    lastStatus: text('last_status', { enum: ['queued', 'success', 'failed', 'skipped'] }),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    userIdx: index('scheduled_recordings_user_idx').on(table.userId),
    dueIdx: index('scheduled_recordings_due_idx').on(table.isEnabled, table.nextRunAt),
  }),
);

/* -------------------------------------------------------------------------- */
/* Convenience row types                                                      */
/* -------------------------------------------------------------------------- */

export type UserGroupRow = typeof userGroups.$inferSelect;
export type UserRow = typeof users.$inferSelect;
export type RefreshTokenRow = typeof refreshTokens.$inferSelect;
export type GroupIptvAccessRow = typeof groupIptvAccess.$inferSelect;
export type TaskGroupRow = typeof taskGroups.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;
export type MediaFileRow = typeof mediaFiles.$inferSelect;
export type DownloadTicketRow = typeof downloadTickets.$inferSelect;
export type IptvSourceRow = typeof iptvSources.$inferSelect;
export type IptvChannelRow = typeof iptvChannels.$inferSelect;
export type SystemSettingsRow = typeof systemSettings.$inferSelect;
export type AuditLogRow = typeof auditLogs.$inferSelect;
export type TaskPresetRow = typeof taskPresets.$inferSelect;
export type ScheduledRecordingRow = typeof scheduledRecordings.$inferSelect;

/** `sql` is re-exported so callers do not need a second drizzle import. */
export { sql };
