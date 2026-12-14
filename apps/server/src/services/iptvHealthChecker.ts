import type { IptvHealthCheckJob } from '@m3u8-studio/shared';

import type { DbHandle } from '../db/client.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { safeFetch, SsrfError } from '../security/ssrf.js';
import { looksLikeHlsPlaylist } from './iptvStream.js';
import { parseAttributeList } from './hlsProbe.js';
import type { SettingsService } from './settings.js';

/**
 * Fast IPTV availability verification.
 *
 * Why this exists: a real playlist (e.g. `live.zbds.top`) ships hundreds of
 * channels of which a large fraction are dead. Recording a dead channel fails
 * after a slow ffmpeg timeout, so the operator needs to know — quickly — which
 * channels actually answer, and wants the dead ones excluded automatically.
 *
 * Design constraints that shaped this module:
 *
 * 1. **Every fetch is SSRF-checked.** Probes go through the same `safeFetch`
 *    used by playlist import, so a hostile playlist cannot turn a health check
 *    into a port scanner of the Docker network.
 * 2. **A probe must be fast and must not download a stream.** Live MPEG-TS has
 *    no end, so we cap the body at 16 KiB and rely on `safeFetch` resolving
 *    immediately on truncation. A 200-OK HTML error page is *not* "online".
 * 3. **Dead hosts fail as a group.** Once a host refuses DNS or is blocked by
 *    policy, every remaining channel on it is failed without a network call;
 *    three consecutive connection failures short-circuit it too. This is what
 *    turns "verify 800 channels" into a few seconds instead of minutes.
 * 4. **Persistence is batched.** Results land in SQLite every 25 channels (and
 *    on completion), inside one transaction, so a 1000-channel sweep does not
 *    hold the writer for hundreds of tiny commits.
 */

/* -------------------------------------------------------------------------- */
/* Probing                                                                    */
/* -------------------------------------------------------------------------- */

/** Enough to read an HLS manifest or sniff the first TS/FLV/MP4 packet. */
const PROBE_MAX_BYTES = 16 * 1024;
/** A segment/variant follow-up only needs to prove the child is reachable. */
const FOLLOW_UP_MAX_BYTES = 2 * 1024;
/** Below this remaining budget a follow-up is pointless; trust the parent. */
const MIN_FOLLOW_UP_BUDGET_MS = 400;

export type StreamProbeHardFailure = 'dns' | 'ssrf' | 'connect';

export interface StreamProbeResult {
  readonly online: boolean;
  readonly latencyMs: number | null;
  /**
   * Average bitrate in kbps, when it could be derived **without downloading
   * media**: a master playlist's `AVERAGE-BANDWIDTH`, or a media
   * playlist's `#EXTINF` paired with the first segment's declared length.
   *
   * `null` is the honest answer for a raw MPEG-TS/FLV stream (no manifest, no
   * `Content-Length`) and must never trigger an extra request: the whole point
   * of this probe is that checking 2000 channels stays cheap.
   */
  readonly bitrateKbps: number | null;
  /** Short, non-sensitive reason (`HTTP 404`, `DNS lookup failed`, …). */
  readonly error: string | null;
  /**
   * Set when the failure is a property of the *host* rather than the channel,
   * so the runner can fail its siblings without probing them.
   */
  readonly hardFailure: StreamProbeHardFailure | null;
}

export interface StreamProbeOptions {
  readonly allowPrivate: boolean;
  readonly proxyUrl?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Injection point for tests; defaults to the hardened `safeFetch`. */
  readonly fetchFn?: typeof safeFetch;
}

const HTML_PREFIXES = ['<!doctype', '<html', '<head', '<body', '<script', '<!--'];
const XML_PREFIXES = ['<?xml', '<error', '<rss'];

