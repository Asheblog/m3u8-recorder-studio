/**
 * Typed API surface.
 *
 * Thin, one-function-per-endpoint wrappers over {@link apiClient}, all typed
 * with `@m3u8-studio/shared` so a server field rename breaks the build instead of
 * silently rendering `undefined`.
 *
 * Contract reference: `apps/server` (locked), envelopes:
 *   - success  → raw JSON body; list endpoints return a **bare array**
 *   - pagination total → `X-Total-Count` response header
 *   - failure  → `{ error: { code, message } }`
 */

import type {
  AdminCreateUser,
  AdminUpdateUser,
  AuditLog,
  AuthTokensResponse,
  AuthUser,
  BatchCreateTasks,
  CreateGroup,
  CreateIptvSource,
  CreateScheduledRecording,
  CreateTask,
  CreateTaskGroup,
  CreateTaskPreset,
  DownloadTicketResponse,
  GroupIptvAccess,
  HealthResponse,
  IptvChannel,
  IptvHealthCheckJob,
  IptvSource,
  LoginRequest,
  MediaFile,
  ProbeStreamRequest,
  ProbeStreamResponse,
  RecordingOptions,
  RegisterRequest,
  ScheduledRecording,
  StartIptvHealthCheck,
  StorageQuota,
  StorageUsage,
  SystemSettings,
  TaskGroup,
  TaskPreset,
  TaskRecord,
  TaskStatus,
  UpdateGroupIptvAccess,
  UpdateScheduledRecording,
  UpdateSystemSettings,
  UserGroup,
  UserRole,
  UserStatus,
} from '@m3u8-studio/shared';

import { apiClient } from './apiClient';
import { apiUrl, joinUrl } from './runtimeConfig';
import { endpoints } from './endpoints';

/* -------------------------------------------------------------------------- */
/* Shared response shapes                                                     */
/* -------------------------------------------------------------------------- */

/** `GET /api/tasks/stats` — drives the top status capsule. */
export interface TaskStats {
  runningCount: number;
  queuedCount: number;
  activeUserCount: number;
  totalSpeedBytesPerSecond: number;
  concurrentLimit: number;
  perUserConcurrentLimit: number;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
}

/** `GET /api/admin/stats` — the four KPI cards + extras. */
export interface AdminStats {
  totalUsers: number;
  activeUsers: number;
  pendingApprovals: number;
  totalTasks: number;
  activeTasks: number;
  queuedTasks: number;
  completedTasks: number;
  failedTasks: number;
  totalStorageUsedBytes: number;
  totalStorageQuotaBytes: number;
  iptvSourceCount: number;
  iptvChannelCount: number;
  uptimeSeconds: number;
  timestamp: string;
}

/** `GET /api/tasks/:id/logs` */
export interface TaskLogsResponse {
  taskId: string;
  status: TaskStatus;
  lines: string[];
}

/** `POST /api/tasks/groups/:id/stop` */
export interface GroupStopResult {
  stopped: number;
}

/** `POST /api/files/clean-temp` */
export interface CleanTempResult {
  freedBytes: number;
  removedDirs: number;
}

/** `GET /api/iptv/access/me` */
export interface IptvAccess {
  allowAllSources: boolean;
  sourceIds: string[];
  speedLimitKbps: number | null;
}

/** `POST /api/auth/register` when approvals are required. */
export interface RegisterPendingResponse {
  user: AuthUser;
  pending: true;
}

export type RegisterResponse = AuthTokensResponse | RegisterPendingResponse;

export function isPendingRegistration(
  response: RegisterResponse,
): response is RegisterPendingResponse {
  return (response as RegisterPendingResponse).pending === true;
}

export interface ListParams {
  limit?: number;
  offset?: number;
}

export interface TaskListParams extends ListParams {
  status?: TaskStatus | 'all';
  groupId?: string;
  q?: string;
}

export interface AdminTaskListParams extends ListParams {
  status?: TaskStatus | 'all';
  userId?: string;
}

export interface ChannelListParams extends ListParams {
  sourceId?: string;
  q?: string;
  groupTitle?: string;
  category?: string;
}

export interface UserListParams extends ListParams {
  q?: string;
  status?: UserStatus;
  role?: UserRole;
}

export interface AuditListParams extends ListParams {
  action?: string;
  userId?: string;
}

