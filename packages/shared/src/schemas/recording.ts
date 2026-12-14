import { z } from 'zod';
import { BytesSchema, DescriptionSchema, IdSchema, IsoDateTimeSchema } from './common.js';

/**
 * Recording task contracts.
 *
 * ## Security note
 * `RecordingOptionsSchema` is a **strict allow-list**. Every property that the
 * recorder (ffmpeg / N_m3u8DL-RE / aria2) understands is registered explicitly
 * below. Anything else — most importantly process-level escape hatches such as
 * `ffmpeg-binary-path`, `save-dir` or `tmp-dir` — is rejected with an
 * `unrecognized_keys` issue. This is the single source of truth used by the
 * HTTP layer before a payload is ever handed to a child process.
 */

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const TaskStatusSchema = z.enum([
  'queued',
  'running',
  'muxing',
  'completed',
  'failed',
  'cancelled',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const MuxFormatSchema = z.enum(['mp4', 'mkv', 'ts']);
export type MuxFormat = z.infer<typeof MuxFormatSchema>;

/**
 * Declarative quality preference for a multi-variant (master) playlist.
 *
 * `best` means "let the engine pick the highest variant", which is also the
 * default when nothing is specified. The resolution caps are resolved into a
 * concrete `--select-video` filter on the server, because the engine's own
 * interactive selection menu cannot be used from a detached (no-TTY) child.
 */
export const QualityPolicySchema = z.enum([
  'best',
  'max_1080p',
  'max_720p',
  'max_480p',
  'worst',
]);
export type QualityPolicy = z.infer<typeof QualityPolicySchema>;

/** `1920x1080` — the exact shape an HLS `RESOLUTION=` attribute uses. */
export const VariantResolutionSchema = z
  .string()
  .trim()
  .regex(/^\d{2,5}x\d{2,5}$/, 'resolution must be WIDTHxHEIGHT, e.g. 1920x1080');
export type VariantResolution = z.infer<typeof VariantResolutionSchema>;

/**
 * One concrete variant the user picked in the quality dialog.
 *
 * Only these two numbers ever reach the recorder CLI (as a `res=` / `bwMin` /
 * `bwMax` filter), so the value stays a *selection hint* rather than a URL:
 * the recorder always re-reads the original master playlist. That is what keeps
 * `#EXT-X-MEDIA:TYPE=AUDIO` tracks (verified to exist on real channels such as
 * `BabyFirst`) attached to the chosen video variant.
 */
export const SelectedStreamVariantSchema = z
  .object({
    /** Exact `WIDTHxHEIGHT` of the chosen variant. */
    resolution: VariantResolutionSchema.optional(),
    /** Recorder's variant bandwidth in bits per second: average, if declared. */
    bandwidth: z.number().int().min(1).max(1_000_000_000).optional(),
    /**
     * Also pin the bandwidth. Required to distinguish two variants that share a
     * resolution but differ in bitrate (observed on `CCTV-4 Europe`).
     */
    matchBandwidth: z.boolean().optional(),
    /** Human readable label, kept only for logs/traceability. */
    label: z.string().trim().max(120).optional(),
  })
  .strict()
  .refine(
    (value) => value.resolution !== undefined || value.bandwidth !== undefined,
    { message: 'selectedVariant must specify resolution or bandwidth' },
  );
export type SelectedStreamVariant = z.infer<typeof SelectedStreamVariantSchema>;

/* -------------------------------------------------------------------------- */
/* URL primitive                                                               */
/* -------------------------------------------------------------------------- */

const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * URL that is guaranteed to use the `http:` or `https:` scheme.
 *
 * Rejects `file:`, `ftp:`, `javascript:`, `data:`, protocol-relative values and
 * anything else that could be abused as a local-file / SSRF vector.
 */
export const HttpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .superRefine((value, ctx) => {
    // Reject control characters and whitespace up-front: they are never valid
    // in a URL we accept and they are a common header-injection smuggler.
    // eslint-disable-next-line no-control-regex -- deliberately matching control chars
    if (/[\u0000-\u0020\u007f]/.test(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'URL must not contain whitespace or control characters',
      });
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid URL' });
      return;
    }

    if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `URL protocol "${parsed.protocol}" is not allowed; only http: and https: are supported`,
      });
      return;
    }

    if (parsed.hostname.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'URL must include a host' });
    }
  });