function headerString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function baseContentType(raw: string): string {
  return raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function trimmedPrefix(body: Buffer): string {
  return body.subarray(0, 256).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
}

/** `true` for a 200 OK that is really a captive portal / error page. */
function looksLikeErrorDocument(body: Buffer, contentType: string): boolean {
  const type = baseContentType(contentType);
  if (type === 'text/html' || type === 'application/xhtml+xml' || type === 'application/json') {
    return true;
  }
  const prefix = trimmedPrefix(body);
  if (prefix.startsWith('{') || prefix.startsWith('[')) return true;
  if (HTML_PREFIXES.some((needle) => prefix.startsWith(needle))) return true;
  if (XML_PREFIXES.some((needle) => prefix.startsWith(needle))) return true;
  return false;
}

/**
 * Binary media sniffing.
 *
 * A raw live stream often answers with a generic `application/octet-stream`,
 * or with no content type at all. Rather than trusting that, we accept only
 * bodies that look like a real container — this is what rejects a NAS or CDN
 * "please sign in" page served as `application/octet-stream`.
 */
function looksLikeMediaContainer(body: Buffer): boolean {
  if (body.byteLength < 4) return false;
  // MPEG-TS: the sync byte repeats at the next 188-byte packet boundary.
  if (body[0] === 0x47 && body[188] === 0x47) return true;
  // FLV
  if (body.subarray(0, 3).toString('latin1') === 'FLV') return true;
  // ISO-BMFF (MP4 / fMP4 / M4S): `ftyp` at offset 4.
  if (body.byteLength >= 8 && body.subarray(4, 8).toString('latin1') === 'ftyp') return true;
  // Matroska / WebM
  if (body[0] === 0x1a && body[1] === 0x45 && body[2] === 0xdf && body[3] === 0xa3) return true;
  // Ogg
  if (body.subarray(0, 4).toString('latin1') === 'OggS') return true;
  // MPEG program stream
  if (body[0] === 0x00 && body[1] === 0x00 && body[2] === 0x01 && body[3] === 0xba) return true;
  // MP3 / ADTS AAC frame sync
  if (body[0] === 0xff && (body[1]! & 0xf0) === 0xf0) return true;
  if (body.subarray(0, 3).toString('latin1') === 'ID3') return true;
  return false;
}

function isMediaContentType(contentType: string): boolean {
  const type = baseContentType(contentType);
  return (
    type.startsWith('video/') ||
    type.startsWith('audio/') ||
    type === 'application/mp2t'
  );
}

function parsePlaylistText(body: Buffer): string | null {
  const text = body.toString('utf8').replace(/^\uFEFF/, '');
  return text.trimStart().toLowerCase().startsWith('#extm3u') ? text : null;
}

function classifyError(error: unknown, url: string): { message: string; hardFailure: StreamProbeHardFailure | null } {
  if (error instanceof SsrfError) {
    // Host validation names the rejected host; URL-specific policy failures or
    // a failed CDN redirect must not condemn the original hostname's siblings.
    const sameHost = URL.canParse(url) && new URL(url).hostname.replace(/^\[|\]$/g, '') === error.target;
    if (error.category === 'dns') return { message: 'DNS lookup failed', hardFailure: sameHost ? 'dns' : null };
    if (error.category === 'policy') {
      return { message: `Blocked: ${error.reason}`.slice(0, 200), hardFailure: sameHost ? 'ssrf' : null };
    }
    return { message: 'Invalid stream URL', hardFailure: null };
  }

  const code = (error as NodeJS.ErrnoException | null)?.code;
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return { message: 'DNS lookup failed', hardFailure: 'dns' };
    case 'ECONNREFUSED':
      return { message: 'Connection refused', hardFailure: 'connect' };
    case 'EHOSTUNREACH':
      return { message: 'Host unreachable', hardFailure: 'connect' };
    case 'ENETUNREACH':
      return { message: 'Network unreachable', hardFailure: 'connect' };
    case 'ECONNRESET':
      return { message: 'Connection reset', hardFailure: 'connect' };
    case 'ETIMEDOUT':
      return { message: 'Timed out', hardFailure: 'connect' };
    case 'EPIPE':
      return { message: 'Connection closed', hardFailure: 'connect' };
    default:
      break;
  }

  const message = error instanceof Error ? error.message : String(error);
  if (/timed? ?out|timeout/i.test(message)) return { message: 'Timed out', hardFailure: 'connect' };
  if (/socket hang up/i.test(message)) return { message: 'Connection closed', hardFailure: 'connect' };
  return { message: 'Probe failed', hardFailure: null };
}

const offline = (
  error: string,
  hardFailure: StreamProbeHardFailure | null = null,
  latencyMs: number | null = null,
): StreamProbeResult => ({
  online: false,
  latencyMs,
  bitrateKbps: null,
  error: error.slice(0, 200),
  hardFailure,
});

/* -------------------------------------------------------------------------- */
/* Bitrate extraction (zero extra traffic)                                    */
/* -------------------------------------------------------------------------- */

