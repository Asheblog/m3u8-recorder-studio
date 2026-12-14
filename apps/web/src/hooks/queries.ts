/**
 * Domain hooks — one module per resource, all built on TanStack Query.
 *
 * Conventions:
 *   - every query is keyed from {@link queryKeys} so WS-driven invalidation and
 *     hooks cannot drift apart;
 *   - every mutation invalidates precisely what it touched (no `invalidateAll`);
 *   - mutations never swallow errors: callers decide whether to toast, so the
 *     same mutation can be silent in a batch loop and loud in a single action.
 */

import { useEffect, useMemo } from 'react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  AdminCreateUser,
  AdminUpdateUser,
  AuthUser,
  BatchCreateTasks,
  CreateGroup,
  CreateScheduledRecording,
  CreateTask,
  CreateTaskPreset,
  GroupIptvAccess,
  IptvChannel,
  IptvHealthCheckJob,
  IptvSource,
  MediaFile,
  RecordingOptions,
  ScheduledRecording,
  StartIptvHealthCheck,
  SystemSettings,
  TaskGroup,
  TaskPreset,
  TaskRecord,
  UpdateGroupIptvAccess,
  UpdateScheduledRecording,
  UpdateSystemSettings,
  UserGroup,
} from '@m3u8-studio/shared';

import {
  adminApi,
  adminStorageApi,
  authApi,
  filesApi,
  iptvApi,
  iptvAdminApi,
  presetsApi,
  schedulesApi,
  taskGroupsApi,
  tasksApi,
  type AdminFileListParams,
  type AdminStats,
  type AdminTaskListParams,
  type AuditListParams,
  type ChannelListParams,
  type CleanTempResult,
  type FileListParams,
  type IptvAccess,
  type RunScheduleNowResult,
  type TaskListParams,
  type TaskLogsResponse,
  type TaskStats,
  type UserListParams,
} from '@/lib/api';
import { queryKeys } from '@/lib/queryClient';
import { forgetTaskCache } from '@/lib/wsBridge';
import { useAuthStore } from '@/stores/authStore';

/* -------------------------------------------------------------------------- */
/* Tasks                                                                     */
/* -------------------------------------------------------------------------- */

export function useTasks(params: TaskListParams = {}): UseQueryResult<TaskRecord[]> {
  // Stable key: the params object literal changes identity every render.
  const key = useMemo(
    () => ({
      status: params.status ?? 'all',
      groupId: params.groupId ?? null,
      q: params.q ?? '',
      limit: params.limit ?? null,
      offset: params.offset ?? null,
    }),
    [params.status, params.groupId, params.q, params.limit, params.offset],
  );

  return useQuery({
    queryKey: queryKeys.tasks.list(key),
    queryFn: () => tasksApi.list(params),
    // Live data also arrives over WS; polling is the safety net for a dropped
    // socket, not the primary source.
    refetchInterval: 15_000,
    placeholderData: (previous) => previous,
  });
}

export function useTaskStats(): UseQueryResult<TaskStats> {
  return useQuery({
    queryKey: queryKeys.tasks.stats,
    queryFn: () => tasksApi.stats(),
    refetchInterval: 5_000,
  });
}

export function useTask(id: string | null): UseQueryResult<TaskRecord> {
  return useQuery({
    queryKey: queryKeys.tasks.detail(id ?? ''),
    queryFn: () => tasksApi.detail(id as string),
    enabled: id !== null,
  });
}

export function useTaskLogs(id: string | null, limit = 1000): UseQueryResult<TaskLogsResponse> {
  return useQuery({
    queryKey: queryKeys.tasks.logs(id ?? ''),
    queryFn: () => tasksApi.logs(id as string, limit),
    enabled: id !== null,
    // Only a fallback for a dead WebSocket: never poll aggressively.
    staleTime: 30_000,
  });
}

export function useCreateTask(): UseMutationResult<TaskRecord, Error, CreateTask> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateTask) => tasksApi.create(body),
    onSuccess: (task) => {
      queryClient.setQueryData(queryKeys.tasks.detail(task.id), task);
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.quota });
    },
  });
}

export function useCreateTaskBatch(): UseMutationResult<TaskRecord[], Error, BatchCreateTasks> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: BatchCreateTasks) => tasksApi.createBatch(body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.quota });
    },
  });
}

export function useStopTask(): UseMutationResult<TaskRecord, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => tasksApi.stop(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
    },
  });
}

