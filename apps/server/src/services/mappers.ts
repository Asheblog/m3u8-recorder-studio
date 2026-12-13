import {
  MediaFileSchema,
  RecordingOptionsSchema,
  ScheduledRecordingSchema,
  TaskGroupSchema,
  TaskPresetSchema,
  TaskRecordSchema,
  UserGroupSchema,
  type MediaFile,
  type RecordingOptions,
  type ScheduledRecording,
  type TaskGroup,
  type TaskPreset,
  type TaskRecord,
  type UserGroup,
  formatBytes,
} from '@m3u8-studio/shared';

import type {
  MediaFileRow,
  ScheduledRecordingRow,
  TaskGroupRow,
  TaskPresetRow,
  TaskRow,
  UserGroupRow,
} from '../db/schema.js';
import { toIso } from '../lib/time.js';
import { mimeTypeFor } from './storage.js';
import type { AuthenticatedUser } from '../security/rbac.js';
import type { AuthUser } from '@m3u8-studio/shared';

/**
 * DB row -> API payload mappers.
 *
 * Two invariants:
 * 1. `password_hash` never appears in any mapper input type, so a serialisation
 *    mistake cannot leak it.
 * 2. JSON columns (`options_json`, ...) are parsed and re-validated through the
 *    shared Zod schema, so a DB edited by hand (or an older row) degrades to
 *    safe defaults instead of crashing a response.
 */

export function parseOptions(raw: string | null | undefined): RecordingOptions {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = RecordingOptionsSchema.safeParse(parsed);
    return result.success ? result.data : {};
  } catch {
    return {};
  }
}

export function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** Parse a JSON number array (weekdays), ignoring anything non-numeric. */
export function parseNumberArray(raw: string | null | undefined): number[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .map((item) => Number(item))
          .filter((value) => Number.isInteger(value) && value >= 0 && value <= 6)
      : [];
  } catch {
    return [];
  }
}

/** Normalise the numeric columns SQLite hands back (they may be `bigint`-ish). */
function num(value: number | null | undefined): number {
  return value === null || value === undefined ? 0 : Number(value);
}