/**
 * Plausibility window for a bitrate derived from untrusted upstream metadata.
 *
 * The floor rejects an audio-only stub or a bogus `#EXTINF`/`Content-Length`
 * pair; the ceiling rejects a manifest that declares a nonsense number (some
 * broken masters ship `BANDWIDTH=999999999999`). Both bounds are wide enough
 * to keep every real broadcast, including 4K at ~60 Mbps.
 */
const MIN_PLAUSIBLE_BITRATE_KBPS = 16;
const MAX_PLAUSIBLE_BITRATE_KBPS = 200_000;
/** Longer than this and the segment is not a live chunk: the estimate is noise. */
const MAX_SEGMENT_DURATION_SEC = 600;
/** A "segment" smaller than this is a stub, not media. */
const MIN_SEGMENT_BYTES = 1024;

function plausibleBitrateKbps(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const kbps = Math.round(value);
  if (kbps < MIN_PLAUSIBLE_BITRATE_KBPS || kbps > MAX_PLAUSIBLE_BITRATE_KBPS) return null;
  return kbps;
}

/** Bits per second (a manifest's `BANDWIDTH`) -> kbps, or `null` when absurd. */
export function bpsToPlausibleKbps(bps: number | null): number | null {
  if (bps === null || !Number.isFinite(bps) || bps <= 0) return null;
  return plausibleBitrateKbps(bps / 1000);
}

/**
 * Highest declared bitrate of a **master** playlist, in kbps.
 *
 * Only `AVERAGE-BANDWIDTH` qualifies. RFC 8216 §4.3.4.2 defines `BANDWIDTH` as
 * the **peak** segment rate, so presenting it as the channel's average would
 * overstate every master that omits the average; `null` is the honest answer.
 * A peak-only top variant must not hide the average of a lower variant.
 */
export function extractMasterBitrateKbps(playlist: string): number | null {
  let highest: number | null = null;
  for (const rawLine of playlist.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^#EXT-X-STREAM-INF:/i.test(line)) continue;
    const attributes = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
    const declared = Number(attributes['AVERAGE-BANDWIDTH']);
    if (attributes['AVERAGE-BANDWIDTH'] === undefined || !Number.isFinite(declared)) continue;
    const kbps = bpsToPlausibleKbps(declared);
    if (kbps !== null && (highest === null || kbps > highest)) highest = kbps;
  }
  return highest;
}

export interface MediaSegmentHint {
  readonly uri: string;
  /** `#EXTINF:<duration>` of the segment, seconds. */
  readonly durationSec: number | null;
  /** `#EXT-X-BYTERANGE:<length>` of the segment, bytes. */
  readonly byteRangeLength: number | null;
}

/**
 * First segment of a **media** playlist together with the metadata needed to
 * size it.
 *
 * Handles `#EXTINF:6.006,title` (the trailing title is optional and common in
 * Chinese playlists) and CRLF playlists, and tolerates the byterange tag
 * appearing before or after its `#EXTINF`.
 */
export function firstMediaSegment(playlist: string): MediaSegmentHint | null {
  let pendingDuration: number | null = null;
  let pendingByteRange: number | null = null;

  for (const rawLine of playlist.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (/^#EXTINF:/i.test(line)) {
      // `#EXTINF:<seconds>,<optional title>` — the comma and title are optional.
      const payload = line.slice('#EXTINF:'.length);
      const comma = payload.indexOf(',');
      const numeric = (comma === -1 ? payload : payload.slice(0, comma)).trim();
      const seconds = Number(numeric);
      pendingDuration =
        Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_SEGMENT_DURATION_SEC
          ? seconds
          : null;
      continue;
    }

    if (/^#EXT-X-BYTERANGE:/i.test(line)) {
      const payload = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      const lengthRaw = payload.split('@', 1)[0] ?? '';
      const length = Number(lengthRaw);
      pendingByteRange =
        /^\d+$/.test(lengthRaw) && Number.isFinite(length) && length > 0 ? length : null;
      continue;
    }

    if (line.startsWith('#')) continue;

    return { uri: line, durationSec: pendingDuration, byteRangeLength: pendingByteRange };
  }

  return null;
}

/** `bytes` over `durationSec` -> kbps, rejecting stub segments and bad math. */
export function estimateSegmentBitrateKbps(
  bytes: number | null,
  durationSec: number | null,
): number | null {
  if (bytes === null || durationSec === null) return null;
  if (!Number.isFinite(bytes) || bytes < MIN_SEGMENT_BYTES) return null;
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_SEGMENT_DURATION_SEC) {
    return null;
  }
  return plausibleBitrateKbps((bytes * 8) / (durationSec * 1000));
}