export function useRetryTask(): UseMutationResult<TaskRecord, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => tasksApi.retry(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
    },
  });
}

export function useDeleteTask(): UseMutationResult<
  void,
  Error,
  string | { id: string; deleteFiles?: boolean }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: string | { id: string; deleteFiles?: boolean }) => {
      const id = typeof input === 'string' ? input : input.id;
      const deleteFiles = typeof input === 'string' ? false : input.deleteFiles === true;
      return tasksApi.remove(id, { deleteFiles });
    },
    onSuccess: (_result, input) => {
      const id = typeof input === 'string' ? input : input.id;
      forgetTaskCache(id);
      queryClient.removeQueries({ queryKey: queryKeys.tasks.detail(id) });
      queryClient.removeQueries({ queryKey: queryKeys.tasks.logs(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.quota });
      // A physical delete also changes the media library.
      void queryClient.invalidateQueries({ queryKey: queryKeys.files.all });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Task groups + presets                                                     */
/* -------------------------------------------------------------------------- */

export function useTaskGroups(): UseQueryResult<TaskGroup[]> {
  return useQuery({
    queryKey: queryKeys.taskGroups.all,
    queryFn: () => taskGroupsApi.list(),
    staleTime: 30_000,
  });
}

export function useCreateTaskGroup(): UseMutationResult<
  TaskGroup,
  Error,
  Parameters<typeof taskGroupsApi.create>[0]
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: Parameters<typeof taskGroupsApi.create>[0]) => taskGroupsApi.create(body),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.taskGroups.all }),
  });
}

export function useUpdateTaskGroup(): UseMutationResult<
  TaskGroup,
  Error,
  { id: string; patch: Parameters<typeof taskGroupsApi.update>[1] }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }) => taskGroupsApi.update(id, patch),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.taskGroups.all }),
  });
}

export function useDeleteTaskGroup(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => taskGroupsApi.remove(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.taskGroups.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
    },
  });
}

export function useStopTaskGroup(): UseMutationResult<{ stopped: number }, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => taskGroupsApi.stop(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.taskGroups.all });
    },
  });
}

export function usePresets(): UseQueryResult<TaskPreset[]> {
  return useQuery({
    queryKey: queryKeys.presets.all,
    queryFn: () => presetsApi.list(),
    staleTime: 60_000,
  });
}

export function useCreatePreset(): UseMutationResult<TaskPreset, Error, CreateTaskPreset> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateTaskPreset) => presetsApi.create(body),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.presets.all }),
  });
}

export function useDeletePreset(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => presetsApi.remove(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.presets.all }),
  });
}

export function useUpdatePreset(): UseMutationResult<
  TaskPreset,
  Error,
  { id: string; patch: Partial<CreateTaskPreset> }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }) => presetsApi.update(id, patch),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.presets.all }),
  });
}

export function useChangePassword(): UseMutationResult<
  { ok: true },
  Error,
  { currentPassword: string; newPassword: string }
> {
  return useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) =>
      authApi.changePassword(body),
  });
}

/* ---- Admin storage (global files + temp dirs + cleanup) ------------------- */

export function useAdminFiles(
  params: AdminFileListParams = {},
): UseQueryResult<Awaited<ReturnType<typeof adminStorageApi.listFiles>>> {
  const key = useMemo(
    () => ({
      q: params.q ?? '',
      extension: params.extension ?? '',
      sort: params.sort ?? '',
      userId: params.userId ?? '',
      limit: params.limit ?? null,
      offset: params.offset ?? null,
    }),
    [params.q, params.extension, params.sort, params.userId, params.limit, params.offset],
  );
  return useQuery({
    queryKey: queryKeys.admin.files(key),
    queryFn: () => adminStorageApi.listFiles(params),
    staleTime: 10_000,
    placeholderData: (previous) => previous,
  });
}

export function useAdminDeleteFile(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => adminStorageApi.deleteFile(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'files'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    },
  });
}

export function useAdminTempDirs(): UseQueryResult<Awaited<ReturnType<typeof adminStorageApi.listTempDirs>>> {
  return useQuery({
    queryKey: queryKeys.admin.tempDirs,
    queryFn: () => adminStorageApi.listTempDirs(),
    refetchInterval: 15_000,
  });
}

