import type {
  ProbeStreamResponse,
  QualityPolicy,
  SelectedStreamVariant,
  StreamVariant,
} from '@m3u8-studio/shared';

import { safeFetch, SsrfError } from '../security/ssrf.js';

/**
 * HLS master-playlist variant probing.
 *
 * Two jobs:
 *
 * 1. **Report what a URL actually offers.** Real playlists disagree with their
 *    own channel names: the built-in `iptv-org` list calls a stream
 *    `BabyFirst (720p)` while its master playlist tops out at `1920x1080`, and
 *    `CCTV-9 (576i)` advertises `1920x1080`. Only the manifest is authoritative,
 *    so the quality dialog is fed from here.
 * 2. **Resolve a declarative quality policy into one concrete variant.** The
 *    recorder runs detached (`stdio: ['ignore', 'pipe', 'pipe']`), so the
 *    engine's interactive selection menu can never be used. A cap such as
 *    `max_720p` therefore has to become an explicit `--select-video` filter,
 *    which needs the variant list first.
 *
 * ## Why variants are deduplicated and sorted here
 * Measured against the five built-in subscriptions:
 *
 * - `iptv-org` masters repeat one variant three times (`CCTV-9` lists
 *   `1920x1080 @ 4.7 Mbps` thrice) — a dialog listing it three times is noise
 *   and, worse, three identical rows look like a rendering bug.
 * - Two variants can share a resolution and differ only in bitrate
 *   (`CCTV-4 Europe`: two `960x540` entries, 3.19 vs 1.19 Mbps), so the dialog
 *   must show both *and* the selection must pin the bitrate too.
 * - Audio-only stubs (`CGNTV Chinese`: a `211 kbps` entry with no resolution)
 *   are not video choices at all; they are dropped as soon as any variant does
 *   carry a resolution.
 */

/** Upper bound on the manifest body we are willing to read while probing. */
const PROBE_MAX_BYTES = 256 * 1024;
/** Default probe budget: long enough for a real manifest, short enough to not stall a click. */
const PROBE_TIMEOUT_MS = 2500;
const TRANSPORT_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'keep-alive',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'expect',
]);

interface ParsedAttributeList {
  readonly [key: string]: string;
}

/**
 * Parse an HLS attribute list (`KEY=value,KEY="quoted,value"`).
 *
 * A naive `split(',')` corrupts `CODECS="avc1.4d401f,mp4a.40.2"` — the exact
 * shape every one of the probed `iptv-org` variants produces.
 */
export function parseAttributeList(input: string): ParsedAttributeList {
  const attributes: Record<string, string> = {};
  let index = 0;
  while (index < input.length) {
    const equals = input.indexOf('=', index);
    if (equals === -1) break;
    const key = input.slice(index, equals).trim().toUpperCase();
    let cursor = equals + 1;
    while (cursor < input.length && input[cursor] === ' ') cursor += 1;

    let value = '';
    if (input[cursor] === '"') {
      const closing = input.indexOf('"', cursor + 1);
      if (closing === -1) {
        value = input.slice(cursor + 1);
        cursor = input.length;
      } else {
        value = input.slice(cursor + 1, closing);
        cursor = closing + 1;
      }
    } else {
      const comma = input.indexOf(',', cursor);
      value = comma === -1 ? input.slice(cursor) : input.slice(cursor, comma);
      cursor = comma === -1 ? input.length : comma;
    }
    if (key.length > 0) attributes[key] = value.trim();

    // Skip to the next attribute, tolerating quoted commas already consumed.
    while (cursor < input.length && input[cursor] !== ',') cursor += 1;
    index = cursor + 1;
  }
  return attributes;
}

/** `1920x1080` -> `{ width: 1920, height: 1080 }`; `null` when absent/malformed. */
export function parseResolution(value: string | null | undefined): {
  width: number;
  height: number;
  resolution: string;
} | null {
  if (value === null || value === undefined) return null;
  const match = /^\s*([1-9]\d{1,4})\s*[x*]\s*([1-9]\d{1,4})\s*$/i.exec(value);
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width > 20_000 || height > 20_000) {
    return null;
  }
  return { width, height, resolution: `${width}x${height}` };
}

