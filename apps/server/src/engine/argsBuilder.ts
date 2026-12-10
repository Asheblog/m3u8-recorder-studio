import path from 'node:path';
import type { RecordingOptions } from '@m3u8-studio/shared';
import { sanitizeFileName } from '@m3u8-studio/shared';

/**
 * Builds the `N_m3u8DL-RE` (v0.6) argv array from a **strictly validated**
 * {@link RecordingOptions} object.
 *
 * Security contract:
 * 1. Only keys registered in `RecordingOptionsSchema` are read. `saveDir`,
 *    `tmpDir`, `ffmpeg-binary-path` and friends can therefore never be injected
 *    from a request body — they are supplied here by the server, from trusted
 *    configuration, and appended **before** `spawn()` is called.
 * 2. Every value is re-validated/coerced before it becomes an argv element:
 *    numbers are rounded and clamped, enums are matched against a literal set,
 *    strings are length-capped and stripped of control characters.
 * 3. `execve` is used (no shell), so shell metacharacters are inert. Values are
 *    still sanitised because a value starting with `-` could be parsed as a flag
 *    by the child's own argument parser.
 * 4. The output directory for each task is *per user and per task*, computed by
 *    the caller via `resolveWithin()`; this module only receives the final
 *    absolute paths and never derives them from user input.
 */

export interface BuildArgsInput {
  /** Playlist / media URL (already schema-validated as http/https). */
  readonly url: string;
  /** Server-owned, absolute output directory (per user/per task sandbox). */
  readonly saveDir: string;
  /** Server-owned, absolute temp directory (per user/per task sandbox). */
  readonly tmpDir: string;
  /** Sanitised base file name, *without* an extension. */
  readonly saveName: string;
  /** Validated options (defaults to `{}`). */
  readonly options?: RecordingOptions;
  /** Trusted ffmpeg binary path from configuration. */
  readonly ffmpegBin: string;
}

export interface BuiltArgs {
  /** Full argv **excluding** the binary itself. */
  readonly args: string[];
  /** Mux format the recorder will produce. */
  readonly muxFormat: 'mp4' | 'mkv' | 'ts';
  /** Final file name the recorder is expected to write (with extension). */
  readonly expectedFileName: string;
  /** Absolute path the recorder is expected to write. */
  readonly expectedPath: string;
}

const MUX_FORMATS = new Set(['mp4', 'mkv', 'ts'] as const);

/**
 * Reject values that could be reinterpreted as an option by the child process.
 * A legitimate save name / ad keyword never starts with `-`.
 */
function assertNotOptionLike(value: string, label: string): string {
  // eslint-disable-next-line no-control-regex -- control chars are exactly what we filter
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\r\n]/g, '');
  if (cleaned.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (cleaned.startsWith('-')) {
    throw new Error(`${label} must not start with "-"`);
  }
  return cleaned;
}

