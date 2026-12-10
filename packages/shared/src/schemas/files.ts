import { z } from 'zod';
import { BytesSchema, IdSchema, IsoDateTimeSchema } from './common.js';

/**
 * Media file library contracts.
 */

/* -------------------------------------------------------------------------- */
/* Media file                                                                  */
/* -------------------------------------------------------------------------- */

export const MediaFileSchema = z
  .object({
    id: IdSchema,
    userId: IdSchema,
    /** Task that produced the file, `null` when uploaded manually. */
    taskId: IdSchema.nullable().optional(),
    /** File name only — never a path. */
    name: z.string().trim().min(1).max(255),
    /** Server-relative path used by the storage layer. */
    relativePath: z.string().min(1).max(1024),
    sizeBytes: BytesSchema,
    /** Formatted for direct display, e.g. `1.2 GB`. */
    formattedSize: z.string().max(32).optional(),
    mimeType: z.string().max(128).optional(),
    /** Container / extension without dot: `mp4`, `mkv`, `ts`. */
    extension: z.string().max(16).optional(),
    durationSeconds: z.number().nonnegative().nullable().optional(),
    checksumSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .nullable()
      .optional(),
    isDeleted: z.boolean().optional(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type MediaFile = z.infer<typeof MediaFileSchema>;

/* -------------------------------------------------------------------------- */
/* Storage usage                                                               */
/* -------------------------------------------------------------------------- */

export const StorageUsageSchema = z
  .object({
    userId: IdSchema,
    usedBytes: BytesSchema,
    quotaBytes: BytesSchema.nullable(),
    availableBytes: BytesSchema.nullable(),
    fileCount: z.number().int().nonnegative(),
    /** Aggregate on-disk size of the user's `temp/` segments, if tracked. */
    temporaryBytes: BytesSchema.optional(),
    unlimited: z.boolean(),
    updatedAt: IsoDateTimeSchema.optional(),
  })
  .strict();
export type StorageUsage = z.infer<typeof StorageUsageSchema>;

/* -------------------------------------------------------------------------- */
/* Download ticket                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Short-lived, single-use ticket that authorises a `GET /download/...` request
 * without putting a JWT into a URL (and therefore into logs / Referer headers).
 */
export const DownloadTicketResponseSchema = z
  .object({
    /** Opaque ticket id; put it in the query string, not the path. */
    ticket: z.string().min(1).max(512),
    /** Absolute download URL that already embeds the ticket. */
    url: z.string().min(1).max(2048),
    fileId: IdSchema,
    expiresAt: IsoDateTimeSchema,
    /** Seconds of validity. */
    expiresIn: z.number().int().positive().max(86_400),
    /** Present when the server signs content with a range-capable URL. */
    fileName: z.string().max(255).optional(),
    sizeBytes: BytesSchema.optional(),
  })
  .strict();
export type DownloadTicketResponse = z.infer<typeof DownloadTicketResponseSchema>;
