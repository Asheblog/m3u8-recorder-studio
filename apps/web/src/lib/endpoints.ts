/**
 * Every HTTP path the web console talks to, in one place.
 *
 * Names are locked to the server implementation (source of truth:
 * `apps/server`). Where the server exposes both a SPEC path and a legacy alias,
 * the SPEC path is used here; the alias is noted in a comment for debugging.
 */

export const endpoints = {
  health: '/api/health',

  auth: {
    login: '/api/auth/login',
    register: '/api/auth/register',
    /** Rotates the refresh token; single-flight on the client. */
    refresh: '/api/auth/refresh',
    logout: '/api/auth/logout',
    me: '/api/auth/me',
    quota: '/api/auth/quota',
    changePassword: '/api/auth/change-password',
  },

  tasks: {
    list: '/api/tasks',
    create: '/api/tasks',
    /** All-or-nothing batch create -> 201 `TaskRecord[]`. */
    batch: '/api/tasks/batch',
    /**
     * Inspect a stream's selectable qualities. Body is `{ url, headers?,
     * customProxy? }` or `{ channelId }` (channel URLs stay server-side).
     * -> `ProbeStreamResponse`.
     */
    probeStream: '/api/tasks/probe-stream',
    stats: '/api/tasks/stats',
    detail: (id: string) => `/api/tasks/${encodeURIComponent(id)}`,
    stop: (id: string) => `/api/tasks/${encodeURIComponent(id)}/stop`,
    retry: (id: string) => `/api/tasks/${encodeURIComponent(id)}/retry`,
    /** -> `{ taskId, status, lines: string[] }` (max 1000) */
    logs: (id: string) => `/api/tasks/${encodeURIComponent(id)}/logs`,

    /**
     * Per-user task groups. The server mounts these under `/api/tasks/groups`;
     * `/api/task-groups` is an alias for the same handlers.
     */
    groups: '/api/tasks/groups',
    group: (id: string) => `/api/tasks/groups/${encodeURIComponent(id)}`,
    groupStop: (id: string) => `/api/tasks/groups/${encodeURIComponent(id)}/stop`,
  },

  presets: {
    list: '/api/presets',
    detail: (id: string) => `/api/presets/${encodeURIComponent(id)}`,
  },

  /** 定时录制 (scheduled recordings). */
  schedules: {
    list: '/api/schedules',
    create: '/api/schedules',
    detail: (id: string) => `/api/schedules/${encodeURIComponent(id)}`,
    runNow: (id: string) => `/api/schedules/${encodeURIComponent(id)}/run-now`,
  },

  iptv: {
    sources: '/api/iptv/sources',
    source: (id: string) => `/api/iptv/sources/${encodeURIComponent(id)}`,
    /** SPEC verb. `/sync` is an alias. */
    refreshSource: (id: string) => `/api/iptv/sources/${encodeURIComponent(id)}/refresh`,
    channels: '/api/iptv/channels',
    /** Distinct group-title values + total channel count across all pages. */
    channelGroups: '/api/iptv/channels/groups',
    /** body `{ channelIds: string[] }` -> 201 `TaskRecord[]` */
    recordChannels: '/api/iptv/channels/record',
    /** body `{ bitrateKbps: number }` -> 200 `IptvChannel` */
    channelBitrate: (id: string) => `/api/iptv/channels/${encodeURIComponent(id)}/bitrate`,
    myAccess: '/api/iptv/access/me',
    /** SSRF-checked image proxy; accepts `?url=` (+ optional `?token=`). */
    imageProxy: '/api/iptv/image-proxy',
    streamTicket: '/api/iptv/stream-ticket',
    /** Bulk availability sweep; 202 with the job snapshot. */
    healthCheck: '/api/iptv/health-check',
    healthCheckJob: (id: string) => `/api/iptv/health-check/${encodeURIComponent(id)}`,
    cancelHealthCheck: (id: string) => `/api/iptv/health-check/${encodeURIComponent(id)}/cancel`,
    /** Re-enable channels a sweep excluded. */
    restoreSourceChannels: (id: string) =>
      `/api/iptv/sources/${encodeURIComponent(id)}/restore-channels`,
  },

  files: {
    list: '/api/files',
    detail: (id: string) => `/api/files/${encodeURIComponent(id)}`,
    ticket: (id: string) => `/api/files/${encodeURIComponent(id)}/ticket`,
    /** SPEC path (`/usage` is an alias). */
    storage: '/api/files/storage',
    /** POST -> `{ freedBytes, removedDirs }`. */
    cleanTemp: '/api/files/clean-temp',
    /** Ticket-authenticated binary download; `?inline=1` for preview. */
    download: '/api/files/download',
  },

  admin: {
    users: '/api/admin/users',
    pendingUsers: '/api/admin/users/pending',
    /** `:identifier` accepts a username OR an id. */
    user: (identifier: string) => `/api/admin/users/${encodeURIComponent(identifier)}`,
    approveUser: (identifier: string) =>
      `/api/admin/users/${encodeURIComponent(identifier)}/approve`,
    rejectUser: (identifier: string) => `/api/admin/users/${encodeURIComponent(identifier)}/reject`,
    groups: '/api/admin/groups',
    group: (id: string) => `/api/admin/groups/${encodeURIComponent(id)}`,
    groupIptvAccess: (id: string) => `/api/admin/groups/${encodeURIComponent(id)}/iptv-access`,
    tasks: '/api/admin/tasks',
    stopTask: (id: string) => `/api/admin/tasks/${encodeURIComponent(id)}/stop`,
    settings: '/api/admin/settings',
    iptvSources: '/api/admin/iptv-sources',
    iptvSource: (id: string) => `/api/admin/iptv-sources/${encodeURIComponent(id)}`,
    /** Idempotent import of the built-in subscriptions shipped with this build. */
    iptvSeedDefaults: '/api/admin/iptv-sources/seed-defaults',
    /** Global media library across all users (admin). */
    files: '/api/admin/files',
    file: (id: string) => `/api/admin/files/${encodeURIComponent(id)}`,
    /** Temp segment directories across all users (admin). */
    tempDirs: '/api/admin/temp-dirs',
    tempDir: (userId: string, taskId: string) =>
      `/api/admin/temp-dirs/${encodeURIComponent(userId)}/${encodeURIComponent(taskId)}`,
    maintenanceCleanup: '/api/admin/maintenance/cleanup',
    /** SPEC path (`/audit` is an alias). */
    auditLogs: '/api/admin/audit-logs',
    stats: '/api/admin/stats',
  },
} as const;

