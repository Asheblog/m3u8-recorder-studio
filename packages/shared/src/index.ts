/**
 * `@m3u8-studio/shared` — single public entry point.
 *
 * Everything exported here is either a Zod schema (`*Schema`), a type inferred
 * from that schema, or a pure utility function. Server, web and desktop all
 * import from this module so validation rules can never drift apart.
 */

/* -------------------------------------------------------------------------- */
/* Common primitives                                                          */
/* -------------------------------------------------------------------------- */

export {
  BytesSchema,
  DescriptionSchema,
  IdSchema,
  IsoDateTimeSchema,
  LabelSchema,
} from './schemas/common.js';
export type { Bytes, Description, Id, IsoDateTime, Label } from './schemas/common.js';

/* -------------------------------------------------------------------------- */
/* Auth                                                                       */
/* -------------------------------------------------------------------------- */

export {
  AdminCreateUserSchema,
  AdminUpdateUserSchema,
  AuthTokensResponseSchema,
  AuthUserSchema,
  CreateGroupSchema,
  EmailSchema,
  LoginRequestSchema,
  PasswordSchema,
  RegisterRequestSchema,
  StorageQuotaSchema,
  UpdateGroupSchema,
  UserGroupSchema,
  UserRoleSchema,
  UserStatusSchema,
  UsernameSchema,
} from './schemas/auth.js';
export type {
  AdminCreateUser,
  AdminUpdateUser,
  AuthTokensResponse,
  AuthUser,
  CreateGroup,
  Email,
  LoginRequest,
  Password,
  RegisterRequest,
  StorageQuota,
  UpdateGroup,
  UserGroup,
  UserRole,
  UserStatus,
  Username,
} from './schemas/auth.js';

/* -------------------------------------------------------------------------- */
/* Recording                                                                  */
/* -------------------------------------------------------------------------- */

export {
  BatchCreateTasksSchema,
  CreateTaskGroupSchema,
  CreateTaskPresetSchema,
  CreateTaskSchema,
  CustomProxySchema,
  HeaderNameSchema,
  HeaderValueSchema,
  HttpUrlSchema,
  LiveRecordLimitSchema,
  MaxSpeedSchema,
  MuxFormatSchema,
  PartialRecordingOptionsSchema,
  PRESET_OPTION_KEYS,
  ProbeStreamRequestSchema,
  ProbeStreamResponseSchema,
  QualityPolicySchema,
  RecordingOptionsSchema,
  RequestHeadersSchema,
  SaveNameSchema,
  SelectedStreamVariantSchema,
  StreamVariantSchema,
  TaskGroupSchema,
  TaskPresetSchema,
  TaskRecordSchema,
  TaskStatusSchema,
  UpdateTaskGroupSchema,
  UpdateTaskPresetSchema,
  VariantResolutionSchema,
} from './schemas/recording.js';
export type {
  BatchCreateTasks,
  CreateTask,
  CreateTaskGroup,
  CreateTaskPreset,
  CustomProxy,
  HeaderName,
  HeaderValue,
  HttpUrl,
  LiveRecordLimit,
  MaxSpeed,
  MuxFormat,
  PartialRecordingOptions,
  ProbeStreamRequest,
  ProbeStreamResponse,
  QualityPolicy,
  RecordingOptions,
  RequestHeaders,
  SaveName,
  SelectedStreamVariant,
  StreamVariant,
  TaskGroup,
  TaskPreset,
  TaskRecord,
  TaskStatus,
  UpdateTaskGroup,
  UpdateTaskPreset,
  VariantResolution,
} from './schemas/recording.js';

/* -------------------------------------------------------------------------- */
/* IPTV                                                                       */
/* -------------------------------------------------------------------------- */