export interface FileListParams {
  q?: string;
  extension?: string;
  sort?: 'newest' | 'oldest' | 'largest' | 'smallest' | 'name';
}

/**
 * Drop empty filters so the server never receives `?status=` or `?q=`.
 *
 * Only the task status filter uses `all` as a sentinel. Searches and IPTV
 * categories can legitimately be named "all".
 */
function cleanParams(params: Record<string, string | number | undefined>): Record<
  string,
  string | number | undefined
> {
  const out: Record<string, string | number | undefined> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || (key === 'status' && value === 'all') || value === '') continue;
    out[key] = value;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Auth                                                                       */
/* -------------------------------------------------------------------------- */

export const authApi = {
  login(body: LoginRequest): Promise<AuthTokensResponse> {
    // Login must not carry a stale bearer token nor trigger a refresh.
    return apiClient.post<AuthTokensResponse>(endpoints.auth.login, body, { auth: false });
  },

  register(body: RegisterRequest): Promise<RegisterResponse> {
    return apiClient.post<RegisterResponse>(endpoints.auth.register, body, { auth: false });
  },

  me(): Promise<AuthUser> {
    return apiClient.get<AuthUser>(endpoints.auth.me);
  },

  quota(): Promise<StorageQuota> {
    return apiClient.get<StorageQuota>(endpoints.auth.quota);
  },

  /**
   * Explicit logout. The refresh-token rotation family is revoked server side;
   * the client clears tokens regardless of the outcome (see `authStore`).
   */
  logout(refreshToken: string | null): Promise<void> {
    return apiClient.post<void>(endpoints.auth.logout, { refreshToken }, { auth: false });
  },

  /** Self-service password change (requires the current password). */
  changePassword(body: { currentPassword: string; newPassword: string }): Promise<{ ok: true }> {
    return apiClient.post<{ ok: true }>(endpoints.auth.changePassword, body);
  },
};

/* -------------------------------------------------------------------------- */
/* Health                                                                    */
/* -------------------------------------------------------------------------- */

export const healthApi = {
  async get(): Promise<HealthResponse> {
    return apiClient.get<HealthResponse>(endpoints.health, { auth: false, timeoutMs: 8000 });
  },

  /**
   * Measure round-trip latency for the desktop titlebar capsule.
   * Resolves to `null` when the server is unreachable.
   */
  async probe(): Promise<{ ok: boolean; latencyMs: number | null; version: string | null }> {
    const startedAt = performance.now();
    try {
      const health = await healthApi.get();
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      return { ok: health.status !== 'error', latencyMs, version: health.version };
    } catch {
      return { ok: false, latencyMs: null, version: null };
    }
  },
};

/* -------------------------------------------------------------------------- */
/* Tasks                                                                     */
/* -------------------------------------------------------------------------- */

export const tasksApi = {
  list(params: TaskListParams = {}): Promise<TaskRecord[]> {
    return apiClient.get<TaskRecord[]>(endpoints.tasks.list, {
      query: cleanParams({
        status: params.status,
        groupId: params.groupId,
        limit: params.limit,
        offset: params.offset,
        q: params.q,
      }),
    });
  },

  create(body: CreateTask): Promise<TaskRecord> {
    return apiClient.post<TaskRecord>(endpoints.tasks.create, body);
  },

  /** All-or-nothing: returns every created task or throws. */
  createBatch(body: BatchCreateTasks): Promise<TaskRecord[]> {
    return apiClient.post<TaskRecord[]>(endpoints.tasks.batch, body);
  },

  detail(id: string): Promise<TaskRecord> {
    return apiClient.get<TaskRecord>(endpoints.tasks.detail(id));
  },

  update(
    id: string,
    patch: Partial<Pick<CreateTask, 'title' | 'groupId' | 'priority' | 'options'>>,
  ): Promise<TaskRecord> {
    return apiClient.patch<TaskRecord>(endpoints.tasks.detail(id), patch);
  },

  remove(id: string, opts: { deleteFiles?: boolean } = {}): Promise<void> {
    // `deleteFiles` also wipes the produced media file and the temp segment tree;
    // without it the finished recording stays in the media library.
    return apiClient.delete<void>(endpoints.tasks.detail(id), {
      ...(opts.deleteFiles === true ? { query: { deleteFiles: 'true' } } : {}),
    });
  },

  stop(id: string): Promise<TaskRecord> {
    return apiClient.post<TaskRecord>(endpoints.tasks.stop(id));
  },

  retry(id: string): Promise<TaskRecord> {
    return apiClient.post<TaskRecord>(endpoints.tasks.retry(id));
  },

  logs(id: string, limit = 1000): Promise<TaskLogsResponse> {
    return apiClient.get<TaskLogsResponse>(endpoints.tasks.logs(id), { query: { limit } });
  },

  stats(): Promise<TaskStats> {
    return apiClient.get<TaskStats>(endpoints.tasks.stats);
  },

  /**
   * Inspect a stream for selectable qualities.
   *
   * Never used as a gate: a probe failure (or an `unreachable` answer) means the
   * caller records the default quality rather than showing an error. A short
   * timeout keeps the click responsive — the recorder re-reads the manifest
   * itself anyway, so this is an optimisation for the prompt, not the download.
   */
  probeStream(body: ProbeStreamRequest): Promise<ProbeStreamResponse> {
    return apiClient.post<ProbeStreamResponse>(endpoints.tasks.probeStream, body, {
      timeoutMs: 4000,
    });
  },
};