export function useAdminDeleteTempDir(): UseMutationResult<
  { freedBytes: number; removed: boolean },
  Error,
  { userId: string; taskId: string }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, taskId }) => adminStorageApi.deleteTempDir(userId, taskId),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.admin.tempDirs }),
  });
}

export function useAdminMaintenanceCleanup(): UseMutationResult<
  Awaited<ReturnType<typeof adminStorageApi.runMaintenanceCleanup>>,
  Error,
  void
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => adminStorageApi.runMaintenanceCleanup(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.tempDirs });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'files'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.files.usage });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* IPTV                                                                      */
/* -------------------------------------------------------------------------- */

export function useIptvSources(): UseQueryResult<IptvSource[]> {
  return useQuery({
    queryKey: queryKeys.iptv.sources,
    queryFn: () => iptvApi.listSources(),
    staleTime: 30_000,
  });
}

export function useIptvChannels(
  params: ChannelListParams,
  options: { enabled?: boolean } = {},
): UseQueryResult<IptvChannel[]> {
  const key = useMemo(
    () => ({
      sourceId: params.sourceId ?? null,
      q: params.q ?? '',
      groupTitle: params.groupTitle ?? null,
      category: params.category ?? null,
      limit: params.limit ?? null,
      offset: params.offset ?? null,
    }),
    [params.sourceId, params.q, params.groupTitle, params.category, params.limit, params.offset],
  );

  return useQuery({
    queryKey: queryKeys.iptv.channels(key),
    queryFn: () => iptvApi.listChannels(params),
    enabled: options.enabled ?? true,
    staleTime: 20_000,
    placeholderData: (previous) => previous,
  });
}

/**
 * Persist a bitrate the preview player measured while playing.
 *
 * The response is written straight into every cached channel page instead of
 * invalidating them: the user is watching a live stream, so a background
 * refetch would be wasted traffic for a field that only this one row changed.
 */
export function useReportChannelBitrate(): UseMutationResult<
  IptvChannel,
  Error,
  { id: string; bitrateKbps: number }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, bitrateKbps }) => iptvApi.reportChannelBitrate(id, bitrateKbps),
    onSuccess: (updated) => {
      queryClient.setQueriesData<IptvChannel[]>({ queryKey: ['iptv', 'channels'] }, (rows) =>
        rows?.map((row) => (row.id === updated.id ? { ...row, bitrateKbps: updated.bitrateKbps } : row)),
      );
    },
  });
}

export function useIptvStreamTicket(channelId: string | null): UseQueryResult<string> {
  return useQuery({
    queryKey: queryKeys.iptv.streamTicket(channelId),
    queryFn: ({ signal }) => iptvApi.streamProxyUrl(channelId!, signal),
    enabled: channelId !== null,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}

export function useIptvChannelGroups(
  params: NonNullable<Parameters<typeof iptvApi.listChannelGroups>[0]>,
  options: { enabled?: boolean } = {},
): UseQueryResult<{ groups: string[]; total: number }> {
  const key = useMemo(
    () => ({ sourceId: params.sourceId ?? null, q: params.q ?? '', groupTitle: params.groupTitle ?? '' }),
    [params.sourceId, params.q, params.groupTitle],
  );
  return useQuery({
    queryKey: queryKeys.iptv.channelGroups(key),
    queryFn: () => iptvApi.listChannelGroups(params),
    enabled: options.enabled ?? true,
    staleTime: 20_000,
    placeholderData: (previous) => previous,
  });
}

/* ---- Availability checks (快速验源) --------------------------------------- */

/**
 * Poll the active availability sweep.
 *
 * Polling only runs while a job is `running`: a finished job is a static
 * snapshot, so re-fetching it every second would be pure noise.
 */
export function useIptvHealthCheckStatus(
  options: { enabled?: boolean } = {},
): UseQueryResult<{ job: IptvHealthCheckJob | null }> {
  const queryClient = useQueryClient();
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const enabled = options.enabled ?? true;
  const result = useQuery({
    queryKey: queryKeys.iptv.healthCheck(userId),
    queryFn: ({ signal }) => iptvApi.getHealthCheck(signal),
    enabled,
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.job?.status === 'running' ? 1_000 : false),
  });
  const id = result.data?.job?.id;
  const status = result.data?.job?.status;
  const excluded = result.data?.job?.excluded ?? 0;
  useEffect(() => {
    // Counts and badges are in separate queries; refresh after persisted
    // exclusions or any terminal snapshot (including partial results).
    if (enabled && id !== undefined && (excluded > 0 || status !== 'running')) {
      invalidateIptvAll(queryClient);
    }
  }, [queryClient, enabled, id, status, excluded]);
  return result;
}

/** Start a sweep. `excludeUnavailable` defaults to `true` on the server. */
export function useStartIptvHealthCheck(): UseMutationResult<
  IptvHealthCheckJob,
  Error,
  Partial<StartIptvHealthCheck>
> {
  const queryClient = useQueryClient();
  const userId = useAuthStore((state) => state.user?.id ?? null);
  return useMutation({
    mutationFn: (body: Partial<StartIptvHealthCheck>) => iptvApi.startHealthCheck(body),
    onSuccess: (job) => setIptvHealthCheckJob(queryClient, userId, job),
  });
}

export function useCancelIptvHealthCheck(): UseMutationResult<IptvHealthCheckJob, Error, string> {
  const queryClient = useQueryClient();
  const userId = useAuthStore((state) => state.user?.id ?? null);
  return useMutation({
    mutationFn: (jobId: string) => iptvApi.cancelHealthCheck(jobId),
    onSuccess: (job) => setIptvHealthCheckJob(queryClient, userId, job),
  });
}

async function setIptvHealthCheckJob(
  queryClient: ReturnType<typeof useQueryClient>, userId: string | null, job: IptvHealthCheckJob,
): Promise<void> {
  const queryKey = queryKeys.iptv.healthCheck(userId);
  // A poll started before the mutation must not overwrite the newer snapshot.
  await queryClient.cancelQueries({ queryKey, exact: true });
  queryClient.setQueryData(queryKey, { job });
}

/** Undo an exclusion pass for one source. */
export function useRestoreIptvSourceChannels(): UseMutationResult<
  { restored: number; source: IptvSource },
  Error,
  string
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => iptvApi.restoreSourceChannels(id),
    onSuccess: () => invalidateIptvAll(queryClient),
  });
}