export {
  CreateIptvSourceSchema,
  GroupIptvAccessSchema,
  IptvChannelHealthStatusSchema,
  IptvChannelSchema,
  IptvHealthCheckJobSchema,
  IptvHealthCheckStatusSchema,
  IptvSourceQuotaSchema,
  IptvSourceSchema,
  IptvSourceTypeSchema,
  IptvSyncStatusSchema,
  ReportIptvChannelBitrateSchema,
  StartIptvHealthCheckSchema,
  UpdateGroupIptvAccessSchema,
  UpdateIptvSourceSchema,
} from './schemas/iptv.js';
export type {
  CreateIptvSource,
  GroupIptvAccess,
  IptvChannel,
  IptvChannelHealthStatus,
  IptvHealthCheckJob,
  IptvHealthCheckStatus,
  IptvSource,
  IptvSourceQuota,
  IptvSourceType,
  IptvSyncStatus,
  ReportIptvChannelBitrate,
  StartIptvHealthCheck,
  UpdateGroupIptvAccess,
  UpdateIptvSource,
} from './schemas/iptv.js';

/* -------------------------------------------------------------------------- */
/* Scheduled recordings                                                       */
/* -------------------------------------------------------------------------- */

export {
  CreateScheduledRecordingSchema,
  CronExprSchema,
  RunScheduleNowSchema,
  ScheduleLastStatusSchema,
  ScheduleTypeSchema,
  ScheduledRecordingSchema,
  TimeOfDaySchema,
  TimezoneSchema,
  UpdateScheduledRecordingSchema,
  WeekdaySchema,
} from './schemas/schedule.js';
export type {
  CreateScheduledRecording,
  CronExpr,
  RunScheduleNow,
  ScheduleLastStatus,
  ScheduleType,
  ScheduledRecording,
  TimeOfDay,
  Timezone,
  UpdateScheduledRecording,
  Weekday,
} from './schemas/schedule.js';

/* -------------------------------------------------------------------------- */
/* Files                                                                      */
/* -------------------------------------------------------------------------- */

export {
  DownloadTicketResponseSchema,
  MediaFileSchema,
  StorageUsageSchema,
} from './schemas/files.js';
export type {
  DownloadTicketResponse,
  MediaFile,
  StorageUsage,
} from './schemas/files.js';

/* -------------------------------------------------------------------------- */
/* Settings / health / audit                                                  */
/* -------------------------------------------------------------------------- */

export {
  AuditActionSchema,
  AuditLogSchema,
  HealthDependencySchema,
  HealthResponseSchema,
  HealthStatusSchema,
  SystemSettingsSchema,
  UpdateSystemSettingsSchema,
} from './schemas/settings.js';
export type {
  AuditAction,
  AuditLog,
  HealthDependency,
  HealthResponse,
  HealthStatus,
  SystemSettings,
  UpdateSystemSettings,
} from './schemas/settings.js';

/* -------------------------------------------------------------------------- */
/* WebSocket protocol                                                         */
/* -------------------------------------------------------------------------- */

export {
  REMOVED_WS_CLIENT_MESSAGE_TYPES,
  WsClientMessageSchema,
  WsErrorCodeSchema,
  WsErrorMessageSchema,
  WsFileSizeUpdateMessageSchema,
  WsLogChunkMessageSchema,
  WsLogLineSchema,
  WsLogSnapshotMessageSchema,
  WsPingMessageSchema,
  WsPongMessageSchema,
  WsServerMessageSchema,
  WsSubscribedMessageSchema,
  WsSubscribeMessageSchema,
  WsTaskUpdateMessageSchema,
  WsUnsubscribeMessageSchema,
} from './schemas/ws.js';
export type {
  WsClientMessage,
  WsClientMessageType,
  WsErrorCode,
  WsErrorMessage,
  WsFileSizeUpdateMessage,
  WsLogChunkMessage,
  WsLogLine,
  WsLogSnapshotMessage,
  WsPingMessage,
  WsPongMessage,
  WsServerMessage,
  WsServerMessageType,
  WsSubscribedMessage,
  WsSubscribeMessage,
  WsTaskUpdateMessage,
  WsUnsubscribeMessage,
} from './schemas/ws.js';

/* -------------------------------------------------------------------------- */
/* Utilities                                                                  */
/* -------------------------------------------------------------------------- */

export { formatBytes, formatDuration, maskLogLine, maskUrl } from './utils/format.js';
export { utcFromWallClock, wallClockIn } from './utils/wallClock.js';
export {
  DEFAULT_FILE_NAME,
  MAX_FILE_NAME_LENGTH,
  sanitizeFileName,
  stripAnsi,
  toSingleLine,
} from './utils/sanitize.js';
