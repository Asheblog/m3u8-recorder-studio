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

import { useMemo } from 'react';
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
  CreateTask,
  CreateTaskPreset,
  GroupIptvAccess,
  IptvChannel,
  IptvSource,
  MediaFile,
  SystemSettings,
  TaskGroup,
  TaskPreset,
  TaskRecord,
  UpdateGroupIptvAccess,
  UpdateSystemSettings,
  UserGroup,
} from '@m3u8-studio/shared';

import {
  adminApi,
  filesApi,
  iptvApi,
  presetsApi,
  taskGroupsApi,
  tasksApi,
  type AdminStats,
  type AdminTaskListParams,
  type AuditListParams,
  type ChannelListParams,
  type CleanTempResult,
  type FileListParams,
  type IptvAccess,
  type TaskListParams,
  type TaskLogsResponse,
  type TaskStats,
  type UserListParams,
} from '@/lib/api';
import { queryKeys } from '@/lib/queryClient';
import { forgetTaskCache } from '@/lib/wsBridge';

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

export function useDeleteTask(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => tasksApi.remove(id),
    onSuccess: (_result, id) => {
      forgetTaskCache(id);
      queryClient.removeQueries({ queryKey: queryKeys.tasks.detail(id) });
      queryClient.removeQueries({ queryKey: queryKeys.tasks.logs(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.quota });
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

export function useIptvChannels(params: ChannelListParams): UseQueryResult<IptvChannel[]> {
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
    // Server-side filtering: only fetch once a source is selected (or when the
    // admin explicitly browses everything).
    enabled: params.sourceId !== undefined || params.q !== undefined,
    staleTime: 20_000,
    placeholderData: (previous) => previous,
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
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.iptv.sources });
      void queryClient.invalidateQueries({ queryKey: queryKeys.iptv.channels({}) });
      // Channel counts changed; the channel list keys embed params, so be blunt.
      void queryClient.invalidateQueries({ queryKey: ['iptv', 'channels'] });
    },
  });
}

/** `POST /api/iptv/channels/record` — server derives url/title per channel. */
export function useRecordChannels(): UseMutationResult<TaskRecord[], Error, string[]> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (channelIds: string[]) => iptvApi.recordChannels(channelIds),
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
    () => ({ q: params.q ?? '', extension: params.extension ?? '', sort: params.sort ?? '', order: params.order ?? '' }),
    [params.q, params.extension, params.sort, params.order],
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