/* ---- Admin IPTV source management ---------------------------------------- */

export function useAdminIptvSources(): UseQueryResult<IptvSource[]> {
  return useQuery({
    queryKey: queryKeys.admin.iptvSources,
    queryFn: () => iptvAdminApi.list(),
    staleTime: 30_000,
  });
}

function invalidateIptvAll(queryClient: ReturnType<typeof useQueryClient>): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.admin.iptvSources });
  void queryClient.invalidateQueries({ queryKey: queryKeys.iptv.sources });
  void queryClient.invalidateQueries({ queryKey: ['iptv', 'channels'] });
  void queryClient.invalidateQueries({ queryKey: ['iptv', 'groups'] });
  void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
}

export function useCreateIptvSource(): UseMutationResult<IptvSource, Error, Parameters<typeof iptvAdminApi.create>[0]> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: Parameters<typeof iptvAdminApi.create>[0]) => iptvAdminApi.create(body),
    onSuccess: () => invalidateIptvAll(queryClient),
  });
}

export function useUpdateIptvSource(): UseMutationResult<
  IptvSource,
  Error,
  { id: string; body: Parameters<typeof iptvAdminApi.update>[1] }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }) => iptvAdminApi.update(id, body),
    onSuccess: () => invalidateIptvAll(queryClient),
  });
}

export function useDeleteIptvSource(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => iptvAdminApi.remove(id),
    onSuccess: () => invalidateIptvAll(queryClient),
  });
}

/** Import the built-in subscriptions shipped with this build (idempotent). */
export function useSeedDefaultIptvSources(): UseMutationResult<
  { added: number; sources: IptvSource[] },
  Error,
  void
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => iptvAdminApi.seedDefaults(),
    onSuccess: () => invalidateIptvAll(queryClient),
  });
}

export function useIptvAccess(): UseQueryResult<IptvAccess> {
  return useQuery({
    queryKey: queryKeys.iptv.access,
    queryFn: () => iptvApi.myAccess(),
    staleTime: 60_000,
    retry: false,
  });
}

export function useRefreshIptvSource(): UseMutationResult<IptvSource, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => iptvApi.refreshSource(id),
    onSettled: () => invalidateIptvAll(queryClient),
  });
}

/**
 * `POST /api/iptv/channels/record` — server derives url/title per channel.
 *
 * Accepts a bare id list (records with the server defaults) or an explicit body
 * when the caller has a per-batch quality decision to pass along.
 */