export type HttpUrl = z.infer<typeof HttpUrlSchema>;

/* -------------------------------------------------------------------------- */
/* Recording option field primitives                                           */
/* -------------------------------------------------------------------------- */

/**
 * Save name template. Path separators and control chars are rejected outright;
 * final hardening happens in `sanitizeFileName()`.
 */
export const SaveNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  // eslint-disable-next-line no-control-regex -- deliberately matching control chars
  .refine((value) => !/[\\/\u0000-\u001f\u007f]/.test(value), {
    message: 'saveName must not contain path separators or control characters',
  })
  .refine((value) => !value.includes('..'), {
    message: 'saveName must not contain ".."',
  });
export type SaveName = z.infer<typeof SaveNameSchema>;

/** `10M` / `500K` / `1.5G` (optional `B` suffix, case insensitive). */
export const MaxSpeedSchema = z
  .string()
  .trim()
  .regex(/^\d{1,5}(?:\.\d{1,3})?[KMG]B?$/i, 'maxSpeed must look like 10M, 500K or 1.5G');
export type MaxSpeed = z.infer<typeof MaxSpeedSchema>;

/**
 * Either `HH:MM:SS` (`01:30:00`) or a plain number of seconds (`5400`).
 */
export const LiveRecordLimitSchema = z
  .string()
  .trim()
  .regex(
    /^(?:\d{1,2}:\d{2}:\d{2}|\d{1,6})$/,
    'liveRecordLimit must be HH:MM:SS or a number of seconds',
  )
  .superRefine((value, ctx) => {
    const parts = value.split(':');
    if (parts.length !== 3) return; // plain-seconds form is always valid
    const [h, m, s] = parts as [string, string, string];
    const minutes = Number(m);
    const seconds = Number(s);
    if (minutes > 59) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'minutes must be 00-59' });
    }
    if (seconds > 59) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'seconds must be 00-59' });
    }
    if (Number(h) > 99) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'hours must be 00-99' });
    }
  });
export type LiveRecordLimit = z.infer<typeof LiveRecordLimitSchema>;

/** Header name: RFC 7230 token, no whitespace / CRLF / colon possible. */
export const HeaderNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/, 'invalid HTTP header name');
export type HeaderName = z.infer<typeof HeaderNameSchema>;

/** Header value: printable, no CR / LF (header-injection guard). */
export const HeaderValueSchema = z
  .string()
  .max(2048)
  // eslint-disable-next-line no-control-regex -- CRLF/header-injection guard by design
  .refine((value) => !/[\r\n\u0000]/.test(value), {
    message: 'header values must not contain CR, LF or NUL',
  })
  // eslint-disable-next-line no-control-regex -- control-char guard by design
  .refine((value) => !/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value), {
    message: 'header values must not contain control characters',
  });
export type HeaderValue = z.infer<typeof HeaderValueSchema>;

export const RequestHeadersSchema = z.record(HeaderNameSchema, HeaderValueSchema);
export type RequestHeaders = z.infer<typeof RequestHeadersSchema>;

const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:']);

export const CustomProxySchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .superRefine((value, ctx) => {
    // eslint-disable-next-line no-control-regex -- deliberately matching control chars
    if (/[\s\u0000-\u001f\u007f]/.test(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'proxy must not contain whitespace' });
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid proxy URL' });
      return;
    }
    if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'proxy must use http://, https:// or socks5://',
      });
      return;
    }
    if (parsed.hostname.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'proxy must include a host' });
    }
  });
export type CustomProxy = z.infer<typeof CustomProxySchema>;