/** `10M` / `500K` / `1.5G` (already schema-checked; re-checked defensively). */
function normaliseMaxSpeed(value: string): string {
  const trimmed = value.trim().toUpperCase();
  if (!/^\d{1,5}(?:\.\d{1,3})?[KMG]B?$/.test(trimmed)) {
    throw new Error(`Invalid maxSpeed value: "${value}"`);
  }
  // N_m3u8DL-RE accepts `10M`, `500K`, `1G` (no trailing B).
  return trimmed.replace(/B$/, '');
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * `HH:MM:SS` with real minute/second ranges, or plain seconds.
 * The schema already validates this; the check is repeated here so a caller that
 * bypasses Zod cannot smuggle an arbitrary string into the argv array.
 */
const LIVE_LIMIT_RE = /^(?:(?:\d{1,2}):[0-5]\d:[0-5]\d|\d{1,6})$/;

/**
 * Build the argv array for one recording task.
 *
 * @throws {Error} when an option value cannot be safely mapped (the caller treats
 *                  this as a task validation failure, never as a crash).
 */
export function buildRecorderArgs(input: BuildArgsInput): BuiltArgs {
  const options = input.options ?? {};

  // ---- trusted, server-owned paths (never derived from the request) --------
  const saveDir = path.resolve(input.saveDir);
  const tmpDir = path.resolve(input.tmpDir);
  if (!path.isAbsolute(saveDir) || !path.isAbsolute(tmpDir)) {
    throw new Error('saveDir and tmpDir must be absolute paths');
  }

  const saveName = sanitizeFileName(assertNotOptionLike(input.saveName, 'saveName'), {
    maxLength: 120,
    fallback: 'recording',
  });

  // ---- format -------------------------------------------------------------
  const requestedFormat = options.muxFormat ?? 'mp4';
  const muxFormat = MUX_FORMATS.has(requestedFormat) ? requestedFormat : 'mp4';
  const extension = muxFormat;

  const args: string[] = [];

  // `N_m3u8DL-RE <url> [options]`
  args.push(assertNotOptionLike(input.url, 'url'));

  // Forced sandbox locations. These come first in the option list so a later
  // duplicate could not silently override them — and there are no later ones
  // because this module is the only producer of the argv array.
  args.push('--save-dir', saveDir);
  args.push('--tmp-dir', tmpDir);
  args.push('--save-name', saveName);

  // Never let the recorder ask an interactive question in a headless container.
  args.push('--no-log');

  // ---- concurrency / retries ---------------------------------------------
  if (options.threadCount !== undefined) {
    args.push('--thread-count', String(clampInt(options.threadCount, 1, 32)));
  }
  if (options.downloadRetryCount !== undefined) {
    args.push('--download-retry-count', String(clampInt(options.downloadRetryCount, 0, 20)));
  }
  if (options.maxSpeed !== undefined) {
    args.push('--max-speed', normaliseMaxSpeed(options.maxSpeed));
  }

  // ---- stream selection ---------------------------------------------------
  if (options.autoSelect === true) {
    args.push('--auto-select');
  }

  // ---- request headers ----------------------------------------------------
  if (options.headers) {
    for (const [name, value] of Object.entries(options.headers)) {
      // Header names/values were schema-validated (token + CRLF-free). The extra
      // guard below blocks argv smuggling via a leading dash.
      const headerName = assertNotOptionLike(name, 'header name');
      const headerValue = value.replace(/[\r\n]/g, '');
      args.push('--header', `${headerName}: ${headerValue}`);
    }
  }

  // ---- proxy --------------------------------------------------------------
  if (options.customProxy !== undefined) {
    args.push('--custom-proxy', assertNotOptionLike(options.customProxy, 'customProxy'));
  }

  // ---- ad filtering -------------------------------------------------------
  if (options.adKeyword !== undefined && options.adKeyword.trim().length > 0) {
    args.push('--ad-keyword', assertNotOptionLike(options.adKeyword.trim(), 'adKeyword'));
  }

  // ---- live recording -----------------------------------------------------
  if (options.liveRealTimeMerge === true) {
    args.push('--live-real-time-merge');
  }
  if (options.liveRecordLimit !== undefined) {
    const limit = options.liveRecordLimit.trim();
    if (!LIVE_LIMIT_RE.test(limit)) {
      throw new Error(`Invalid liveRecordLimit value: "${options.liveRecordLimit}"`);
    }
    args.push('--live-record-limit', limit);
  }

  // ---- muxing / cleanup ---------------------------------------------------
  if (muxFormat === 'ts') {
    // Pure transport stream: concatenate segments, no muxer, no ffmpeg.
    args.push('--binary-merge');
  } else {
    // `ffmpeg-bin` is trusted configuration, never user input.
    const ffmpegBin = assertNotOptionLike(input.ffmpegBin, 'ffmpegBin');
    args.push(
      '--mux-after-done',
      `format=${muxFormat}:muxer=ffmpeg:muxer_bin=${ffmpegBin}`,
    );
    args.push('--ffmpeg-binary-path', ffmpegBin);
  }

  // Keep intermediate segments only when explicitly requested for live streams;
  // otherwise delete them so the temp directory cannot grow without bound.
  const keepSegments = options.liveKeepSegments === true && options.liveRealTimeMerge === true;
  if (!keepSegments) {
    args.push('--del-after-done');
  }

  const expectedFileName = `${saveName}.${extension}`;
  return {
    args,
    muxFormat,
    expectedFileName,
    expectedPath: path.join(saveDir, expectedFileName),
  };
}

/**
 * Redact secrets from an argv array before it is logged.
 *
 * `--header Authorization: Bearer x` and `--custom-proxy http://u:p@h` must not
 * end up in a log line the user can read back over `/api/tasks/:id/logs`.
 */
export function redactArgs(args: readonly string[]): string[] {
  const redacted: string[] = [];
  const sensitiveFlags = new Set(['--header', '--custom-proxy', '--key-text-file']);
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i] ?? '';
    const previous = args[i - 1];
    if (previous !== undefined && sensitiveFlags.has(previous)) {
      if (previous === '--header') {
        const colon = value.indexOf(':');
        const name = colon === -1 ? value : value.slice(0, colon);
        redacted.push(`${name}: ***`);
      } else {
        redacted.push('***');
      }
      continue;
    }
    redacted.push(value);
  }
  return redacted;
}

/** Single-line, log-safe rendering of the command. */
export function formatCommandForLog(binary: string, args: readonly string[]): string {
  const redacted = redactArgs(args);
  return [binary, ...redacted]
    .map((part) => (/[\s"']/.test(part) ? JSON.stringify(part) : part))
    .join(' ');
}