export function useRecordChannels(): UseMutationResult<
  TaskRecord[],
  Error,
  string[] | { channelIds: string[]; options?: RecordingOptions }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: string[] | { channelIds: string[]; options?: RecordingOptions }) =>
      Array.isArray(input)
        ? iptvApi.recordChannels(input)
        : iptvApi.recordChannels(input.channelIds, input.options),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.quota });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Files                                                                     */
/* -------------------------------------------------------------------------- */

export function useFiles(params: FileListParams = {}): UseQueryResult<MediaFile[]> {
  const key = useMemo(
    () => ({ q: params.q ?? '', extension: params.extension ?? '', sort: params.sort ?? '' }),
    [params.q, params.extension, params.sort],
  );

  return useQuery({
    queryKey: queryKeys.files.list(key),
    queryFn: () => filesApi.list(params),
    staleTime: 10_000,
  });
}

export function useStorageUsage(): UseQueryResult<Awaited<ReturnType<typeof filesApi.usage>>> {
  return useQuery({
    queryKey: queryKeys.files.usage,
    queryFn: () => filesApi.usage(),
    refetchInterval: 20_000,
  });
}

export function useDeleteFile(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => filesApi.remove(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['files', 'list'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.files.usage });
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.quota });
    },
  });
}

export function useCleanTemp(): UseMutationResult<CleanTempResult, Error, void> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => filesApi.cleanTemp(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.files.usage });
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.quota });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Admin                                                                     */
/* -------------------------------------------------------------------------- */

export function useAdminStats(): UseQueryResult<AdminStats> {
  return useQuery({
    queryKey: queryKeys.admin.stats,
    queryFn: () => adminApi.stats(),
    refetchInterval: 15_000,
  });
}

export function useAdminUsers(params: UserListParams = {}): UseQueryResult<AuthUser[]> {
  const key = useMemo(
    () => ({ q: params.q ?? '', status: params.status ?? null, role: params.role ?? null }),
    [params.q, params.status, params.role],
  );
  return useQuery({
    queryKey: queryKeys.admin.users(key),
    queryFn: () => adminApi.listUsers(params),
    placeholderData: (previous) => previous,
  });
}

export function usePendingUsers(): UseQueryResult<AuthUser[]> {
  return useQuery({
    queryKey: queryKeys.admin.pendingUsers,
    queryFn: () => adminApi.listPendingUsers(),
    refetchInterval: 30_000,
  });
}

export function useAdminCreateUser(): UseMutationResult<AuthUser, Error, AdminCreateUser> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: AdminCreateUser) => adminApi.createUser(body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    },
  });
}

export function useAdminUpdateUser(): UseMutationResult<
  AuthUser,
  Error,
  { identifier: string; body: AdminUpdateUser }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ identifier, body }) => adminApi.updateUser(identifier, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    },
  });
}

export function useAdminDeleteUser(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (identifier: string) => adminApi.deleteUser(identifier),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    },
  });
}

export function useApproveUser(): UseMutationResult<AuthUser, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (identifier: string) => adminApi.approveUser(identifier),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.me });
    },
  });
}

export function useRejectUser(): UseMutationResult<AuthUser, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (identifier: string) => adminApi.rejectUser(identifier),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    },
  });
}

export function useAdminGroups(): UseQueryResult<UserGroup[]> {
  return useQuery({
    queryKey: queryKeys.admin.groups,
    queryFn: () => adminApi.listGroups(),
    staleTime: 30_000,
  });
}

export function useCreateGroup(): UseMutationResult<UserGroup, Error, CreateGroup> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateGroup) => adminApi.createGroup(body),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.admin.groups }),
  });
}

export function useUpdateGroup(): UseMutationResult<
  UserGroup,
  Error,
  { id: string; body: Partial<CreateGroup> }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }) => adminApi.updateGroup(id, body),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.admin.groups }),
  });
}

export function useDeleteGroup(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => adminApi.deleteGroup(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.groups });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
  });
}

export function useGroupIptvAccess(
  groupId: string | null,
): UseQueryResult<GroupIptvAccess> {
  return useQuery({
    queryKey: queryKeys.admin.groupIptvAccess(groupId ?? ''),
    queryFn: () => adminApi.getGroupIptvAccess(groupId as string),
    enabled: groupId !== null,
    retry: false,
  });
}

