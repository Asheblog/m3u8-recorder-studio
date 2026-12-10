/**
 * Input sanitisation helpers. These are defensive: they must be applied in
 * addition to schema validation, never instead of it.
 */

/** Default fallback name used when sanitisation leaves nothing usable. */
export const DEFAULT_FILE_NAME = 'recording';

/** UTF-8 byte budget for a path segment, leaving room for recorder suffixes. */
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
 * - UTF-8 byte limiting (default {@link MAX_FILE_NAME_LENGTH}), preserving the
 *   extension when one exists
 *
 * @returns A non-empty, filesystem safe name; falls back to
 *          {@link DEFAULT_FILE_NAME} when nothing usable survives.
 */
export function sanitizeFileName(
  input: string | null | undefined,
  options: { maxLength?: number; fallback?: string } = {},
): string {
  const maxLength = Math.max(
    1,
    Math.min(MAX_FILE_NAME_LENGTH, Math.trunc(options.maxLength ?? MAX_FILE_NAME_LENGTH)),
  );
  return (
    normalizeFileName(input ?? '', maxLength) ||
    normalizeFileName(options.fallback ?? DEFAULT_FILE_NAME, maxLength) ||
    DEFAULT_FILE_NAME.slice(0, maxLength)
  );
}

function normalizeFileName(input: string, maxLength: number): string {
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

  // 5. Truncate while preserving the extension and whole Unicode characters.
  name = fitFileName(name, maxLength);

  // 6. Reject Windows reserved device names (`CON`, `con.txt`, `NUL.tar.gz`).
  const stemForCheck = name.split('.')[0] ?? '';
  if (WINDOWS_RESERVED_NAMES.has(stemForCheck.toUpperCase())) {
    name = fitFileName('_' + name, maxLength);
  }

  // 7. Final guard: never return an empty, dot-only or filler-only value.
  //    Input such as `...` or `/` is reduced to `_` by the traversal/separator
  //    passes above, which is safe but meaningless — prefer the fallback.
  const cleaned = name.replace(/^[.\s-]+/, '').replace(/[.\s-]+$/, '');
  return /^[_.\s]*$/.test(cleaned) ? '' : cleaned;
}

const utf8 = new TextEncoder();

function fitFileName(name: string, maxBytes: number): string {
  const buffer = new Uint8Array(maxBytes);
  const { read } = utf8.encodeInto(name, buffer);
  if (read === name.length) return name;

  const dot = name.lastIndexOf('.');
  if (dot > 0) {
    const extension = name.slice(dot);
    const size = utf8.encode(extension).length;
    if (size <= 16 && size < maxBytes) {
      const { read: stemLength } = utf8.encodeInto(name.slice(0, dot), buffer.subarray(size));
      const stem = name.slice(0, stemLength).replace(/[.\s]+$/, '');
      if (stem) return stem + extension;
    }
  }
  return name.slice(0, read);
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