/** Path of the WebSocket upgrade endpoint. */
export const WS_PATH = '/ws';

/**
 * Server error codes (`error.code`), kept in sync with the backend enum so the
 * UI can branch on them without stringly-typed guesses in components.
 */
export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  INVALID_REFRESH_TOKEN: 'INVALID_REFRESH_TOKEN',
  ACCOUNT_PENDING: 'ACCOUNT_PENDING',
  ACCOUNT_REJECTED: 'ACCOUNT_REJECTED',
  ACCOUNT_DISABLED: 'ACCOUNT_DISABLED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  RATE_LIMITED: 'RATE_LIMITED',
  SSRF_BLOCKED: 'SSRF_BLOCKED',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  UPSTREAM_ERROR: 'UPSTREAM_ERROR',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCodeName = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Human (zh-CN) copy for the codes the UI needs to explain proactively. */
export const ERROR_CODE_MESSAGES: Record<string, string> = {
  VALIDATION_FAILED: '提交的内容不合法，请检查表单',
  INVALID_CREDENTIALS: '用户名或密码错误',
  UNAUTHENTICATED: '登录状态已失效，请重新登录',
  INVALID_REFRESH_TOKEN: '登录已过期，请重新登录',
  ACCOUNT_PENDING: '账号正在等待管理员审核',
  ACCOUNT_REJECTED: '账号审核未通过',
  ACCOUNT_DISABLED: '账号已被停用，请联系管理员',
  FORBIDDEN: '没有权限执行此操作',
  NOT_FOUND: '资源不存在或已被删除',
  CONFLICT: '当前状态不允许此操作',
  QUOTA_EXCEEDED: '存储配额不足，请清理文件后重试',
  RATE_LIMITED: '操作过于频繁，请稍后再试',
  SSRF_BLOCKED: '目标地址不被允许访问',
  UNSUPPORTED_MEDIA_TYPE: '不支持的内容类型',
  UPSTREAM_ERROR: '上游源站返回异常',
  INTERNAL_ERROR: '服务器内部错误',
  network_error: '无法连接到服务器，请确认服务已启动',
  timeout: '请求超时，请检查网络或服务器状态',
};

/** Resolve a friendly message for a machine code, falling back to `fallback`. */
export function messageForErrorCode(code: string, fallback: string): string {
  return ERROR_CODE_MESSAGES[code] ?? fallback;
}