/* -------------------------------------------------------------------------- */
/* Task groups + presets                                                     */
/* -------------------------------------------------------------------------- */

export const taskGroupsApi = {
  list(): Promise<TaskGroup[]> {
    return apiClient.get<TaskGroup[]>(endpoints.tasks.groups);
  },

  create(body: CreateTaskGroup): Promise<TaskGroup> {
    return apiClient.post<TaskGroup>(endpoints.tasks.groups, body);
  },

  update(id: string, patch: Partial<CreateTaskGroup>): Promise<TaskGroup> {
    return apiClient.put<TaskGroup>(endpoints.tasks.group(id), patch);
  },

  remove(id: string): Promise<void> {
    return apiClient.delete<void>(endpoints.tasks.group(id));
  },

  /** Stop every running task in the group; tasks are detached, not deleted. */
  stop(id: string): Promise<GroupStopResult> {
    return apiClient.post<GroupStopResult>(endpoints.tasks.groupStop(id));
  },
};

export const presetsApi = {
  list(): Promise<TaskPreset[]> {
    return apiClient.get<TaskPreset[]>(endpoints.presets.list);
  },

  create(body: CreateTaskPreset): Promise<TaskPreset> {
    return apiClient.post<TaskPreset>(endpoints.presets.list, body);
  },

  update(id: string, patch: Partial<CreateTaskPreset>): Promise<TaskPreset> {
    return apiClient.patch<TaskPreset>(endpoints.presets.detail(id), patch);
  },

  /** System presets are read-only and answer `403 FORBIDDEN`. */
  remove(id: string): Promise<void> {
    return apiClient.delete<void>(endpoints.presets.detail(id));
  },
};

/* -------------------------------------------------------------------------- */
/* IPTV                                                                      */
/* -------------------------------------------------------------------------- */