/**
 * Declared body length of a segment response, in bytes.
 *
 * Returns `null` when the length cannot be trusted as "bytes of media": a
 * compressed/transfer-encoded body is longer upstream than on the wire, and a
 * chunked response declares nothing at all.
 */
export function contentLengthBytes(headers: Record<string, string | string[] | undefined>): number | null {
  const encoding = headerString(headers['content-encoding']).trim().toLowerCase();
  if (encoding !== '' && encoding !== 'identity') return null;

  // RFC 7230 §3.3.3: Transfer-Encoding overrides Content-Length, which must be
  // ignored. A chunked response's length is not the media size.
  if (headerString(headers['transfer-encoding']).trim() !== '') return null;

  const raw = headerString(headers['content-length']).trim();
  if (!/^\d+$/.test(raw)) return null;
  const bytes = Number(raw);
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

/**
 * Probe one stream URL and decide whether it is playable *right now*.
 *
 * The check is deliberately shallow (one manifest fetch, plus at most one child
 * fetch) because it runs once per channel across whole playlists.
 */
export async function probeStreamUrl(
  url: string,
  options: StreamProbeOptions,
): Promise<StreamProbeResult> {
  const fetchFn = options.fetchFn ?? safeFetch;
  const deadline = Date.now() + options.timeoutMs;
  const startedAt = Date.now();

  let response: Awaited<ReturnType<typeof safeFetch>>;
  try {
    response = await fetchFn(url, {
      allowPrivate: options.allowPrivate,
      ...(options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl }),
      maxBytes: PROBE_MAX_BYTES,
      timeoutMs: options.timeoutMs,
      maxRedirects: 4,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    const classified = classifyError(error, url);
    return offline(classified.message, classified.hardFailure);
  }

  const latencyMs = Math.max(0, Date.now() - startedAt);

  if (response.status < 200 || response.status >= 300) {
    // A redirect chain that ends in 4xx/5xx is a channel-level failure: the host
    // answered, so siblings on it are worth probing.
    return offline(`HTTP ${response.status}`, null, latencyMs);
  }

  const contentType = headerString(response.headers['content-type']);
  if (response.body.byteLength === 0 && !response.truncated) {
    return offline('Empty response body', null, latencyMs);
  }
  if (looksLikeErrorDocument(response.body, contentType)) {
    return offline('Upstream returned an HTML/JSON error page', null, latencyMs);
  }

  /* -- HLS manifest ------------------------------------------------------- */

  const isPlaylist =
    parsePlaylistText(response.body) !== null ||
    looksLikeHlsPlaylist(response.body, contentType, new URL(response.finalUrl));

  if (isPlaylist) {
    const playlist = parsePlaylistText(response.body);
    if (playlist === null) {
      return offline('Upstream answered as HLS but the manifest is not #EXTM3U', null, latencyMs);
    }

    const isMaster = /#EXT-X-STREAM-INF/i.test(playlist);
    const firstSegment = firstMediaSegment(playlist);
    const childUri = firstSegment?.uri ?? null;
    if (childUri === null) {
      return offline('Empty HLS playlist', null, latencyMs);
    }

    // Plan A: derive the channel's bitrate from what we already have in hand.
    // A master declares it outright; a media playlist only needs its first
    // segment's declared length, which the follow-up request returns for free.
    const manifestBitrateKbps = isMaster
      ? extractMasterBitrateKbps(playlist)
      : estimateSegmentBitrateKbps(firstSegment?.byteRangeLength ?? null, firstSegment?.durationSec ?? null);

    let childUrl: URL;
    try {
      childUrl = new URL(childUri, response.finalUrl);
    } catch {
      return offline('HLS playlist contains an invalid child URL', null, latencyMs);
    }
    if (childUrl.protocol !== 'http:' && childUrl.protocol !== 'https:') {
      // A `data:`/`skd:` child is not something we can play from the server.
      return offline(`Unsupported child scheme "${childUrl.protocol}"`, null, latencyMs);
    }

    const remaining = deadline - Date.now();
    if (remaining < MIN_FOLLOW_UP_BUDGET_MS) {
      // The manifest itself answered; that is enough evidence of liveness.
      return { online: true, latencyMs, bitrateKbps: manifestBitrateKbps, error: null, hardFailure: null };
    }

    let child: Awaited<ReturnType<typeof safeFetch>>;
    try {
      child = await fetchFn(childUrl.href, {
        allowPrivate: options.allowPrivate,
        // The child lives behind the same egress proxy as the parent manifest.
        ...(options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl }),
        maxBytes: FOLLOW_UP_MAX_BYTES,
        timeoutMs: remaining,
        maxRedirects: 4,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch {
      // A dead variant/segment is channel-specific: keep siblings probeable.
      return offline(isMaster ? 'Variant playlist unreachable' : 'Segment unreachable', null, latencyMs);
    }

    if (child.status < 200 || child.status >= 300) {
      return offline(
        isMaster ? `Variant playlist HTTP ${child.status}` : `Segment HTTP ${child.status}`,
        null,
        latencyMs,
      );
    }
    const childType = headerString(child.headers['content-type']);
    let bitrateKbps = manifestBitrateKbps;
    if (isMaster) {
      if (parsePlaylistText(child.body) === null) {
        return offline('Variant playlist is not a valid HLS manifest', null, latencyMs);
      }
    } else if (child.body.byteLength === 0 || looksLikeErrorDocument(child.body, childType)) {
      return offline('Segment returned no media data', null, latencyMs);
    } else if (firstSegment?.byteRangeLength === null || firstSegment?.byteRangeLength === undefined) {
      // No byterange tag: the response's own declared length is the segment size.
      // When it uses one, that length describes only part of a shared file, so
      // mixing it with `Content-Length` would overstate the bitrate by far.
      bitrateKbps = estimateSegmentBitrateKbps(
        contentLengthBytes(child.headers),
        firstSegment?.durationSec ?? null,
      );
    }

    return { online: true, latencyMs, bitrateKbps, error: null, hardFailure: null };
  }

  /* -- raw / progressive stream ------------------------------------------- */

  if (!isMediaContentType(contentType) && !looksLikeMediaContainer(response.body)) {
    return offline(
      `Unexpected content type "${baseContentType(contentType) || 'none'}"`,
      null,
      latencyMs,
    );
  }

  return { online: true, latencyMs, bitrateKbps: null, error: null, hardFailure: null };
}

/* -------------------------------------------------------------------------- */
/* Runner                                                                     */
/* -------------------------------------------------------------------------- */

/** How many finished jobs are kept for the status endpoint. */
const MAX_RETAINED_JOBS = 20;
/** Flush to SQLite after this many completed channels. */
const FLUSH_EVERY = 25;
/** ...or after this long, so a slow sweep still shows progress within a second. */
const FLUSH_INTERVAL_MS = 1000;
/** Consecutive connection failures that condemn a host for the rest of the run. */
const CONNECT_FAILURE_LIMIT = 3;

export interface HealthCheckChannel {
  readonly id: string;
  readonly sourceId: string;
  readonly url: string;
  readonly name: string;
  /** Source-level egress proxy; part of the dedupe/host key. */
  readonly proxyUrl: string | null;
}

export interface StartHealthCheckParams {
  readonly userId: string;
  readonly isAdmin: boolean;
  readonly sourceId: string | null;
  readonly sourceName: string | null;
  readonly channels: readonly HealthCheckChannel[];
  readonly excludeUnavailable: boolean;
  readonly timeoutMs: number;
  readonly concurrency: number;
}

export interface HealthCheckViewer {
  readonly userId: string;
  readonly isAdmin: boolean;
}

interface PendingResult {
  readonly channelIds: readonly string[];
  readonly online: boolean;
  readonly latencyMs: number | null;
  readonly bitrateKbps: number | null;
  readonly error: string | null;
}

interface HostBreaker {
  kind: 'dns' | 'ssrf' | 'connect';
  message: string;
  successes: number;
  consecutiveConnectFailures: number;
}

interface JobState {
  readonly id: string;
  readonly userId: string;
  readonly sourceId: string | null;
  readonly sourceName: string | null;
  readonly excludeUnavailable: boolean;
  readonly sourceIds: Set<string>;
  readonly controller: AbortController;
  readonly startedAt: string;
  total: number;
  checked: number;
  online: number;
  offline: number;
  excluded: number;
  status: IptvHealthCheckJob['status'];
  finishedAt: string | null;
  error: string | null;
  pending: PendingResult[];
  lastFlushedAt: number;
}

interface WorkItem {
  readonly key: string;
  readonly url: string;
  readonly proxyUrl: string | null;
  readonly hostKey: string;
  readonly channelIds: string[];
}

function hostKeyFor(proxyUrl: string | null, url: string): string {
  let host = 'invalid';
  try {
    const parsed = new URL(url);
    host = `${parsed.hostname}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    /* a malformed URL becomes its own breaker bucket */
  }
  return `${proxyUrl ?? ''}\u0000${host}`;
}

function dedupeKeyFor(proxyUrl: string | null, url: string): string {
  return `${proxyUrl ?? ''}\u0000${url}`;
}

export interface IptvHealthCheckerOptions {
  readonly dbh: DbHandle;
  readonly settings: SettingsService;
  readonly log?: (message: string) => void;
  /** Injection point for tests. */
  readonly fetchFn?: typeof safeFetch;
}

export class IptvHealthChecker {
  private readonly jobs = new Map<string, JobState>();
  private readonly order: string[] = [];
  private readonly finishedJobs: string[] = [];
  private readonly log: (message: string) => void;
  private readonly fetchFn: typeof safeFetch | undefined;

  public constructor(private readonly options: IptvHealthCheckerOptions) {
    this.log = options.log ?? (() => {});
    this.fetchFn = options.fetchFn;
  }

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                              */
  /* ---------------------------------------------------------------------- */

  /** `true` when a running job already covers this source (refresh must wait). */
  public isSourceChecking(sourceId: string): boolean {
    for (const job of this.jobs.values()) {
      if (job.status === 'running' && job.sourceIds.has(sourceId)) return true;
    }
    return false;
  }

  public getLatest(viewer: HealthCheckViewer): IptvHealthCheckJob | null {
    for (let index = this.order.length - 1; index >= 0; index -= 1) {
      const job = this.jobs.get(this.order[index]!);
      if (!job) continue;
      if (viewer.isAdmin || job.userId === viewer.userId) return this.toSnapshot(job);
    }
    return null;
  }

  public getJob(jobId: string, viewer: HealthCheckViewer): IptvHealthCheckJob | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (!viewer.isAdmin && job.userId !== viewer.userId) return null;
    return this.toSnapshot(job);
  }

  /** Abort a running job. Returns the (now cancelled) snapshot. */
  public cancel(jobId: string, viewer: HealthCheckViewer): IptvHealthCheckJob {
    const job = this.jobs.get(jobId);
    if (!job) throw new AppError('NOT_FOUND', 'Health check job not found');
    if (!viewer.isAdmin && job.userId !== viewer.userId) {
      throw new AppError('NOT_FOUND', 'Health check job not found');
    }
    if (job.status === 'running') {
      job.controller.abort();
      this.finish(job, 'cancelled');
    }
    return this.toSnapshot(job);
  }

  /** Abort every running job (process shutdown). */
  public stopAll(): void {
    for (const job of this.jobs.values()) {
      if (job.status !== 'running') continue;
      job.controller.abort();
      this.finish(job, 'cancelled');
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Start                                                                  */
  /* ---------------------------------------------------------------------- */

  public start(params: StartHealthCheckParams): IptvHealthCheckJob {
    const sourceIds = new Set(params.channels.map((channel) => channel.sourceId));
    if (params.sourceId !== null) sourceIds.add(params.sourceId);

    for (const running of this.jobs.values()) {
      if (running.status !== 'running') continue;
      for (const id of sourceIds) {
        if (running.sourceIds.has(id)) {
          throw new AppError('CONFLICT', 'This IPTV source is already being verified');
        }
      }
    }

    const items = this.buildWorkItems(params.channels);

    const job: JobState = {
      id: newId(),
      userId: params.userId,
      sourceId: params.sourceId,
      sourceName: params.sourceName,
      excludeUnavailable: params.excludeUnavailable,
      sourceIds,
      controller: new AbortController(),
      startedAt: nowIso(),
      total: params.channels.length,
      checked: 0,
      online: 0,
      offline: 0,
      excluded: 0,
      status: 'running',
      finishedAt: null,
      error: null,
      pending: [],
      lastFlushedAt: Date.now(),
    };

    this.jobs.set(job.id, job);
    this.order.push(job.id);
    this.log(
      `[iptv-health] job ${job.id} started: ${job.total} channel(s) / ${items.length} unique stream(s)`,
    );

    if (items.length === 0) {
      this.finish(job, 'completed');
      return this.toSnapshot(job);
    }

    // Fire and forget: the HTTP handler answers 202 with the initial snapshot.
    void this.run(job, items, params).catch(() => this.fail(job, 'Could not finish the channel health check'));

    return this.toSnapshot(job);
  }

  private buildWorkItems(channels: readonly HealthCheckChannel[]): WorkItem[] {
    const byKey = new Map<string, WorkItem>();
    for (const channel of channels) {
      const key = dedupeKeyFor(channel.proxyUrl, channel.url);
      const existing = byKey.get(key);
      if (existing) {
        existing.channelIds.push(channel.id);
        continue;
      }
      byKey.set(key, {
        key,
        url: channel.url,
        proxyUrl: channel.proxyUrl,
        hostKey: hostKeyFor(channel.proxyUrl, channel.url),
        channelIds: [channel.id],
      });
    }
    return [...byKey.values()];
  }

  private async run(
    job: JobState,
    items: readonly WorkItem[],
    params: StartHealthCheckParams,
  ): Promise<void> {
    const breakers = new Map<string, HostBreaker>();
    let cursor = 0;

    const worker = async (): Promise<void> => {
      for (;;) {
        if (job.controller.signal.aborted) return;
        const index = cursor;
        cursor += 1;
        const item = items[index];
        if (!item) return;

        const breaker = breakers.get(item.hostKey);
        if (breaker !== undefined && this.breakerCondemns(breaker)) {
          this.record(job, item, offline(breaker.message, breaker.kind));
          continue;
        }

        let result: StreamProbeResult;
        try {
          result = await probeStreamUrl(item.url, {
            allowPrivate: this.options.settings.get().iptvAllowPrivateProxy === true,
            ...(item.proxyUrl === null ? {} : { proxyUrl: item.proxyUrl }),
            timeoutMs: params.timeoutMs,
            signal: job.controller.signal,
            ...(this.fetchFn === undefined ? {} : { fetchFn: this.fetchFn }),
          });
        } catch (error) {
          // `probeStreamUrl` already maps everything it throws, so this is a
          // last-resort guard (e.g. an aborted signal escaping a custom fetch).
          if (job.controller.signal.aborted) return;
          result = offline(classifyError(error, item.url).message);
        }

        this.updateBreaker(breakers, item.hostKey, result);
        this.record(job, item, result);
      }
    };

    const workerCount = Math.max(1, Math.min(params.concurrency, items.length));
    await Promise.all(Array.from({ length: workerCount }, worker));

    if (job.status === 'running') this.finish(job, 'completed');
  }

  private breakerCondemns(breaker: HostBreaker): boolean {
    if (breaker.successes > 0) return false;
    if (breaker.kind === 'dns' || breaker.kind === 'ssrf') return true;
    return breaker.consecutiveConnectFailures >= CONNECT_FAILURE_LIMIT;
  }

  private updateBreaker(
    breakers: Map<string, HostBreaker>,
    hostKey: string,
    result: StreamProbeResult,
  ): void {
    const current: HostBreaker = breakers.get(hostKey) ?? {
      kind: 'connect',
      message: 'Host unreachable',
      successes: 0,
      consecutiveConnectFailures: 0,
    };

    if (result.online) {
      current.successes += 1;
      current.consecutiveConnectFailures = 0;
      breakers.set(hostKey, current);
      return;
    }

    if (result.hardFailure !== null) {
      current.kind = result.hardFailure;
      current.message = result.error ?? current.message;
      if (result.hardFailure === 'connect') {
        current.consecutiveConnectFailures += 1;
      } else {
        // A DNS or policy failure is terminal for the host: no number of retries
        // will make `does-not-exist.example` resolve.
        current.consecutiveConnectFailures = CONNECT_FAILURE_LIMIT;
      }
    }
    breakers.set(hostKey, current);
  }

  private record(job: JobState, item: WorkItem, result: StreamProbeResult): void {
    if (job.status !== 'running') return;

    job.checked += item.channelIds.length;
    if (result.online) job.online += item.channelIds.length;
    else job.offline += item.channelIds.length;

    job.pending.push({
      channelIds: item.channelIds,
      online: result.online,
      latencyMs: result.online ? result.latencyMs : null,
      bitrateKbps: result.online ? result.bitrateKbps : null,
      error: result.online ? null : result.error,
    });

    if (job.pending.length >= FLUSH_EVERY || Date.now() - job.lastFlushedAt >= FLUSH_INTERVAL_MS) {
      this.persist(job);
    }
  }

  private finish(job: JobState, status: 'completed' | 'cancelled'): void {
    if (!this.persist(job)) return;
    job.status = status;
    job.finishedAt = nowIso();
    this.retainFinished(job);
    this.log(
      `[iptv-health] job ${job.id} ${status}: ${job.online} online / ${job.offline} offline ` +
        `(${job.excluded} excluded) of ${job.total}`,
    );
  }

  private fail(job: JobState, message: string): void {
    if (job.status !== 'running') return;
    job.controller.abort();
    job.pending = [];
    job.error = message;
    job.status = 'failed';
    job.finishedAt = nowIso();
    this.retainFinished(job);
    this.log(`[iptv-health] job ${job.id} failed: ${message}`);
  }

  /* ---------------------------------------------------------------------- */
  /* Persistence                                                            */
  /* ---------------------------------------------------------------------- */

  private persist(job: JobState): boolean {
    if (job.pending.length === 0) return true;
    try {
      job.excluded += this.flush(job);
      job.pending = [];
      job.lastFlushedAt = Date.now();
      return true;
    } catch {
      this.fail(job, 'Could not save channel health results');
      return false;
    }
  }

  private flush(job: JobState): number {
    const checkedAt = nowIso();
    const updateChannel = this.options.dbh.sqlite.prepare(
      `UPDATE iptv_channels
          SET health_status = @healthStatus,
              latency_ms = @latencyMs,
              -- A shallow probe only ever *adds* information: keep a bitrate the
              -- preview player already measured unless this probe has a better
              -- (manifest/header-derived) figure. Going offline clears it.
              bitrate_kbps = CASE
                WHEN @healthStatus = 'online' THEN COALESCE(@bitrateKbps, bitrate_kbps)
                ELSE NULL
              END,
              last_checked_at = @checkedAt,
              last_check_error = @lastCheckError,
              is_enabled = CASE
                WHEN @exclude = 1 AND @healthStatus = 'online' THEN 1
                ELSE is_enabled
              END,
              updated_at = @checkedAt
        WHERE id = @id`,
    );
    const excludeChannel = this.options.dbh.sqlite.prepare(
      'UPDATE iptv_channels SET is_enabled = 0 WHERE id = ? AND is_enabled = 1',
    );
    const recountSource = this.options.dbh.sqlite.prepare(
      `UPDATE iptv_sources
          SET channel_count = (
                SELECT COUNT(*) FROM iptv_channels
                 WHERE source_id = iptv_sources.id AND is_enabled = 1
              ),
              updated_at = @checkedAt
        WHERE id = @sourceId`,
    );

    const apply = this.options.dbh.sqlite.transaction(() => {
      let excluded = 0;
      for (const row of job.pending) {
        for (const channelId of row.channelIds) {
          updateChannel.run({
            id: channelId,
            healthStatus: row.online ? 'online' : 'offline',
            latencyMs: row.latencyMs,
            bitrateKbps: row.bitrateKbps,
            checkedAt,
            lastCheckError: row.error,
            exclude: job.excludeUnavailable ? 1 : 0,
          });
          if (job.excludeUnavailable && !row.online) {
            excluded += excludeChannel.run(channelId).changes;
          }
        }
      }
      for (const sourceId of job.sourceIds) {
        recountSource.run({ sourceId, checkedAt });
      }
      return excluded;
    });

    return apply();
  }

  /* ---------------------------------------------------------------------- */
  /* Snapshot / retention                                                   */
  /* ---------------------------------------------------------------------- */

  private retainFinished(job: JobState): void {
    this.finishedJobs.push(job.id);
    if (this.finishedJobs.length <= MAX_RETAINED_JOBS) return;
    const evicted = this.finishedJobs.shift()!;
    this.jobs.delete(evicted);
    this.order.splice(this.order.indexOf(evicted), 1);
  }

  private toSnapshot(job: JobState): IptvHealthCheckJob {
    return {
      id: job.id,
      sourceId: job.sourceId,
      sourceName: job.sourceName,
      status: job.status,
      excludeUnavailable: job.excludeUnavailable,
      total: job.total,
      checked: job.checked,
      online: job.online,
      offline: job.offline,
      excluded: job.excluded,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error,
    };
  }
}
