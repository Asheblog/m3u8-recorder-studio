import path from 'node:path';
import type { QualityPolicy, RecordingOptions, SelectedStreamVariant } from '@m3u8-studio/shared';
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
  /**
   * Server-owned egress proxy (`http://127.0.0.1:<port>` of the SSRF filter).
   *
   * When set it is **always** emitted as `--custom-proxy` and overrides any
   * user-supplied `options.customProxy`: the child process must never be able to
   * reach the network except through the validating proxy. The caller
   * (`recorderManager`) additionally exports `HTTP_PROXY`/`HTTPS_PROXY` so the
   * recorder's own children (ffmpeg) are covered too.
   */
  readonly forcedProxyUrl?: string | null;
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

/**
 * Validate the server-supplied egress proxy URL (`http://127.0.0.1:<port>`).
 *
 * This value never comes from a request, but it is re-checked anyway: it is the
 * single pivot the whole child-process isolation depends on, so a malformed value
 * must fail loudly here rather than silently leaving the recorder unproxied.
 */
function normaliseProxyUrl(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid server egress proxy URL: "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`Server egress proxy must be an http:// URL, got "${parsed.protocol}"`);
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '::1') {
    throw new Error(`Server egress proxy must be a loopback address, got "${parsed.hostname}"`);
  }
  return trimmed;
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

/** Same shape the schema enforces; re-checked because this is the argv boundary. */
const RESOLUTION_RE = /^\d{2,5}x\d{2,5}$/;
const MAX_BANDWIDTH = 1_000_000_000;

/**
 * Re-validate a `selectedVariant` before it becomes an argv element.
 *
 * The value normally arrives through `RecordingOptionsSchema`, but this module is
 * the last gate between a request and the child's argument parser, so it never
 * trusts its caller. Anything not matching the documented shape fails loudly
 * instead of being reinterpreted as a flag.
 */
function normaliseSelectedVariant(variant: SelectedStreamVariant): {
  readonly resolution?: string;
  readonly bandwidth?: number;
  readonly matchBandwidth: boolean;
} {
  const { resolution, bandwidth } = variant;
  if (resolution === undefined && bandwidth === undefined) {
    throw new Error('selectedVariant must specify resolution or bandwidth');
  }
  if (resolution !== undefined && !RESOLUTION_RE.test(resolution)) {
    throw new Error(`Invalid selectedVariant resolution: "${resolution}"`);
  }
  if (bandwidth !== undefined) {
    if (!Number.isFinite(bandwidth) || bandwidth <= 0 || bandwidth > MAX_BANDWIDTH) {
      throw new Error(`Invalid selectedVariant bandwidth: "${String(bandwidth)}"`);
    }
  }
  return {
    ...(resolution === undefined ? {} : { resolution }),
    ...(bandwidth === undefined ? {} : { bandwidth: Math.round(bandwidth) }),
    matchBandwidth: variant.matchBandwidth === true,
  };
}

/**
 * Build the `--select-video` filter for one chosen variant.
 *
 * `bwMin`/`bwMax` are **kilobits per second**: `CommandInvoker.ParseStreamFilter`
 * multiplies each value by 1000 before comparing it with the manifest's
 * `BANDWIDTH`, so passing raw bits would filter everything out with zero matches.
 * A ±2 % window absorbs the rounding between `BANDWIDTH` and `AVERAGE-BANDWIDTH`
 * without overlapping the neighbouring variant.
 */
export function buildVariantFilter(variant: SelectedStreamVariant): string {
  const normalised = normaliseSelectedVariant(variant);
  const parts: string[] = [];
  if (normalised.resolution !== undefined) {
    // Anchored so `1920x1080` cannot also match e.g. `11920x1080`.
    parts.push(`res=^${normalised.resolution}$`);
  }
  const { bandwidth } = normalised;
  // A resolution alone is only ambiguous when another variant shares it
  // (`CCTV-4 Europe`: two `960x540` entries), which the picker flags with
  // `matchBandwidth`. Without a resolution the bitrate is the only identity.
  if (bandwidth !== undefined && (normalised.matchBandwidth || normalised.resolution === undefined)) {
    const kbps = Math.round(bandwidth / 1000);
    const tolerance = Math.max(2, Math.round(kbps * 0.02));
    parts.push(`bwMin=${Math.max(0, kbps - tolerance)}`);
    parts.push(`bwMax=${kbps + tolerance}`);
  }
  parts.push('for=best');
  return parts.join(':');
}