export const iptvApi = {
  listSources(): Promise<IptvSource[]> {
    return apiClient.get<IptvSource[]>(endpoints.iptv.sources);
  },

  createSource(body: CreateIptvSource): Promise<IptvSource> {
    return apiClient.post<IptvSource>(endpoints.admin.iptvSources, body);
  },

  updateSource(id: string, body: Partial<CreateIptvSource>): Promise<IptvSource> {
    return apiClient.put<IptvSource>(endpoints.admin.iptvSource(id), body);
  },

  removeSource(id: string): Promise<void> {
    return apiClient.delete<void>(endpoints.admin.iptvSource(id));
  },

  /** Re-fetch the playlist from upstream (SPEC verb `refresh`). */
  refreshSource(id: string): Promise<IptvSource> {
    return apiClient.post<IptvSource>(endpoints.iptv.refreshSource(id));
  },

  listChannels(params: ChannelListParams = {}): Promise<IptvChannel[]> {
    return apiClient.get<IptvChannel[]>(endpoints.iptv.channels, {
      query: cleanParams({
        sourceId: params.sourceId,
        q: params.q,
        groupTitle: params.groupTitle,
        category: params.category,
        limit: params.limit,
        offset: params.offset,
      }),
    });
  },

  /** Distinct group titles + total channel count, across every page. */
  listChannelGroups(params: Pick<ChannelListParams, 'sourceId' | 'q' | 'groupTitle'> = {}): Promise<{
    groups: string[];
    total: number;
  }> {
    return apiClient.get<{ groups: string[]; total: number }>(endpoints.iptv.channelGroups, {
      query: cleanParams(params),
    });
  },

  /** Server derives url/title per channel and returns the created tasks. */
  recordChannels(channelIds: string[], options?: RecordingOptions): Promise<TaskRecord[]> {
    return apiClient.post<TaskRecord[]>(endpoints.iptv.recordChannels, {
      channelIds,
      ...(options === undefined ? {} : { options }),
    });
  },

  myAccess(): Promise<IptvAccess> {
    return apiClient.get<IptvAccess>(endpoints.iptv.myAccess);
  },

  /**
   * Persist a bitrate the preview player measured from its own segments.
   *
   * This is a *telemetry* write, not a user action: a manifest that declares no
   * bandwidth (raw MPEG-TS, chunked HLS) can only be sized by watching the
   * playback it is already downloading, so the observation is worth keeping.
   */
  reportChannelBitrate(id: string, bitrateKbps: number): Promise<IptvChannel> {
    return apiClient.patch<IptvChannel>(endpoints.iptv.channelBitrate(id), { bitrateKbps });
  },

  /**
   * Proxy URL for a channel logo.
   *
   * The route is auth-protected and SSRF-checked. `<img>` cannot send an
   * `Authorization` header, so the token travels as a query parameter — which
   * this route explicitly accepts and the server masks in its logs.
   */
  imageProxyUrl(rawUrl: string, token: string | null): string {
    const target = joinUrl(apiUrl(''), `${endpoints.iptv.imageProxy}?url=${encodeURIComponent(rawUrl)}`);
    if (token === null || token === '') return target;
    return `${target}&token=${encodeURIComponent(token)}`;
  },

  /** Request a channel-scoped media URL without exposing the API bearer token. */
  async streamProxyUrl(channelId: string, signal?: AbortSignal): Promise<string> {
    const baseUrl = apiUrl('');
    const { url } = await apiClient.post<{ url: string }>(
      endpoints.iptv.streamTicket,
      { channelId },
      { signal },
    );
    return joinUrl(baseUrl, url);
  },

  /**
   * Start a bulk availability sweep.
   *
   * Answers `202` with the job snapshot; callers poll {@link getHealthCheck}
   * rather than holding one long request open. `excludeUnavailable` defaults to
   * `true` server-side, i.e. dead channels are disabled as the sweep progresses.
   */
  startHealthCheck(body: Partial<StartIptvHealthCheck> = {}): Promise<IptvHealthCheckJob> {
    return apiClient.post<IptvHealthCheckJob>(endpoints.iptv.healthCheck, body, { timeoutMs: 20_000 });
  },

  /** Latest sweep for this account (`job: null` before the first one). */
  getHealthCheck(signal?: AbortSignal): Promise<{ job: IptvHealthCheckJob | null }> {
    return apiClient.get<{ job: IptvHealthCheckJob | null }>(endpoints.iptv.healthCheck, {
      signal,
      timeoutMs: 15_000,
    });
  },

  cancelHealthCheck(jobId: string): Promise<IptvHealthCheckJob> {
    return apiClient.post<IptvHealthCheckJob>(endpoints.iptv.cancelHealthCheck(jobId));
  },

  /** Re-enable every channel a sweep disabled for this source. */
  restoreSourceChannels(id: string): Promise<{ restored: number; source: IptvSource }> {
    return apiClient.post<{ restored: number; source: IptvSource }>(
      endpoints.iptv.restoreSourceChannels(id),
    );
  },
};

/* -------------------------------------------------------------------------- */
/* Files                                                                     */
/* -------------------------------------------------------------------------- */