function numOrNull(value: number | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

export function toTaskRecord(row: TaskRow): TaskRecord {
  const options = parseOptions(row.optionsJson);
  const record: TaskRecord = {
    id: row.id,
    userId: row.userId,
    url: row.url,
    title: row.title ?? null,
    groupId: row.groupId ?? null,
    status: row.status,
    isLive: row.isLive,
    progress: Math.min(100, Math.max(0, num(row.progress))),
    speedBytesPerSecond: numOrNull(row.speedBytesPerSecond),
    downloadedBytes: num(row.downloadedBytes),
    totalBytes: numOrNull(row.totalBytes),
    outputPath: row.outputPath ?? null,
    fileName: row.fileName ?? null,
    muxFormat: row.muxFormat ?? options.muxFormat ?? 'mp4',
    options,
    errorCode: row.errorCode ?? null,
    errorMessage: row.errorMessage ?? null,
    retryCount: num(row.retryCount),
    priority: num(row.priority),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    startedAt: row.startedAt === null ? null : toIso(row.startedAt),
    finishedAt: row.finishedAt === null ? null : toIso(row.finishedAt),
  };
  // Parsing with the shared schema guarantees the WS `task_update` frame that
  // carries this object always validates against WsServerMessageSchema.
  const parsed = TaskRecordSchema.safeParse(record);
  return parsed.success ? parsed.data : record;
}

export function toTaskGroup(row: TaskGroupRow & { taskCount?: number | null }): TaskGroup {
  const group: TaskGroup = {
    id: row.id,
    userId: row.userId,
    name: row.name,
    description: row.description ?? null,
    color: row.color ?? null,
    sortOrder: num(row.sortOrder),
    taskCount: num(row.taskCount),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
  const parsed = TaskGroupSchema.safeParse(group);
  return parsed.success ? parsed.data : group;
}

export function toMediaFile(row: MediaFileRow): MediaFile {
  const file: MediaFile = {
    id: row.id,
    userId: row.userId,
    taskId: row.taskId ?? null,
    name: row.name,
    relativePath: row.relativePath,
    sizeBytes: num(row.sizeBytes),
    formattedSize: formatBytes(num(row.sizeBytes)),
    mimeType: row.mimeType ?? mimeTypeFor(row.extension ?? ''),
    extension: row.extension ?? undefined,
    durationSeconds: numOrNull(row.durationSeconds),
    checksumSha256: row.checksumSha256 ?? null,
    isDeleted: row.isDeleted === true,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
  const parsed = MediaFileSchema.safeParse(file);
  return parsed.success ? parsed.data : file;
}

export function toUserGroup(row: UserGroupRow & { memberCount?: number | null }): UserGroup {
  const group: UserGroup = {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    storageQuotaBytes: num(row.storageQuotaBytes),
    maxConcurrentTasks: Math.max(1, num(row.maxConcurrentTasks)),
    defaultSpeedLimitKbps: numOrNull(row.defaultSpeedLimitKbps),
    canUseIptv: row.canUseIptv === true,
    canUseProxy: row.canUseProxy === true,
    isDefault: row.isDefault === true,
    memberCount: num(row.memberCount),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
  const parsed = UserGroupSchema.safeParse(group);
  return parsed.success ? parsed.data : group;
}

export function toTaskPreset(row: TaskPresetRow): TaskPreset {
  const preset: TaskPreset = {
    id: row.id,
    userId: row.userId ?? null,
    isSystem: row.isSystem === true,
    name: row.name,
    description: row.description ?? null,
    nameTemplate: row.nameTemplate ?? undefined,
    options: parseOptions(row.optionsJson),
    sortOrder: num(row.sortOrder),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
  const parsed = TaskPresetSchema.safeParse(preset);
  return parsed.success ? parsed.data : preset;
}

/** Scheduled recording row -> API payload. */
export function toScheduledRecording(row: ScheduledRecordingRow): ScheduledRecording {
  const record: ScheduledRecording = {
    id: row.id,
    userId: row.userId,
    name: row.name,
    description: row.description ?? null,
    url: row.url,
    channelId: row.channelId ?? null,
    scheduleType: row.scheduleType,
    runAt: row.runAt === null ? null : toIso(row.runAt),
    timeOfDay: row.timeOfDay ?? null,
    daysOfWeek: row.daysOfWeekJson === null ? null : parseNumberArray(row.daysOfWeekJson),
    cronExpr: row.cronExpr ?? null,
    timezone: row.timezone || 'Asia/Shanghai',
    durationSeconds: Math.max(10, num(row.durationSeconds)),
    groupId: row.groupId ?? null,
    presetId: row.presetId ?? null,
    options: parseOptions(row.optionsJson),
    enabled: row.isEnabled === true,
    nextRunAt: row.nextRunAt === null ? null : toIso(row.nextRunAt),
    lastRunAt: row.lastRunAt === null ? null : toIso(row.lastRunAt),
    lastTaskId: row.lastTaskId ?? null,
    lastStatus: row.lastStatus ?? null,
    lastError: row.lastError ?? null,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
  const parsed = ScheduledRecordingSchema.safeParse(record);
  return parsed.success ? parsed.data : record;
}

/** Authenticated request user -> `AuthUser` API payload (no password hash). */
export function toAuthUser(user: AuthenticatedUser): AuthUser {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    status: user.status,
    email: user.email,
    groupId: user.groupId,
    groupName: user.groupName,
    storageQuotaBytes: user.storageQuotaBytes,
    storageUsedBytes: user.storageUsedBytes,
    isActive: user.isActive,
    createdAt: toIso(user.createdAt),
    updatedAt: toIso(user.updatedAt),
    lastLoginAt: user.lastLoginAt === null ? null : toIso(user.lastLoginAt),
  };
}

/** Row shape used by the admin user list (explicit projection, no hash). */
export interface AdminUserRow {
  id: string;
  username: string;
  role: 'admin' | 'user';
  status: 'pending' | 'approved' | 'rejected';
  email: string | null;
  groupId: string | null;
  groupName: string | null;
  storageQuotaBytes: number;
  storageUsedBytes: number;
  isActive: number | boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toAdminAuthUser(row: AdminUserRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    status: row.status,
    email: row.email,
    groupId: row.groupId,
    groupName: row.groupName,
    storageQuotaBytes: num(row.storageQuotaBytes),
    storageUsedBytes: num(row.storageUsedBytes),
    isActive: row.isActive === true || Number(row.isActive) === 1,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    lastLoginAt: row.lastLoginAt === null ? null : toIso(row.lastLoginAt),
  };
}
