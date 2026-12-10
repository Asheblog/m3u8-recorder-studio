import { z } from 'zod';

/**
 * Common primitives shared across every schema in `@m3u8-studio/shared`.
 *
 * Keep this module dependency free (no imports from other schema files) so that
 * every schema module can safely depend on it without creating cycles.
 */

/** Opaque identifier used for users, tasks, groups, files, ... */
export const IdSchema = z.string().trim().min(1).max(128);
export type Id = z.infer<typeof IdSchema>;

/** ISO-8601 timestamp that always carries an explicit offset (or `Z`). */
export const IsoDateTimeSchema = z.string().datetime({ offset: true });
export type IsoDateTime = z.infer<typeof IsoDateTimeSchema>;

/** Non negative integer amount of bytes, capped to the safe integer range. */
export const BytesSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export type Bytes = z.infer<typeof BytesSchema>;

/** Short, human readable, single line label (group name, preset name, ...). */
export const LabelSchema = z.string().trim().min(1).max(64);
export type Label = z.infer<typeof LabelSchema>;

/** Longer, human readable, single line description. */
export const DescriptionSchema = z.string().trim().max(500);
export type Description = z.infer<typeof DescriptionSchema>;