function positiveNumber(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseBandwidth(value: string | undefined): number | null {
  const rate = positiveNumber(value);
  return rate !== null && Number.isInteger(rate) && rate <= 1_000_000_000 ? rate : null;
}

/** `6.8 Mbps`, `720 kbps`, `1.2 Mbps` — compact, tabular-friendly. */
export function formatBitrate(bandwidth: number | null): string | null {
  if (bandwidth === null || !Number.isFinite(bandwidth) || bandwidth <= 0) return null;
  if (bandwidth >= 1_000_000) {
    const mbps = bandwidth / 1_000_000;
    return `${mbps >= 10 ? mbps.toFixed(1) : mbps.toFixed(2)} Mbps`;
  }
  return `${Math.round(bandwidth / 1000)} kbps`;
}

/** `1080p` / `4K` / `2160p`, derived from the height. */
function resolutionLabel(height: number | null): string | null {
  if (height === null) return null;
  if (height >= 2000) return `4K (${height}p)`;
  return `${height}p`;
}

/** `avc1.4d401f,mp4a.40.2` -> `H.264 · AAC` (best effort, never throws). */
function codecLabel(codecs: string | null): string | null {
  if (codecs === null || codecs.length === 0) return null;
  const labels: string[] = [];
  for (const raw of codecs.split(',')) {
    const codec = raw.trim().toLowerCase();
    if (codec.length === 0) continue;
    if (codec.startsWith('avc1') || codec.startsWith('avc3')) labels.push('H.264');
    else if (codec.startsWith('hvc1') || codec.startsWith('hev1')) labels.push('H.265');
    else if (codec.startsWith('av01')) labels.push('AV1');
    else if (codec.startsWith('vp09') || codec.startsWith('vp9')) labels.push('VP9');
    else if (codec.startsWith('mp4a')) labels.push('AAC');
    else if (codec.startsWith('ac-3') || codec.startsWith('ec-3')) labels.push('AC-3');
    else if (codec.startsWith('opus')) labels.push('Opus');
  }
  return [...new Set(labels)].length > 0 ? [...new Set(labels)].join(' · ') : null;
}

function variantId(width: number | null, height: number | null, bandwidth: number | null): string {
  const resolution = width !== null && height !== null ? `${width}x${height}` : 'unknown';
  return `${resolution}@${bandwidth ?? 0}`;
}

/** Compose the label shown in the quality dialog. */
function buildLabel(input: {
  width: number | null;
  height: number | null;
  bandwidth: number | null;
  frameRate: number | null;
  codecs: string | null;
}): string {
  const parts: string[] = [];
  const resolution = resolutionLabel(input.height);
  if (resolution !== null) parts.push(resolution);
  else if (input.bandwidth !== null) parts.push(formatBitrate(input.bandwidth) ?? '未知清晰度');
  else parts.push('未知清晰度');

  const bitrate = formatBitrate(input.bandwidth);
  if (bitrate !== null && resolution !== null) parts.push(bitrate);

  if (input.frameRate !== null) {
    const rounded = Math.round(input.frameRate * 100) / 100;
    parts.push(`${Number.isInteger(rounded) ? rounded : rounded.toFixed(2)}fps`);
  }
  const codec = codecLabel(input.codecs);
  if (codec !== null) parts.push(codec);

  return parts.join(' · ');
}

export interface ParsedMasterPlaylist {
  /** The body really is a master (multivariant) playlist. */
  readonly isMaster: boolean;
  /** At least one `#EXT-X-MEDIA:TYPE=AUDIO` rendition exists. */
  readonly hasSeparateAudio: boolean;
  /** Highest-to-lowest, deduplicated, audio-only stubs removed. */
  readonly variants: StreamVariant[];
}

/**
 * Parse an HLS playlist and report its selectable video variants.
 *
 * A single-variant master still counts as `isMaster: true` (it *is* a master),
 * but yields exactly one variant, which is what the callers key off to decide
 * whether asking the user is meaningful at all.
 */
export function parseHlsMasterVariants(playlistText: string): ParsedMasterPlaylist {
  const text = playlistText.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);

  const raw: Array<{
    width: number | null;
    height: number | null;
    bandwidth: number | null;
    frameRate: number | null;
    codecs: string | null;
    video: boolean;
  }> = [];
  let sawStreamInf = false;
  let hasSeparateAudio = false;

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();

    if (/^#EXT-X-MEDIA:/i.test(trimmed)) {
      const attributes = parseAttributeList(trimmed.slice('#EXT-X-MEDIA:'.length));
      if ((attributes.TYPE ?? '').toUpperCase() === 'AUDIO') hasSeparateAudio = true;
      continue;
    }

    if (!/^#EXT-X-STREAM-INF:/i.test(trimmed)) continue;
    sawStreamInf = true;
    const uri = lines[index + 1]?.trim();
    if (!uri || uri.startsWith('#')) continue;
    const attributes = parseAttributeList(trimmed.slice('#EXT-X-STREAM-INF:'.length));
    const parsedResolution = parseResolution(attributes.RESOLUTION);
    // Match the recorder's HLSExtractor, which prefers the average to the peak.
    const bandwidth = parseBandwidth(attributes['AVERAGE-BANDWIDTH']) ?? parseBandwidth(attributes.BANDWIDTH);
    if (parsedResolution === null && bandwidth === null) continue;
    const parsedFrameRate = positiveNumber(attributes['FRAME-RATE']);
    const frameRate = parsedFrameRate !== null && parsedFrameRate <= 1000 ? parsedFrameRate : null;
    const codecs = attributes.CODECS?.slice(0, 200) ?? null;
    const codecList = codecs?.split(',').map((codec) => codec.trim()) ?? [];
    const video = parsedResolution !== null || frameRate !== null || codecList.some((codec) =>
      /^(?:avc[13]|hvc1|hev1|av01|vp0[89]|vp9|dvhe|dvh1)(?:\.|$)/i.test(codec),
    );
    if (!video && codecList.length > 0 && codecList.every((codec) =>
      /^(?:mp4a|ac-3|ec-3|ac-4|opus|flac|alac)(?:\.|$)/i.test(codec),
    )) continue;
    raw.push({
      width: parsedResolution?.width ?? null,
      height: parsedResolution?.height ?? null,
      bandwidth,
      frameRate,
      codecs,
      video,
    });
  }

  if (!sawStreamInf) {
    // A media playlist (`#EXTINF:` / `#EXT-X-TARGETDURATION:`) is a single stream.
    return { isMaster: false, hasSeparateAudio, variants: [] };
  }

  // When video metadata exists, unclassified entries may be audio stubs. A
  // bitrate-only master still needs to offer its distinguishable levels.
  const videoRaw = raw.some((entry) => entry.video)
    ? raw.filter((entry) => entry.video)
    : raw;

  const deduped = new Map<string, StreamVariant>();
  for (const entry of videoRaw) {
    const id = variantId(entry.width, entry.height, entry.bandwidth);
    const previous = deduped.get(id);
    // Recording pins the resolution and bandwidth, not the frame rate or codec.
    // Don't advertise a property the selected filter cannot guarantee.
    const frameRate = previous === undefined || previous.frameRate === entry.frameRate ? entry.frameRate : null;
    const codecs = previous === undefined || previous.codecs === entry.codecs ? entry.codecs : null;
    deduped.set(id, {
      id,
      resolution: entry.width !== null && entry.height !== null ? `${entry.width}x${entry.height}` : null,
      width: entry.width,
      height: entry.height,
      bandwidth: entry.bandwidth,
      frameRate,
      codecs,
      label: buildLabel({ ...entry, frameRate, codecs }),
      duplicateResolution: false,
    });
  }

  const sorted = [...deduped.values()].sort((a, b) => {
    const heightDelta = (b.height ?? 0) - (a.height ?? 0);
    if (heightDelta !== 0) return heightDelta;
    const widthDelta = (b.width ?? 0) - (a.width ?? 0);
    if (widthDelta !== 0) return widthDelta;
    const bandwidthDelta = (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
    if (bandwidthDelta !== 0) return bandwidthDelta;
    return (b.frameRate ?? 0) - (a.frameRate ?? 0);
  });

  // Flag resolutions that appear more than once, so the picker knows the
  // bitrate has to be pinned as well (`CCTV-4 Europe`).
  const resolutionCounts = new Map<string, number>();
  for (const variant of sorted) {
    if (variant.resolution === null) continue;
    resolutionCounts.set(variant.resolution, (resolutionCounts.get(variant.resolution) ?? 0) + 1);
  }

  return {
    isMaster: true,
    hasSeparateAudio,
    variants: sorted.map((variant) => ({
      ...variant,
      duplicateResolution:
        variant.resolution !== null && (resolutionCounts.get(variant.resolution) ?? 0) > 1,
    })),
  };
}

/** Height cap implied by a resolution policy. */
const POLICY_HEIGHT_CAP: Partial<Record<QualityPolicy, number>> = {
  max_1080p: 1080,
  max_720p: 720,
  max_480p: 480,
};

/**
 * Turn a declarative policy into the variant it should record.
 *
 * Returns `null` when no filter is needed — that is the common case and it must
 * stay the *silent* case: `best`/`worst` are expressible directly on the CLI,
 * a single-variant playlist has nothing to choose, and a cap that does not
 * exclude anything is better served by the engine's own `--auto-select`
 * (which also handles audio/subtitle renditions optimally).
 */
export function selectVariantForPolicy(
  variants: readonly StreamVariant[],
  policy: QualityPolicy,
): SelectedStreamVariant | null {
  if (policy === 'best' || policy === 'worst') return null;
  const cap = POLICY_HEIGHT_CAP[policy];
  if (cap === undefined) return null;
  if (variants.length < 2) return null;

  const highest = variants[0];
  if (highest === undefined) return null;

  const withResolution = variants.filter((variant) => variant.height !== null);
  const candidates = withResolution.length > 0 ? withResolution : variants;
  const withinCap = candidates.filter((variant) => (variant.height ?? 0) <= cap);

  // Nothing fits the cap (e.g. `max_480p` against a 720p-only playlist): take the
  // smallest available variant, which is the closest achievable match.
  const chosen = withinCap.length > 0 ? withinCap[0] : candidates[candidates.length - 1];
  if (chosen === undefined) return null;

  // Already the best available stream: let the engine's default win.
  if (chosen === highest) return null;

  return {
    ...(chosen.resolution === null ? {} : { resolution: chosen.resolution }),
    ...(chosen.bandwidth === null ? {} : { bandwidth: chosen.bandwidth }),
    ...(chosen.duplicateResolution ? { matchBandwidth: true } : {}),
    label: chosen.label,
  };
}

export interface ProbeHlsVariantsInput {
  readonly url: string;
  /** Mirrors the recording SSRF switch (`iptvAllowPrivateProxy`). */
  readonly allowPrivate: boolean;
  readonly proxyUrl?: string | null;
  readonly headers?: Record<string, string> | undefined;
  readonly timeoutMs?: number;
}

type ProbeFetch = typeof safeFetch;

function looksLikeHlsPlaylist(body: Buffer, contentType: string, finalUrl: URL): boolean {
  const type = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (type.includes('mpegurl')) return true;
  if (type === 'audio/x-m3u' || type === 'application/x-mpegurl') return true;
  if (/\.m3u8?$/i.test(finalUrl.pathname)) return true;
  return body.subarray(0, 32).toString('utf8').replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U');
}

/**
 * Fetch a URL and report its selectable qualities.
 *
 * SSRF rejections are **rethrown** (the caller maps them to `SSRF_BLOCKED`):
 * swallowing them would report a blocked target as merely "unreachable" and
 * hide an active policy decision from the operator. Every other failure is a
 * normal probe miss and resolves to `kind: 'unreachable'`, because probing is
 * only an optimisation for the prompt — the recorder stays authoritative.
 */
export async function probeHlsVariants(
  input: ProbeHlsVariantsInput,
  fetchFn: ProbeFetch = safeFetch,
): Promise<ProbeStreamResponse> {
  const headers = input.headers === undefined ? undefined : Object.fromEntries(
    Object.entries(input.headers).filter(([key]) => !TRANSPORT_HEADERS.has(key.toLowerCase())),
  );
  let response: Awaited<ReturnType<ProbeFetch>>;
  try {
    response = await fetchFn(input.url, {
      allowPrivate: input.allowPrivate,
      ...(input.proxyUrl === undefined || input.proxyUrl === null || input.proxyUrl === ''
        ? {}
        : { proxyUrl: input.proxyUrl }),
      ...(headers === undefined ? {} : { headers, originBoundHeaders: true }),
      maxBytes: PROBE_MAX_BYTES,
      timeoutMs: input.timeoutMs ?? PROBE_TIMEOUT_MS,
      maxRedirects: 4,
    });
  } catch (error) {
    if (error instanceof SsrfError && error.category !== 'dns') throw error;
    const reason =
      error instanceof Error && error.name === 'TimeoutError'
        ? '探测超时，将按默认清晰度录制'
        : '源站不可达，将按默认清晰度录制';
    return { kind: 'unreachable', hasSeparateAudio: false, variants: [], reason };
  }

  if (response.status < 200 || response.status >= 300) {
    return {
      kind: 'unreachable',
      hasSeparateAudio: false,
      variants: [],
      reason: `源站返回 HTTP ${response.status}，将按默认清晰度录制`,
    };
  }

  let finalUrl: URL;
  try {
    finalUrl = new URL(response.finalUrl);
  } catch {
    finalUrl = new URL(input.url);
  }

  const contentType = response.headers['content-type'];
  const typeHeader = typeof contentType === 'string' ? contentType : '';

  if (!looksLikeHlsPlaylist(response.body, typeHeader, finalUrl)) {
    return { kind: 'non_hls', hasSeparateAudio: false, variants: [] };
  }

  if (response.truncated) {
    return { kind: 'unreachable', hasSeparateAudio: false, variants: [], reason: '源清单过大，将按默认清晰度录制' };
  }

  const parsed = parseHlsMasterVariants(response.body.toString('utf8'));
  if (!parsed.isMaster) {
    return { kind: 'single', hasSeparateAudio: parsed.hasSeparateAudio, variants: [] };
  }

  return {
    kind: parsed.variants.length >= 2 ? 'master' : 'single',
    hasSeparateAudio: parsed.hasSeparateAudio,
    variants: parsed.variants.slice(0, 64),
  };
}
