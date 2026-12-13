/**
 * TanStack Query setup.
 *
 * Defaults chosen for a *control console* rather than a marketing site:
 *   - `staleTime` is short because task state is live and also pushed over WS;
 *   - `refetchOnWindowFocus` is off (a desktop app regains focus constantly, and
 *     the WebSocket already keeps us current);
 *   - retries are limited and skipped entirely for 4xx, because a `403` or a
 *     validation error will never succeed on the second attempt.
 */

import { QueryClient } from '@tanstack/react-query';

import { ApiError } from './apiClient';

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
        retry: (failureCount, error) => {
          if (error instanceof ApiError) {
            // Client errors are deterministic — retrying just wastes requests.
            if (error.status >= 400 && error.status < 500) return false;
            // A dead network is worth one more try.
            if (error.isNetworkError) return failureCount < 2;
          }
          return failureCount < 2;
        },
        retryDelay: (attempt) => Math.min(4000, 500 * 2 ** attempt),
      },
      mutations: {
        // Mutations are user-initiated; never silently replay them.
        retry: false,
      },
    },
  });
}

/** Query keys, centralised so WS invalidation and hooks cannot drift apart. */
export const queryKeys = {
  auth: {
    me: ['auth', 'me'] as const,
    quota: ['auth', 'quota'] as const,
  },
  health: ['health'] as const,
  tasks: {
    all: ['tasks'] as const,
    list: (params: Record<string, unknown> = {}) => ['tasks', 'list', params] as const,
    detail: (id: string) => ['tasks', 'detail', id] as const,
    stats: ['tasks', 'stats'] as const,
    logs: (id: string) => ['tasks', 'logs', id] as const,
  },
  taskGroups: {
    all: ['task-groups'] as const,
  },
  presets: {
    all: ['presets'] as const,
  },
  iptv: {
    sources: ['iptv', 'sources'] as const,
    channels: (params: Record<string, unknown> = {}) => ['iptv', 'channels', params] as const,
    channelGroups: (params: Record<string, unknown> = {}) => ['iptv', 'groups', params] as const,
    streamTicket: (channelId: string | null) => ['iptv', 'stream-ticket', channelId] as const,
    access: ['iptv', 'access'] as const,
    healthCheck: (userId: string | null) => ['iptv', 'health-check', userId] as const,
  },
  files: {
    all: ['files'] as const,
    list: (params: Record<string, unknown> = {}) => ['files', 'list', params] as const,
    usage: ['files', 'usage'] as const,
  },
  schedules: {
    all: ['schedules'] as const,
    list: (params: Record<string, unknown> = {}) => ['schedules', 'list', params] as const,
  },
  admin: {
    users: (params: Record<string, unknown> = {}) => ['admin', 'users', params] as const,
    pendingUsers: ['admin', 'users', 'pending'] as const,
    groups: ['admin', 'groups'] as const,
    groupIptvAccess: (id: string) => ['admin', 'groups', id, 'iptv-access'] as const,
    tasks: (params: Record<string, unknown> = {}) => ['admin', 'tasks', params] as const,
    settings: ['admin', 'settings'] as const,
    audit: (params: Record<string, unknown> = {}) => ['admin', 'audit', params] as const,
    stats: ['admin', 'stats'] as const,
    iptvSources: ['admin', 'iptv-sources'] as const,
    files: (params: Record<string, unknown> = {}) => ['admin', 'files', params] as const,
    tempDirs: ['admin', 'temp-dirs'] as const,
  },
} as const;
