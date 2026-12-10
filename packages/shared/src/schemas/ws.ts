import { z } from 'zod';
import { IdSchema } from './common.js';
import { TaskRecordSchema } from './recording.js';

/**
 * WebSocket protocol contracts.
 *
 * Both directions are **strict discriminated unions** keyed on `type`, so a
 * client and a server can `switch` exhaustively and neither side can smuggle an
 * unknown message shape through.
 *
 * DANGER: `process_input` (writing raw bytes to a child process' stdin) has
 * intentionally been removed. It was never needed by the UI and represented an
 * arbitrary-process-input primitive.
 */

const MAX_LOG_LINES = 1000;
const MAX_LOG_LINE_LENGTH = 4000;

export const WsLogLineSchema = z.string().max(MAX_LOG_LINE_LENGTH);
export type WsLogLine = z.infer<typeof WsLogLineSchema>;

/* -------------------------------------------------------------------------- */
/* Client -> Server                                                            */
/* -------------------------------------------------------------------------- */

export const WsPingMessageSchema = z
  .object({
    type: z.literal('ping'),
    /** Optional client timestamp (ms since epoch) echoed back by `pong`. */
    timestamp: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WsPingMessage = z.infer<typeof WsPingMessageSchema>;

export const WsSubscribeMessageSchema = z
  .object({
    type: z.literal('subscribe'),
    taskId: IdSchema,
  })
  .strict();
export type WsSubscribeMessage = z.infer<typeof WsSubscribeMessageSchema>;

export const WsUnsubscribeMessageSchema = z
  .object({
    type: z.literal('unsubscribe'),
    taskId: IdSchema,
  })
  .strict();
export type WsUnsubscribeMessage = z.infer<typeof WsUnsubscribeMessageSchema>;

export const WsClientMessageSchema = z.discriminatedUnion('type', [
  WsPingMessageSchema,
  WsSubscribeMessageSchema,
  WsUnsubscribeMessageSchema,
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;
export type WsClientMessageType = WsClientMessage['type'];

/* -------------------------------------------------------------------------- */
/* Server -> Client                                                            */
/* -------------------------------------------------------------------------- */

export const WsPongMessageSchema = z
  .object({
    type: z.literal('pong'),
    timestamp: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WsPongMessage = z.infer<typeof WsPongMessageSchema>;

export const WsSubscribedMessageSchema = z
  .object({
    type: z.literal('subscribed'),
    taskId: IdSchema,
  })
  .strict();
export type WsSubscribedMessage = z.infer<typeof WsSubscribedMessageSchema>;

/** Full log backlog, sent once right after a successful `subscribe`. */
export const WsLogSnapshotMessageSchema = z
  .object({
    type: z.literal('log_snapshot'),
    taskId: IdSchema,
    lines: z.array(WsLogLineSchema).max(MAX_LOG_LINES),
  })
  .strict();
export type WsLogSnapshotMessage = z.infer<typeof WsLogSnapshotMessageSchema>;

/** Incremental log lines appended since the last frame. */
export const WsLogChunkMessageSchema = z
  .object({
    type: z.literal('log_chunk'),
    taskId: IdSchema,
    lines: z.array(WsLogLineSchema).min(1).max(MAX_LOG_LINES),
  })
  .strict();
export type WsLogChunkMessage = z.infer<typeof WsLogChunkMessageSchema>;

/** Authoritative task state broadcast (also emitted on status transitions). */
export const WsTaskUpdateMessageSchema = z
  .object({
    type: z.literal('task_update'),
    task: TaskRecordSchema,
  })
  .strict();
export type WsTaskUpdateMessage = z.infer<typeof WsTaskUpdateMessageSchema>;

/** Cheap high-frequency frame used while a task grows its output file. */
export const WsFileSizeUpdateMessageSchema = z
  .object({
    type: z.literal('file_size_update'),
    taskId: IdSchema,
    fileSizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    formattedSize: z.string().min(1).max(32),
  })
  .strict();
export type WsFileSizeUpdateMessage = z.infer<typeof WsFileSizeUpdateMessageSchema>;

export const WsErrorCodeSchema = z.enum([
  'unauthorized',
  'forbidden',
  'not_found',
  'bad_message',
  'rate_limited',
  'internal_error',
]);
export type WsErrorCode = z.infer<typeof WsErrorCodeSchema>;

export const WsErrorMessageSchema = z
  .object({
    type: z.literal('error'),
    code: WsErrorCodeSchema,
    message: z.string().min(1).max(500),
  })
  .strict();
export type WsErrorMessage = z.infer<typeof WsErrorMessageSchema>;

export const WsServerMessageSchema = z.discriminatedUnion('type', [
  WsPongMessageSchema,
  WsSubscribedMessageSchema,
  WsLogSnapshotMessageSchema,
  WsLogChunkMessageSchema,
  WsTaskUpdateMessageSchema,
  WsFileSizeUpdateMessageSchema,
  WsErrorMessageSchema,
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;
export type WsServerMessageType = WsServerMessage['type'];

/** Message types deliberately removed for security reasons. */
export const REMOVED_WS_CLIENT_MESSAGE_TYPES = ['process_input'] as const;