/* -------------------------------------------------------------------------- */
/* RecordingOptions — the strict allow-list                                    */
/* -------------------------------------------------------------------------- */

/**
 * The complete set of per-task recording options.
 *
 * `.strict()` is load bearing: it is what blocks privilege-escalation style
 * payloads from reaching the downloader/muxer CLI.
 */
export const RecordingOptionsSchema = z
  .object({
    /** Output file name (without directory). */
    saveName: SaveNameSchema.optional(),
    /** Downloader thread count. */
    threadCount: z.number().int().min(1).max(32).optional(),
    /** Per-segment download retries. */
    downloadRetryCount: z.number().int().min(0).max(20).optional(),
    /** Download speed cap, e.g. `10M`, `500K`. */
    maxSpeed: MaxSpeedSchema.optional(),
    /** Container produced by the muxer. */
    muxFormat: MuxFormatSchema.optional(),
    /** Merge live segments in real time instead of at the end. */
    liveRealTimeMerge: z.boolean().optional(),
    /** Keep intermediate `.ts` segments after a live recording. */
    liveKeepSegments: z.boolean().optional(),
    /** Live recording cap: `HH:MM:SS` or seconds. */
    liveRecordLimit: LiveRecordLimitSchema.optional(),
    /** Extra HTTP request headers, CRLF-free by construction. */
    headers: RequestHeadersSchema.optional(),
    /** Upstream proxy: http(s):// or socks5:// only. */
    customProxy: CustomProxySchema.optional(),
    /** Ad filter keyword (N_m3u8DL-RE `--ad-keyword`), max 200 chars. */
    adKeyword: z.string().trim().max(200).optional(),
    /** @deprecated Headless selection is always automatic; use qualityPolicy or selectedVariant. */
    autoSelect: z.boolean().optional(),
    /**
     * Quality preference for a multi-variant playlist. `best` (or omitted) maps
     * to `--auto-select`; the resolution caps and `worst` are resolved into an
     * explicit `--select-video` filter so the detached recorder never waits for
     * an interactive prompt it could never receive.
     */
    qualityPolicy: QualityPolicySchema.optional(),
    /** Explicit variant chosen in the quality dialog; wins over `qualityPolicy`. */
    selectedVariant: SelectedStreamVariantSchema.optional(),
  })
  .strict();
export type RecordingOptions = z.infer<typeof RecordingOptionsSchema>;

/**
 * `RecordingOptionsSchema` with every key optional — used for PATCH endpoints.
 * `.strict()` survives `.partial()`, so unknown keys are still rejected.
 */
export const PartialRecordingOptionsSchema = RecordingOptionsSchema.partial().strict();
export type PartialRecordingOptions = z.infer<typeof PartialRecordingOptionsSchema>;

/* -------------------------------------------------------------------------- */
/* Stream probing (quality selection)                                         */
/* -------------------------------------------------------------------------- */

/**
 * One selectable video variant of an HLS master playlist, as reported by
 * `POST /api/tasks/probe-stream`.
 *
 * `resolution`/`width`/`height`/`bandwidth`/`frameRate`/`codecs` are all
 * nullable because real-world manifests routinely omit them — the built-in
 * `iptv-org` sources return variants with `BANDWIDTH` but no `RESOLUTION`, and
 * audio-only stubs carry no video attributes at all.
 */
export const StreamVariantSchema = z
  .object({
    /** Stable identity based on the recorder's resolution and bandwidth filters. */
    id: z.string().min(1).max(200),
    resolution: VariantResolutionSchema.nullable(),
    width: z.number().int().positive().max(20000).nullable(),
    height: z.number().int().positive().max(20000).nullable(),
    /** Bits per second used for recorder matching: average if declared, otherwise peak. */
    bandwidth: z.number().int().nonnegative().max(10_000_000_000).nullable(),
    frameRate: z.number().positive().max(1000).nullable(),
    codecs: z.string().max(200).nullable(),
    /** Ready-to-render label, e.g. `1080p · 6.8 Mbps · 50fps`. */
    label: z.string().min(1).max(120),
    /** Another variant shares this resolution, so the bitrate must also be pinned. */
    duplicateResolution: z.boolean(),
  })
  .strict();