export function useSetGroupIptvAccess(): UseMutationResult<
  GroupIptvAccess,
  Error,
  { groupId: string; body: UpdateGroupIptvAccess }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ groupId, body }) => adminApi.setGroupIptvAccess(groupId, body),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.admin.groupIptvAccess(variables.groupId),
      });
    },
  });
}

export function useAdminTasks(params: AdminTaskListParams = {}): UseQueryResult<TaskRecord[]> {
  const key = useMemo(
    () => ({ status: params.status ?? 'all', userId: params.userId ?? null }),
    [params.status, params.userId],
  );
  return useQuery({
    queryKey: queryKeys.admin.tasks(key),
    queryFn: () => adminApi.listAllTasks(params),
    refetchInterval: 10_000,
    placeholderData: (previous) => previous,
  });
}

export function useAdminStopTask(): UseMutationResult<TaskRecord, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => adminApi.stopTask(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'tasks'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    },
  });
}

export function useSystemSettings(): UseQueryResult<SystemSettings> {
  return useQuery({
    queryKey: queryKeys.admin.settings,
    queryFn: () => adminApi.getSettings(),
    staleTime: 60_000,
  });
}

export function useUpdateSystemSettings(): UseMutationResult<
  SystemSettings,
  Error,
  UpdateSystemSettings
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateSystemSettings) => adminApi.updateSettings(body),
    onSuccess: (settings) => {
      queryClient.setQueryData(queryKeys.admin.settings, settings);
      // Toggling iptvEnabled must refresh every IPTV surface immediately.
      void queryClient.invalidateQueries({ queryKey: queryKeys.iptv.sources });
      void queryClient.invalidateQueries({ queryKey: queryKeys.iptv.access });
      void queryClient.invalidateQueries({ queryKey: ['iptv', 'channels'] });
      void queryClient.invalidateQueries({ queryKey: ['iptv', 'groups'] });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* 定时录制 (scheduled recordings)                                            */
/* -------------------------------------------------------------------------- */

export function useSchedules(
  params: { all?: boolean } = {},
): UseQueryResult<ScheduledRecording[]> {
  const all = params.all === true;
  return useQuery({
    queryKey: queryKeys.schedules.list({ all }),
    queryFn: () => schedulesApi.list({ all }),
    // The scheduler advances `nextRunAt` server-side; a short stale time keeps the
    // "下次执行" column honest without a dedicated push frame.
    staleTime: 10_000,
    refetchInterval: 30_000,
  });
}

export function useCreateSchedule(): UseMutationResult<
  ScheduledRecording,
  Error,
  CreateScheduledRecording
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateScheduledRecording) => schedulesApi.create(body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.schedules.all });
    },
  });
}

export function useUpdateSchedule(): UseMutationResult<
  ScheduledRecording,
  Error,
  { id: string; patch: UpdateScheduledRecording }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateScheduledRecording }) =>
      schedulesApi.update(id, patch),
    onSuccess: (updated) => {
      // Write the server's answer straight into the list cache: a pause/enable click
      // must flip the switch immediately, and waiting for the invalidation refetch
      // left the badge showing the old value for a moment.
      queryClient.setQueriesData<ScheduledRecording[]>(
        { queryKey: queryKeys.schedules.all },
        (current) => {
          if (!Array.isArray(current)) return current;
          return current.map((row) => (row.id === updated.id ? updated : row));
        },
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.schedules.all });
    },
  });
}

export function useDeleteSchedule(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => schedulesApi.remove(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.schedules.all });
    },
  });
}

export function useRunScheduleNow(): UseMutationResult<
  RunScheduleNowResult,
  Error,
  { id: string; durationSeconds?: number }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, durationSeconds }: { id: string; durationSeconds?: number }) =>
      schedulesApi.runNow(id, durationSeconds),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.schedules.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
    },
  });
}

export function useAuditLogs(params: AuditListParams = {}): UseQueryResult<
  Awaited<ReturnType<typeof adminApi.listAuditLogs>>
> {
  const key = useMemo(
    () => ({ action: params.action ?? '', userId: params.userId ?? '', limit: params.limit ?? null }),
    [params.action, params.userId, params.limit],
  );
  return useQuery({
    queryKey: queryKeys.admin.audit(key),
    queryFn: () => adminApi.listAuditLogs(params),
    placeholderData: (previous) => previous,
  });
}