/** Apply the non-interactive stream selection for one task's options. */
function applyStreamSelection(args: string[], options: RecordingOptions): void {
  if (options.selectedVariant !== undefined) {
    // `--auto-select` must NOT accompany this: it would win and the pick would be lost.
    args.push('--select-video', buildVariantFilter(options.selectedVariant));
    // Without this the separate audio renditions are filtered out entirely.
    args.push('--select-audio', 'best');
    return;
  }

  const policy: QualityPolicy = options.qualityPolicy ?? 'best';
  if (policy === 'worst') {
    args.push('--select-video', 'worst');
    args.push('--select-audio', 'best');
    return;
  }

  // `best` — and every cap that the caller already resolved into a variant —
  // falls back to the engine's own default selection, which also handles audio
  // and subtitle renditions optimally.
  args.push('--auto-select');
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
  // The supervisor reads engine status messages, independently of host locale.
  args.push('--ui-language', 'en-US');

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
  //
  // The recorder is spawned detached (`stdio: ['ignore', 'pipe', 'pipe']`), so it
  // can never receive the keystrokes its interactive variant menu waits for.
  // Every branch below therefore terminates in a non-interactive selector.
  //
  // Two engine behaviours, verified against `N_m3u8DL-RE` `Program.cs` and
  // `FilterUtil.cs`, constrain the emitted flags:
  //
  // 1. `--auto-select` **short-circuits** the video filter (`if (AutoSelect) …
  //    else if (VideoFilter != null) …`), so combining the two silently ignores
  //    the user's choice. The two flags are mutually exclusive here.
  // 2. `DoFilterKeep(audios, null)` returns an empty list, and the selected
  //    streams become `video + audio + subtitle`. A `--select-video` run without
  //    `--select-audio` therefore **drops** every `#EXT-X-MEDIA:TYPE=AUDIO`
  //    rendition — real (measured) on `BabyFirst (720p)`, which would record
  //    without sound. `--select-audio best` is always paired with it.
  applyStreamSelection(args, options);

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
  // The server-side egress proxy wins over a user-supplied one. Letting the child
  // talk to a user proxy *instead* of the filter would defeat the whole point of
  // the isolation, and N_m3u8DL-RE accepts only one `--custom-proxy`.
  const forcedProxy = normaliseProxyUrl(input.forcedProxyUrl);
  if (forcedProxy !== null) {
    args.push('--custom-proxy', forcedProxy);
  } else if (options.customProxy !== undefined) {
    args.push('--custom-proxy', assertNotOptionLike(options.customProxy, 'customProxy'));
  }

  // ---- ad filtering -------------------------------------------------------
  if (options.adKeyword !== undefined && options.adKeyword.trim().length > 0) {
    args.push('--ad-keyword', assertNotOptionLike(options.adKeyword.trim(), 'adKeyword'));
  }

  // ---- live recording -----------------------------------------------------
  // `--live-record-limit` on its own does NOT merge recorded segments: without
  // `--live-real-time-merge` the engine only writes per-segment files into the
  // temp dir, so `handleClose` finds no output and fails the task with
  // `NO_OUTPUT` (observed against a live IPTV stream in production). A live cap
  // therefore implies real-time merging unless the caller explicitly opted out.
  const liveRealTimeMerge =
    options.liveRealTimeMerge === true ||
    (options.liveRealTimeMerge !== false && options.liveRecordLimit !== undefined);
  if (liveRealTimeMerge) {
    args.push('--live-real-time-merge');
    // Merge as we go, then drop each segment: bounded disk usage.
    if (options.liveKeepSegments !== true) {
      args.push('--live-keep-segments', 'false');
    }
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
    args.push('--mux-after-done', `format=${muxFormat}:muxer=ffmpeg`);
    // Only pass an explicit path when it really is one: `N_m3u8DL-RE` validates
    // `--ffmpeg-binary-path` with `File.Exists` and never searches `PATH`, so a
    // bare `ffmpeg` aborts the run with `FileNotFoundException`. Left unset, the
    // engine resolves `ffmpeg` on `PATH` by itself.
    if (path.isAbsolute(ffmpegBin) || ffmpegBin.includes('/') || ffmpegBin.includes('\\')) {
      args.push('--ffmpeg-binary-path', ffmpegBin);
    }
  }

  // Keep intermediate segments only when explicitly requested for live streams;
  // otherwise delete them so the temp directory cannot grow without bound.
  const keepSegments = options.liveKeepSegments === true && liveRealTimeMerge;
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
      } else if (previous === '--custom-proxy' && isInternalEgressProxy(value)) {
        // The server's own SSRF filter on loopback: no credential to hide, and
        // showing it is what lets an operator confirm the isolation is active.
        redacted.push(value);
      } else {
        redacted.push('***');
      }
      continue;
    }
    redacted.push(value);
  }
  return redacted;
}

/**
 * True for the server's built-in loopback egress proxy.
 *
 * Credentials can never appear in these URLs (`new URL` would keep them, so they
 * are checked explicitly), which is what makes it safe to leave them readable in
 * the log tail.
 */
export function isInternalEgressProxy(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return (
      parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

/** Single-line, log-safe rendering of the command. */
export function formatCommandForLog(binary: string, args: readonly string[]): string {
  const redacted = redactArgs(args);
  return [binary, ...redacted]
    .map((part) => (/[\s"']/.test(part) ? JSON.stringify(part) : part))
    .join(' ');
}