export type StreamVariant = z.infer<typeof StreamVariantSchema>;

/**
 * Probe one stream for selectable qualities.
 *
 * Exactly one of `url` / `channelId` is required: `url` covers a pasted link
 * (workspace / batch / schedule), `channelId` covers a saved IPTV channel so the
 * caller never has to handle the channel's credentials-bearing URL itself.
 */
export const ProbeStreamRequestSchema = z
  .object({
    url: HttpUrlSchema.optional(),
    channelId: IdSchema.optional(),
    headers: RequestHeadersSchema.optional(),
    customProxy: CustomProxySchema.optional(),
  })
  .strict()
  .refine((value) => (value.url !== undefined) !== (value.channelId !== undefined), {
    message: 'Provide exactly one of url or channelId',
  });
export type ProbeStreamRequest = z.infer<typeof ProbeStreamRequestSchema>;

/**
 * Probe result.
 *
 * - `master`      ≥ 2 distinct video variants — a quality choice is meaningful
 * - `single`      a valid playlist with exactly one variant — nothing to ask
 * - `non_hls`     reachable but not an HLS playlist (e.g. raw MPEG-TS / FLV)
 * - `unreachable` network error, timeout or non-2xx answer — record anyway
 *
 * `unreachable` never fails task creation: probing is an optimisation for the
 * prompt, and the recorder remains the authoritative fetch.
 */
export const ProbeStreamResponseSchema = z
  .object({
    kind: z.enum(['master', 'single', 'non_hls', 'unreachable']),
    /** Master playlist declares standalone `TYPE=AUDIO` renditions. */
    hasSeparateAudio: z.boolean(),
    /** Highest-to-lowest, audio-only stubs removed, duplicates collapsed. */
    variants: z.array(StreamVariantSchema).max(64),
    /** Short, non-sensitive explanation for `unreachable`. */
    reason: z.string().max(300).optional(),
  })
  .strict();
export type ProbeStreamResponse = z.infer<typeof ProbeStreamResponseSchema>;

/* -------------------------------------------------------------------------- */
/* Task creation                                                               */
/* -------------------------------------------------------------------------- */

export const CreateTaskSchema = z
  .object({
    /** Source playlist / media URL (http or https only). */
    url: HttpUrlSchema,
    /** Optional display title shown in the UI. */
    title: z.string().trim().max(200).optional(),
    /** Group the task belongs to (per-user grouping, not a user-group). */
    groupId: IdSchema.nullable().optional(),
    /** Preset the options were derived from, kept for traceability. */
    presetId: IdSchema.nullable().optional(),
    /** Scheduling priority, lower runs first. */
    priority: z.number().int().min(0).max(100).optional(),
    /** Start automatically once accepted. */
    autoStart: z.boolean().optional(),
    options: RecordingOptionsSchema.optional(),
  })
  .strict();
export type CreateTask = z.infer<typeof CreateTaskSchema>;

export const BatchCreateTasksSchema = z
  .object({
    tasks: z.array(CreateTaskSchema).min(1).max(100),
    /** Apply the same option overrides to every task in the batch. */
    sharedOptions: RecordingOptionsSchema.optional(),
  })
  .strict();
export type BatchCreateTasks = z.infer<typeof BatchCreateTasksSchema>;

/* -------------------------------------------------------------------------- */
/* Task record                                                                 */
/* -------------------------------------------------------------------------- */

