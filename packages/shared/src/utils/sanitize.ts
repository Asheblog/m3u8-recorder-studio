/**
 * Input sanitisation helpers. These are defensive: they must be applied in
 * addition to schema validation, never instead of it.
 */

/** Default fallback name used when sanitisation leaves nothing usable. */
export const DEFAULT_FILE_NAME = 'recording';

/** Hard upper bound for a single path segment on the major filesystems. */
export const MAX_FILE_NAME_LENGTH = 200;

/** Windows reserved device names (case insensitive, extension independent). */
const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

/** Characters illegal on Windows plus path separators and control chars. */
// eslint-disable-next-line no-control-regex
const ILLEGAL_CHARS_RE = /[<>:"|?*/\\\u0000-\u001f\u007f]/g;

/**
 * Turn an arbitrary, user supplied string into a safe single path segment.
 *
 * Handles:
 * - path separators (`/`, `\`) and path traversal (`..`) — stripping them kills
 *   both `../../etc/passwd` and `..\\..\\windows\\system32`
 * - control characters (`\u0000`-`\u001f`, `\u007f`)
 * - Windows reserved characters `< > : " | ? *`
 * - Windows reserved device names (`CON`, `NUL`, `COM1`, ...) including the
 *   `CON.txt` form
 * - trailing dots / spaces (invalid on Windows)
 * - length limiting (default {@link MAX_FILE_NAME_LENGTH}), preserving the
 *   extension when one exists
 *
 * @returns A non-empty, filesystem safe name; falls back to
 *          {@link DEFAULT_FILE_NAME} when nothing usable survives.
 */
export function sanitizeFileName(
  input: string | null | undefined,
  options: { maxLength?: number; fallback?: string } = {},
): string {
  const maxLength = Math.max(1, Math.trunc(options.maxLength ?? MAX_FILE_NAME_LENGTH));
  const fallback = sanitizeFallback(options.fallback ?? DEFAULT_FILE_NAME) || DEFAULT_FILE_NAME;

  if (typeof input !== 'string') return fallback;

  // 1. Normalise and strip path separators. Replacing (instead of removing)
  //    keeps `a/b.mp4` readable as `a_b.mp4` while destroying traversal.
  let name = input.normalize('NFC').replace(/[\r\n\t]/g, ' ');
  name = name.replace(/[\\/]+/g, '_');

  // 2. Remove traversal sequences anywhere in the string.
  name = name.replace(/\.{2,}/g, '_');

  // 3. Remove illegal / control characters.
  name = name.replace(ILLEGAL_CHARS_RE, '');

  // 4. Collapse whitespace and trim leading/trailing dots and spaces.
  name = name.replace(/\s+/g, ' ').trim();
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');

  if (name.length === 0) return fallback;

  // 5. Truncate while preserving the extension.
  if (name.length > maxLength) {
    const lastDot = name.lastIndexOf('.');
    const hasExtension = lastDot > 0 && name.length - lastDot <= 16;
    const extension = hasExtension ? name.slice(lastDot) : '';
    const stemBudget = Math.max(1, maxLength - extension.length);
    const stem = name.slice(0, stemBudget).replace(/[.\s]+$/, '') || DEFAULT_FILE_NAME;
    name = `${stem}${extension}`;
  }

  // 6. Reject Windows reserved device names (`CON`, `con.txt`, `NUL.tar.gz`).
  const stemForCheck = name.split('.')[0] ?? '';
  if (WINDOWS_RESERVED_NAMES.has(stemForCheck.toUpperCase())) {
    name = `_${name}`;
  }

  // 7. Final guard: never return an empty, dot-only or filler-only value.
  //    Input such as `...` or `/` is reduced to `_` by the traversal/separator
  //    passes above, which is safe but meaningless — prefer the fallback.
  const cleaned = name.replace(/^[.\s-]+/, '').replace(/[.\s-]+$/, '');
  if (cleaned.length === 0) return fallback;
  if (/^[_.\s]+$/.test(cleaned)) return fallback;
  return cleaned;
}

/** `sanitizeFileName` cannot recurse, this only normalises the fallback value. */
function sanitizeFallback(value: string): string {
  return value
    .normalize('NFC')
    .replace(/[\\/]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(ILLEGAL_CHARS_RE, '')
    .trim()
    .replace(/[.\s]+$/, '');
}

/**
 * Escape a value for safe inclusion in a rendered log line / terminal output.
 * Strips ANSI escapes and control characters, keeps printable text.
 */
export function stripAnsi(input: string): string {
  if (typeof input !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return input.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

/** Collapse a multi-line string into a single trimmed log line. */
export function toSingleLine(input: string, maxLength = 4000): string {
  if (typeof input !== 'string') return '';
  const line = stripAnsi(input).replace(/[\r\n]+/g, ' ').trim();
  return line.length > maxLength ? `${line.slice(0, Math.max(0, maxLength - 1))}…` : line;
}