export const filesApi = {
  list(params: FileListParams = {}): Promise<MediaFile[]> {
    return apiClient.get<MediaFile[]>(endpoints.files.list, { query: cleanParams({ ...params }) });
  },

  remove(id: string): Promise<void> {
    return apiClient.delete<void>(endpoints.files.detail(id));
  },

  /** Short-lived, single-use ticket whose URL already embeds the credential. */
  ticket(id: string): Promise<DownloadTicketResponse> {
    return apiClient.post<DownloadTicketResponse>(endpoints.files.ticket(id));
  },

  usage(): Promise<StorageUsage> {
    return apiClient.get<StorageUsage>(endpoints.files.storage);
  },

  cleanTemp(): Promise<CleanTempResult> {
    return apiClient.post<CleanTempResult>(endpoints.files.cleanTemp);
  },

  /**
   * Resolve a ticket URL into something an `<a href>` / `window.open` can use.
   * The server returns an absolute URL; we defensively re-absolutise relative
   * ones against the active server so a reverse-proxied deployment still works.
   */
  absoluteDownloadUrl(ticketUrl: string, inline = false): string {
    const absolute = /^https?:\/\//i.test(ticketUrl) ? ticketUrl : apiUrl(ticketUrl);
    if (!inline) return absolute;
    return `${absolute}${absolute.includes('?') ? '&' : '?'}inline=1`;
  },
};

/* -------------------------------------------------------------------------- */
/* Admin                                                                     */
/* -------------------------------------------------------------------------- */

export const adminApi = {
  listUsers(params: UserListParams = {}): Promise<AuthUser[]> {
    return apiClient.get<AuthUser[]>(endpoints.admin.users, { query: cleanParams({ ...params }) });
  },

  listPendingUsers(): Promise<AuthUser[]> {
    return apiClient.get<AuthUser[]>(endpoints.admin.pendingUsers);
  },

  /** `identifier` accepts a username or an id. */
  createUser(body: AdminCreateUser): Promise<AuthUser> {
    return apiClient.post<AuthUser>(endpoints.admin.users, body);
  },

  updateUser(identifier: string, body: AdminUpdateUser): Promise<AuthUser> {
    return apiClient.patch<AuthUser>(endpoints.admin.user(identifier), body);
  },

  deleteUser(identifier: string): Promise<void> {
    return apiClient.delete<void>(endpoints.admin.user(identifier));
  },

  approveUser(identifier: string): Promise<AuthUser> {
    return apiClient.post<AuthUser>(endpoints.admin.approveUser(identifier));
  },

  rejectUser(identifier: string): Promise<AuthUser> {
    return apiClient.post<AuthUser>(endpoints.admin.rejectUser(identifier));
  },

  listGroups(): Promise<UserGroup[]> {
    return apiClient.get<UserGroup[]>(endpoints.admin.groups);
  },

  createGroup(body: CreateGroup): Promise<UserGroup> {
    return apiClient.post<UserGroup>(endpoints.admin.groups, body);
  },

  updateGroup(id: string, body: Partial<CreateGroup>): Promise<UserGroup> {
    return apiClient.patch<UserGroup>(endpoints.admin.group(id), body);
  },

  deleteGroup(id: string): Promise<void> {
    return apiClient.delete<void>(endpoints.admin.group(id));
  },

  getGroupIptvAccess(id: string): Promise<GroupIptvAccess> {
    return apiClient.get<GroupIptvAccess>(endpoints.admin.groupIptvAccess(id));
  },

  setGroupIptvAccess(id: string, body: UpdateGroupIptvAccess): Promise<GroupIptvAccess> {
    return apiClient.put<GroupIptvAccess>(endpoints.admin.groupIptvAccess(id), body);
  },

  listAllTasks(params: AdminTaskListParams = {}): Promise<TaskRecord[]> {
    return apiClient.get<TaskRecord[]>(endpoints.admin.tasks, {
      query: cleanParams({
        status: params.status,
        userId: params.userId,
        limit: params.limit,
        offset: params.offset,
      }),
    });
  },

  stopTask(id: string): Promise<TaskRecord> {
    return apiClient.post<TaskRecord>(endpoints.admin.stopTask(id));
  },

  getSettings(): Promise<SystemSettings> {
    return apiClient.get<SystemSettings>(endpoints.admin.settings);
  },

  updateSettings(body: UpdateSystemSettings): Promise<SystemSettings> {
    return apiClient.patch<SystemSettings>(endpoints.admin.settings, body);
  },

  listAuditLogs(params: AuditListParams = {}): Promise<AuditLog[]> {
    return apiClient.get<AuditLog[]>(endpoints.admin.auditLogs, { query: cleanParams({ ...params }) });
  },

  stats(): Promise<AdminStats> {
    return apiClient.get<AdminStats>(endpoints.admin.stats);
  },
};