export const TaskRecordSchema = z
  .object({
    id: IdSchema,
    userId: IdSchema,
    url: HttpUrlSchema,
    title: z.string().max(200).nullable().optional(),
    groupId: IdSchema.nullable().optional(),
    status: TaskStatusSchema,
    /** The recorder detected live media on the current attempt. */
    isLive: z.boolean().optional(),
    progress: z.number().min(0).max(100),
    /** 0-100 while `queued`, `null` once terminal. */
    speedBytesPerSecond: BytesSchema.nullable().optional(),
    downloadedBytes: BytesSchema,
    totalBytes: BytesSchema.nullable().optional(),
    outputPath: z.string().max(1024).nullable().optional(),
    fileName: z.string().max(255).nullable().optional(),
    muxFormat: MuxFormatSchema,
    options: RecordingOptionsSchema,
    errorCode: z.string().max(64).nullable().optional(),
    errorMessage: z.string().max(2000).nullable().optional(),
    /** Number of retries already performed for this task. */
    retryCount: z.number().int().nonnegative().optional(),
    priority: z.number().int().min(0).max(100).optional(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    startedAt: IsoDateTimeSchema.nullable().optional(),
    finishedAt: IsoDateTimeSchema.nullable().optional(),
  })
  .strict();
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

/* -------------------------------------------------------------------------- */
/* Task groups (per-user folders)                                              */
/* -------------------------------------------------------------------------- */

export const TaskGroupSchema = z
  .object({
    id: IdSchema,
    userId: IdSchema,
    name: z.string().trim().min(1).max(64),
    description: DescriptionSchema.nullable().optional(),
    color: z
      .string()
      .regex(/^#[0-9A-Fa-f]{6}$/, 'color must be a #RRGGBB hex value')
      .nullable()
      .optional(),
    sortOrder: z.number().int().nonnegative().optional(),
    taskCount: z.number().int().nonnegative().optional(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type TaskGroup = z.infer<typeof TaskGroupSchema>;

export const CreateTaskGroupSchema = TaskGroupSchema.pick({ name: true }).extend({
  description: DescriptionSchema.nullable().optional(),
  color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .nullable()
    .optional(),
  sortOrder: z.number().int().nonnegative().optional(),
}).strict();
export type CreateTaskGroup = z.infer<typeof CreateTaskGroupSchema>;

export const UpdateTaskGroupSchema = CreateTaskGroupSchema.partial().strict();
export type UpdateTaskGroup = z.infer<typeof UpdateTaskGroupSchema>;

/* -------------------------------------------------------------------------- */
/* Task presets                                                                */
/* -------------------------------------------------------------------------- */

/**
 * A reusable template of recording options.
 *
 * Shared verbatim by the web UI (form defaults), the server (persistence +
 * validation on create/update) and the desktop client (offline defaults).
 */
export const TaskPresetSchema = z
  .object({
    id: IdSchema,
    userId: IdSchema.nullable().optional(),
    /** `true` for the seeded presets shipped with the application. */
    isSystem: z.boolean().optional(),
    name: z.string().trim().min(1).max(64),
    description: DescriptionSchema.nullable().optional(),
    /** Human readable template, supports `{title}` / `{date}` / `{index}`. */
    nameTemplate: z.string().trim().max(200).optional(),
    /** Partial options merged over the built-in defaults. */
    options: PartialRecordingOptionsSchema,
    sortOrder: z.number().int().nonnegative().optional(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type TaskPreset = z.infer<typeof TaskPresetSchema>;

export const CreateTaskPresetSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    description: DescriptionSchema.nullable().optional(),
    nameTemplate: z.string().trim().max(200).optional(),
    options: PartialRecordingOptionsSchema.default({}),
    sortOrder: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CreateTaskPreset = z.infer<typeof CreateTaskPresetSchema>;

export const UpdateTaskPresetSchema = CreateTaskPresetSchema.partial().strict();
export type UpdateTaskPreset = z.infer<typeof UpdateTaskPresetSchema>;

/** Options a preset may legitimately carry (typed helper for UI consumers). */
export const PRESET_OPTION_KEYS = Object.keys(RecordingOptionsSchema.shape) as Array<
  keyof RecordingOptions
>;