/* -------------------------------------------------------------------------- */
/* Admin — IPTV sources, global files, temp dirs, maintenance                */
/* -------------------------------------------------------------------------- */

export interface AdminMediaFile extends MediaFile {
  username?: string | null;
}

export interface AdminTempDir {
  userId: string;
  taskId: string;
  relativePath: string;
  sizeBytes: number;
  updatedAt: string;
  active: boolean;
  username: string | null;
  taskTitle: string | null;
  taskStatus: TaskStatus | null;
}

export interface MaintenanceCleanupResult {
  freedBytes: number;
  removedDirs: number;
  prunedAuditRows: number;
  prunedTickets: number;
  storageReport: string;
}

export interface AdminFileListParams {
  q?: string;
  userId?: string;
  extension?: string;
  sort?: 'newest' | 'oldest' | 'largest' | 'smallest' | 'name';
  limit?: number;
  offset?: number;
}

export const iptvAdminApi = {
  list(): Promise<IptvSource[]> {
    return apiClient.get<IptvSource[]>(endpoints.admin.iptvSources);
  },
  create(body: CreateIptvSource): Promise<IptvSource> {
    return apiClient.post<IptvSource>(endpoints.admin.iptvSources, body);
  },
  update(id: string, body: Omit<Partial<CreateIptvSource>, 'type'>): Promise<IptvSource> {
    return apiClient.patch<IptvSource>(endpoints.admin.iptvSource(id), body);
  },
  remove(id: string): Promise<void> {
    return apiClient.delete<void>(endpoints.admin.iptvSource(id));
  },
  /**
   * Import the built-in subscriptions shipped with this build.
   *
   * Idempotent by URL, so pressing it on an existing deployment only adds the
   * sources that are genuinely missing.
   */
  seedDefaults(): Promise<{ added: number; sources: IptvSource[] }> {
    return apiClient.post<{ added: number; sources: IptvSource[] }>(
      endpoints.admin.iptvSeedDefaults,
      {},
    );
  },
};

/* -------------------------------------------------------------------------- */
/* 定时录制 (scheduled recordings)                                            */
/* -------------------------------------------------------------------------- */

export interface RunScheduleNowResult {
  schedule: ScheduledRecording;
  taskId: string | null;
  task: TaskRecord | null;
}

export const schedulesApi = {
  list(params: { all?: boolean } = {}): Promise<ScheduledRecording[]> {
    return apiClient.get<ScheduledRecording[]>(endpoints.schedules.list, {
      query: params.all === true ? { all: 'true' } : undefined,
    });
  },

  create(body: CreateScheduledRecording): Promise<ScheduledRecording> {
    return apiClient.post<ScheduledRecording>(endpoints.schedules.create, body);
  },

  update(id: string, patch: UpdateScheduledRecording): Promise<ScheduledRecording> {
    return apiClient.patch<ScheduledRecording>(endpoints.schedules.detail(id), patch);
  },

  remove(id: string): Promise<void> {
    return apiClient.delete<void>(endpoints.schedules.detail(id));
  },

  runNow(id: string, durationSeconds?: number): Promise<RunScheduleNowResult> {
    return apiClient.post<RunScheduleNowResult>(endpoints.schedules.runNow(id), {
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
    });
  },
};

export const adminStorageApi = {
  listFiles(params: AdminFileListParams = {}): Promise<AdminMediaFile[]> {
    return apiClient.get<AdminMediaFile[]>(endpoints.admin.files, {
      query: cleanParams({
        q: params.q,
        userId: params.userId,
        extension: params.extension,
        sort: params.sort,
        limit: params.limit,
        offset: params.offset,
      }),
    });
  },
  deleteFile(id: string): Promise<void> {
    return apiClient.delete<void>(endpoints.admin.file(id));
  },
  listTempDirs(): Promise<AdminTempDir[]> {
    return apiClient.get<AdminTempDir[]>(endpoints.admin.tempDirs);
  },
  deleteTempDir(userId: string, taskId: string): Promise<{ freedBytes: number; removed: boolean }> {
    return apiClient.delete<{ freedBytes: number; removed: boolean }>(
      endpoints.admin.tempDir(userId, taskId),
    );
  },
  runMaintenanceCleanup(): Promise<MaintenanceCleanupResult> {
    return apiClient.post<MaintenanceCleanupResult>(endpoints.admin.maintenanceCleanup);
  },
};
