/**
 * Windows desktop client self-update.
 *
 * Electron-free on purpose: `main.ts` wires the OS bits (app quit, native
 * dialogs) and the unit tests drive everything else in a plain Node process.
 *
 * ## Why not `electron-updater`?
 *
 * `electron-updater` would add a dependency, a second `latest.yml` dialect and
 * its own downloader — none of which fit this repository's "no new runtime
 * dependencies, no shell" constraints. The flow below is deliberately small and
 * auditable:
 *
 *   1. `GET https://api.github.com/repos/<repo>/releases/latest`
 *   2. pick the asset that matches the install kind (NSIS vs portable)
 *   3. compare semver against `app.getVersion()`
 *   4. stream the `.exe` to disk, hashing while it streams
 *   5. verify SHA-256, then either launch the NSIS installer detached (quit on
 *      spawn) or, for a portable build, reveal the new `.exe` for the user to run
 *
 * ## Hardening
 *
 * - Every URL (initial and each redirect hop) must be `https:` on an allow-listed
 *   GitHub host, so a compromised release body cannot redirect the updater to an
 *   arbitrary origin.
 * - The download is hashed *while streaming*; a mismatch deletes the partial
 *   file instead of leaving a half-written installer next to the app.
 * - The final path is re-validated with `assertPathInsideDir`, so a hostile asset
 *   name (`..\\..\\Windows\\System32\\x.exe`) cannot escape the updates folder.
 * - The NSIS installer is spawned with `shell: false` and **without** `/S`: this
 *   repo builds a non-oneClick installer, and a silent run would finish without
 *   relaunching StreamForge. Interactive launch lets the wizard's Finish page
 *   start the new version.
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

import { assertPathInsideDir, sanitizeFileName } from './paths.js';

/* -------------------------------------------------------------------------- */
/* Contract                                                                   */
/* -------------------------------------------------------------------------- */

export const DEFAULT_UPDATE_REPO = 'Asheblog/m3u8-recorder-studio';

/** Only these hosts may serve update metadata or binaries. */
export const ALLOWED_UPDATE_HOSTS: readonly string[] = [
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'raw.githubusercontent.com',
];

export type DesktopInstallKind = 'nsis' | 'portable';

export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface DesktopUpdateState {
  status: DesktopUpdateStatus;
  currentVersion: string;
  installKind: DesktopInstallKind;
  latestVersion: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  assetName: string | null;
  /** `null` until the size is known from the release metadata. */
  totalBytes: number | null;
  downloadedBytes: number;
  /** `0..100`, or `null` when the total size is unknown. */
  percent: number | null;
  downloadedPath: string | null;
  error: string | null;
  /** Last time a check completed (successful or not). */
  lastCheckedAt: string | null;
}

export interface UpdateAsset {
  readonly name: string;
  readonly url: string;
  readonly sizeBytes: number | null;
  readonly sha256: string | null;
}

export interface UpdateRelease {
  readonly version: string;
  readonly name: string | null;
  readonly notes: string | null;
  readonly htmlUrl: string | null;
  readonly publishedAt: string | null;
  readonly assets: readonly UpdateAsset[];
}

export interface DesktopUpdaterOptions {
  /** `app.getVersion()`. */
  readonly currentVersion: string;
  readonly installKind: DesktopInstallKind;
  /** Directory the installer is downloaded into (`userData/updates`). */
  readonly updatesDir: string;
  /** Directory of the running portable `.exe`, so the new build lands next to it. */
  readonly portableDir?: string | undefined;
  readonly repo?: string;
  /** Test hook: replaces the GitHub API URL. */
  readonly releaseApiUrl?: string;
  /** Test hook: allows `127.0.0.1` so a local HTTP server can be exercised. */
  readonly allowLoopbackForTests?: boolean;
  readonly emitState?: (state: DesktopUpdateState) => void;
  /** Test hook: replaces `spawn(downloadedPath, …)`. */
  readonly launchInstaller?: (filePath: string) => Promise<void>;
  /** Select the downloaded portable executable in Explorer. */
  readonly revealInstaller: (filePath: string) => void;
  /** Quit the app so the installer can replace the executable. */
  readonly quitApp: () => void;
  /** Progress throttle for `emitState` while downloading. */
  readonly progressIntervalMs?: number;
  readonly log?: (message: string) => void;
}

/* -------------------------------------------------------------------------- */
/* Semver                                                                     */
/* -------------------------------------------------------------------------- */

interface ParsedVersion {
  readonly core: readonly number[];
  readonly prerelease: readonly string[];
}

function parseVersion(raw: string): ParsedVersion {
  const cleaned = String(raw ?? '').trim().replace(/^v/i, '');
  const [withoutBuild] = cleaned.split('+', 1);
  const [corePart = '', prereleasePart] = (withoutBuild ?? '').split('-', 2);
  const core = corePart
    .split('.')
    .map((segment) => {
      const match = /^\d+/.exec(segment);
      return match === null ? 0 : Number(match[0]);
    });
  const prerelease =
    prereleasePart === undefined || prereleasePart === ''
      ? []
      : prereleasePart.split('.').map((segment) => segment.trim());
  return { core, prerelease };
}

/**
 * Compare two version strings.
 *
 * @returns negative when `a < b`, `0` when equal, positive when `a > b`.
 *
 * Follows semver precedence closely enough for release tags: numeric segments
 * compare numerically, and a version **with** a prerelease sorts before the same
 * core without one (`2.3.0-rc.1 < 2.3.0`), which is what keeps a pre-release
 * from being offered as an upgrade to a stable build.
 */
export function compareSemver(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  const length = Math.max(left.core.length, right.core.length);

  for (let index = 0; index < length; index += 1) {
    const l = left.core[index] ?? 0;
    const r = right.core[index] ?? 0;
    if (l !== r) return l < r ? -1 : 1;
  }

  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;

  const prereleaseLength = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < prereleaseLength; index += 1) {
    const l = left.prerelease[index];
    const r = right.prerelease[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const lNumeric = /^\d+$/.test(l);
    const rNumeric = /^\d+$/.test(r);
    if (lNumeric && rNumeric) {
      const ln = Number(l);
      const rn = Number(r);
      if (ln !== rn) return ln < rn ? -1 : 1;
      continue;
    }
    // Numeric identifiers always have lower precedence than alphanumeric ones.
    if (lNumeric !== rNumeric) return lNumeric ? -1 : 1;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

/* -------------------------------------------------------------------------- */
/* Environment / URL policy                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Which artifact the running build should install.
 *
 * `electron-builder`'s portable target sets `PORTABLE_EXECUTABLE_FILE` (and
 * `PORTABLE_EXECUTABLE_DIR`) for the child process; the NSIS build does not.
 */
export function detectInstallKind(env: NodeJS.ProcessEnv = process.env): DesktopInstallKind {
  const portableFile = env.PORTABLE_EXECUTABLE_FILE;
  const portableDir = env.PORTABLE_EXECUTABLE_DIR;
  if ((portableFile ?? '').trim().length > 0) return 'portable';
  if ((portableDir ?? '').trim().length > 0) return 'portable';
  return 'nsis';
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** `true` when `rawUrl` may be fetched by the updater. */
export function isAllowedUpdateUrl(rawUrl: string, allowLoopback = false): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (allowLoopback) {
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (LOOPBACK_HOSTS.has(host) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return true;
    }
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return ALLOWED_UPDATE_HOSTS.includes(host);
}

/* -------------------------------------------------------------------------- */
/* Release parsing                                                            */
/* -------------------------------------------------------------------------- */

const NSIS_ASSET = /^StreamForge-Setup-.+-x64\.exe$/i;
const PORTABLE_ASSET = /^StreamForge-(?!Setup-).+-x64-portable\.exe$/i;

/** Pick the Windows artifact matching this install kind. */
export function selectReleaseAsset(
  assets: readonly UpdateAsset[],
  installKind: DesktopInstallKind,
): UpdateAsset | null {
  const pattern = installKind === 'portable' ? PORTABLE_ASSET : NSIS_ASSET;
  return assets.find((asset) => pattern.test(asset.name)) ?? null;
}

/** `sha256:<hex>` / bare hex -> lower-case hex, or `null`. */
export function normalizeSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  const match = /^(?:sha256:)?([0-9a-f]{64})$/.exec(trimmed);
  return match?.[1] ?? null;
}

/**
 * Parse a `sha256sum`-style manifest: `<hex>  <name>` (optionally `*<name>`).
 */
export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (match === null) continue;
    const hash = match[1]!.toLowerCase();
    const name = path.basename(match[2]!.trim());
    map.set(name, hash);
  }
  return map;
}

interface GitHubAssetJson {
  name?: unknown;
  browser_download_url?: unknown;
  size?: unknown;
  digest?: unknown;
}

interface GitHubReleaseJson {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

function toUpdateAsset(raw: GitHubAssetJson): UpdateAsset | null {
  if (typeof raw.name !== 'string' || typeof raw.browser_download_url !== 'string') return null;
  return {
    name: raw.name,
    url: raw.browser_download_url,
    sizeBytes: typeof raw.size === 'number' && raw.size > 0 ? raw.size : null,
    sha256: normalizeSha256(raw.digest),
  };
}

/** Map the GitHub `releases/latest` payload onto our own shape. */
export function parseReleasePayload(payload: unknown): UpdateRelease | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const raw = payload as GitHubReleaseJson;
  if (raw.draft === true || raw.prerelease === true) return null;
  if (typeof raw.tag_name !== 'string' || raw.tag_name.trim().length === 0) return null;
  if (!Array.isArray(raw.assets)) return null;

  const assets = raw.assets
    .map((entry) => (typeof entry === 'object' && entry !== null ? toUpdateAsset(entry as GitHubAssetJson) : null))
    .filter((asset): asset is UpdateAsset => asset !== null);

  return {
    version: raw.tag_name.trim().replace(/^v/i, ''),
    name: typeof raw.name === 'string' ? raw.name : null,
    notes: typeof raw.body === 'string' ? raw.body : null,
    htmlUrl: typeof raw.html_url === 'string' ? raw.html_url : null,
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : null,
    assets,
  };
}

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                               */
/* -------------------------------------------------------------------------- */

const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 15_000;

function openUrl(url: string, headers: Record<string, string>): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;
    const request = transport.request(
      parsed,
      {
        method: 'GET',
        headers,
        agent: false,
        timeout: REQUEST_TIMEOUT_MS,
      },
      resolve,
    );
    request.on('timeout', () => request.destroy(new Error('request timed out')));
    request.on('error', reject);
    request.end();
  });
}

/**
 * Follow redirects manually so **every hop** is re-validated against the host
 * allow-list (a `302` to `evil.example` must never be followed).
 */
async function requestWithRedirects(
  rawUrl: string,
  headers: Record<string, string>,
  allowLoopback: boolean,
): Promise<http.IncomingMessage> {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isAllowedUpdateUrl(currentUrl, allowLoopback)) {
      throw new Error(`Refusing to fetch update metadata from "${new URL(currentUrl).host}".`);
    }
    const response = await openUrl(currentUrl, headers);
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      const location = response.headers.location;
      response.resume();
      if (typeof location !== 'string' || location.length === 0) {
        throw new Error(`HTTP ${status} without a Location header`);
      }
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }
    return response;
  }
  throw new Error('Too many redirects while contacting the release server');
}

async function readJson(response: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of response) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    received += buffer.length;
    if (received > maxBytes) throw new Error('Release metadata is implausibly large');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('Release metadata is not valid JSON');
  }
}

async function readText(response: http.IncomingMessage, maxBytes = 256 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of response) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    received += buffer.length;
    if (received > maxBytes) throw new Error('Checksum manifest is implausibly large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/* -------------------------------------------------------------------------- */
/* Updater                                                                    */
/* -------------------------------------------------------------------------- */

function emptyState(
  currentVersion: string,
  installKind: DesktopInstallKind,
): DesktopUpdateState {
  return {
    status: 'idle',
    currentVersion,
    installKind,
    latestVersion: null,
    releaseName: null,
    releaseNotes: null,
    releaseUrl: null,
    publishedAt: null,
    assetName: null,
    totalBytes: null,
    downloadedBytes: 0,
    percent: null,
    downloadedPath: null,
    error: null,
    lastCheckedAt: null,
  };
}

export class DesktopUpdater {
  private state: DesktopUpdateState;
  private asset: UpdateAsset | null = null;
  private expectedSha256: string | null = null;
  private activeDownload: { abort: AbortController; partPath: string } | null = null;
  private readonly log: (message: string) => void;
  private readonly progressIntervalMs: number;

  public constructor(private readonly options: DesktopUpdaterOptions) {
    this.state = emptyState(options.currentVersion, options.installKind);
    this.log = options.log ?? (() => {});
    this.progressIntervalMs = options.progressIntervalMs ?? 150;
  }

  public getState(): DesktopUpdateState {
    return { ...this.state };
  }

  /* ---------------------------------------------------------------------- */
  /* Check                                                                  */
  /* ---------------------------------------------------------------------- */

  public async checkForUpdates(): Promise<DesktopUpdateState> {
    // Never let a poll overlap a transfer: the download owns `state` until it ends.
    if (this.state.status === 'downloading' || this.state.status === 'checking') {
      return this.getState();
    }

    this.setState({ status: 'checking', error: null });
    try {
      const repo = this.options.repo ?? DEFAULT_UPDATE_REPO;
      const apiUrl =
        this.options.releaseApiUrl ??
        `https://api.github.com/repos/${repo}/releases/latest`;
      const allowLoopback = this.options.allowLoopbackForTests === true;

      const response = await requestWithRedirects(
        apiUrl,
        {
          accept: 'application/vnd.github+json',
          'user-agent': `StreamForge/${this.options.currentVersion}`,
        },
        allowLoopback,
      );
      const status = response.statusCode ?? 0;
      if (status !== 200) {
        response.resume();
        throw new Error(
          status === 404
            ? 'No published release was found for this repository'
            : `Release server responded with HTTP ${status}`,
        );
      }

      const release = parseReleasePayload(await readJson(response));
      if (release === null) {
        throw new Error('The latest release is not a usable, published version');
      }

      const asset = selectReleaseAsset(release.assets, this.options.installKind);
      const checksums = await this.fetchChecksums(release, allowLoopback);
      this.asset = asset;
      this.expectedSha256 =
        asset === null ? null : (asset.sha256 ?? checksums.get(asset.name) ?? null);

      const lastCheckedAt = new Date().toISOString();
      const isNewer = compareSemver(release.version, this.options.currentVersion) > 0;

      if (!isNewer) {
        this.setState({
          status: 'up-to-date',
          latestVersion: release.version,
          releaseName: release.name,
          releaseNotes: release.notes,
          releaseUrl: release.htmlUrl,
          publishedAt: release.publishedAt,
          assetName: null,
          totalBytes: null,
          downloadedBytes: 0,
          percent: null,
          downloadedPath: null,
          error: null,
          lastCheckedAt,
        });
        return this.getState();
      }

      if (asset === null) {
        this.setState({
          status: 'error',
          latestVersion: release.version,
          releaseName: release.name,
          releaseNotes: release.notes,
          releaseUrl: release.htmlUrl,
          publishedAt: release.publishedAt,
          assetName: null,
          error:
            this.options.installKind === 'portable'
              ? 'This release has no portable Windows build; download the installer from the release page'
              : 'This release has no Windows installer; download it from the release page',
          lastCheckedAt,
        });
        return this.getState();
      }

      // A previous run may already have fetched this exact build; reusing it
      // makes a re-opened dialog instant instead of re-downloading ~90 MB.
      const existing = this.verifyExistingDownload(asset, this.expectedSha256);
      this.setState({
        status: existing === null ? 'available' : 'downloaded',
        latestVersion: release.version,
        releaseName: release.name,
        releaseNotes: release.notes,
        releaseUrl: release.htmlUrl,
        publishedAt: release.publishedAt,
        assetName: asset.name,
        totalBytes: asset.sizeBytes,
        downloadedBytes: existing === null ? 0 : (asset.sizeBytes ?? 0),
        percent: existing === null ? null : 100,
        downloadedPath: existing,
        error: null,
        lastCheckedAt,
      });
      this.log(
        `[updater] ${this.options.currentVersion} -> ${release.version} ` +
          `(${this.options.installKind}, ${existing === null ? 'not downloaded' : 'already downloaded'})`,
      );
      return this.getState();
    } catch (error) {
      this.setState({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        lastCheckedAt: new Date().toISOString(),
      });
      return this.getState();
    }
  }

  /** Optional `SHA256SUMS.txt` / `latest.json` companion asset. */
  private async fetchChecksums(
    release: UpdateRelease,
    allowLoopback: boolean,
  ): Promise<Map<string, string>> {
    const sums = release.assets.find((asset) => /^SHA256SUMS\.txt$/i.test(asset.name));
    const manifest = release.assets.find((asset) => /^latest\.json$/i.test(asset.name));
    const collected = new Map<string, string>();

    if (sums !== undefined) {
      try {
        const response = await requestWithRedirects(
          sums.url,
          { 'user-agent': `StreamForge/${this.options.currentVersion}` },
          allowLoopback,
        );
        if ((response.statusCode ?? 0) === 200) {
          for (const [name, hash] of parseSha256Sums(await readText(response))) {
            collected.set(name, hash);
          }
        } else {
          response.resume();
        }
      } catch (error) {
        this.log(
          `[updater] SHA256SUMS.txt unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (manifest !== undefined) {
      try {
        const response = await requestWithRedirects(
          manifest.url,
          { 'user-agent': `StreamForge/${this.options.currentVersion}` },
          allowLoopback,
        );
        if ((response.statusCode ?? 0) === 200) {
          const parsed = (await readJson(response)) as {
            assets?: Record<string, { name?: unknown; sha256?: unknown }>;
          };
          for (const entry of Object.values(parsed.assets ?? {})) {
            const name = typeof entry?.name === 'string' ? entry.name : null;
            const hash = normalizeSha256(entry?.sha256);
            if (name !== null && hash !== null && !collected.has(name)) collected.set(name, hash);
          }
        } else {
          response.resume();
        }
      } catch (error) {
        this.log(
          `[updater] latest.json unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return collected;
  }

  /** Directory the new build is written to. */
  private destinationDir(): string {
    if (this.options.installKind === 'portable' && this.options.portableDir) {
      return this.options.portableDir;
    }
    return this.options.updatesDir;
  }

  private destinationPath(asset: UpdateAsset): string {
    const dir = this.destinationDir();
    mkdirSync(dir, { recursive: true });
    return assertPathInsideDir(dir, sanitizeFileName(asset.name, 'StreamForge-update.exe'));
  }

  /**
   * Reuse a previously downloaded installer when it still matches the release.
   *
   * Size is checked first (cheap); the hash is only recomputed when a digest is
   * actually known, because hashing a 90 MB file on every check would be silly.
   */
  private verifyExistingDownload(asset: UpdateAsset, expectedSha256: string | null): string | null {
    let target: string;
    try {
      target = this.destinationPath(asset);
    } catch {
      return null;
    }
    if (!existsSync(target)) return null;
    try {
      const size = statSync(target).size;
      if (asset.sizeBytes !== null && size !== asset.sizeBytes) return null;
    } catch {
      return null;
    }
    if (expectedSha256 === null) {
      // No published digest: a same-size file from a previous run is accepted,
      // otherwise every check would re-download the whole installer.
      return target;
    }
    return this.hashFileMatches(target, expectedSha256) ? target : null;
  }

  private hashFileMatches(filePath: string, expectedSha256: string): boolean {
    try {
      // Synchronous on purpose: this runs once per check on an already-present
      // file, and an async race here would let a download start twice.
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      const fd = openSync(filePath, 'r');
      try {
        for (;;) {
          const read = readSync(fd, buffer, 0, buffer.length, null);
          if (read <= 0) break;
          hash.update(buffer.subarray(0, read));
        }
      } finally {
        closeSync(fd);
      }
      return hash.digest('hex') === expectedSha256;
    } catch {
      return false;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Download                                                               */
  /* ---------------------------------------------------------------------- */

  public async downloadUpdate(): Promise<DesktopUpdateState> {
    const asset = this.asset;
    if (asset === null || this.state.status === 'downloading') return this.getState();
    if (this.state.status !== 'available' && this.state.status !== 'error') {
      return this.getState();
    }

    const allowLoopback = this.options.allowLoopbackForTests === true;
    let target: string;
    try {
      target = this.destinationPath(asset);
    } catch (error) {
      this.setState({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
      return this.getState();
    }

    const partPath = `${target}.part`;
    const controller = new AbortController();
    this.activeDownload = { abort: controller, partPath };

    this.setState({
      status: 'downloading',
      assetName: asset.name,
      totalBytes: asset.sizeBytes,
      downloadedBytes: 0,
      percent: asset.sizeBytes === null ? null : 0,
      downloadedPath: null,
      error: null,
    });

    try {
      const actualSha256 = await this.streamToFile(
        asset.url,
        partPath,
        controller.signal,
        allowLoopback,
      );
      if (this.expectedSha256 !== null && actualSha256 !== this.expectedSha256) {
        rmSync(partPath, { force: true });
        throw new Error(
          'Downloaded installer failed its SHA-256 check; it was discarded. Please retry.',
        );
      }
      renameSync(partPath, target);
      this.activeDownload = null;
      this.setState({
        status: 'downloaded',
        downloadedBytes: this.state.totalBytes ?? this.state.downloadedBytes,
        percent: 100,
        downloadedPath: target,
        error: null,
      });
      this.log(`[updater] downloaded ${asset.name} -> ${target}`);
      return this.getState();
    } catch (error) {
      rmSync(partPath, { force: true });
      const cancelled = controller.signal.aborted;
      this.activeDownload = null;
      if (cancelled) {
        this.setState({
          status: 'available',
          downloadedBytes: 0,
          percent: null,
          downloadedPath: null,
          error: null,
        });
        return this.getState();
      }
      this.setState({
        status: 'error',
        downloadedBytes: 0,
        percent: null,
        downloadedPath: null,
        error: error instanceof Error ? error.message : String(error),
      });
      return this.getState();
    }
  }

  private async streamToFile(
    url: string,
    partPath: string,
    signal: AbortSignal,
    allowLoopback: boolean,
  ): Promise<string> {
    const response = await requestWithRedirects(
      url,
      { 'user-agent': `StreamForge/${this.options.currentVersion}`, accept: '*/*' },
      allowLoopback,
    );
    const status = response.statusCode ?? 0;
    if (status !== 200) {
      response.resume();
      throw new Error(`Download server responded with HTTP ${status}`);
    }

    const contentLength = Number(response.headers['content-length'] ?? 0);
    const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : this.state.totalBytes;

    mkdirSync(path.dirname(partPath), { recursive: true });
    const hash = createHash('sha256');
    let received = 0;

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        received += chunk.length;
        callback(null, chunk);
      },
    });

    const write = createWriteStream(partPath, { flags: 'w' });
    const onAbort = (): void => {
      response.destroy(new Error('cancelled'));
      write.destroy(new Error('cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    // Progress frames are emitted on a timer rather than per chunk: a 90 MB file
    // arrives in ~1400 chunks, and one IPC message each would flood the renderer.
    const ticker = setInterval(() => {
      this.setState({
        downloadedBytes: received,
        totalBytes: total ?? null,
        percent: total === null || total === 0 ? null : Math.min(100, Math.round((received / total) * 100)),
      });
    }, this.progressIntervalMs);
    ticker.unref?.();

    try {
      await pipeline(response, meter, write);
    } finally {
      clearInterval(ticker);
      signal.removeEventListener('abort', onAbort);
    }

    if (signal.aborted) throw new Error('cancelled');
    this.setState({
      downloadedBytes: received,
      totalBytes: total ?? received,
      percent: 100,
    });
    return hash.digest('hex');
  }

  public cancelDownload(): boolean {
    const active = this.activeDownload;
    if (active === null) return false;
    active.abort.abort();
    rmSync(active.partPath, { force: true });
    this.activeDownload = null;
    this.setState({
      status: 'available',
      downloadedBytes: 0,
      percent: null,
      downloadedPath: null,
      error: null,
    });
    return true;
  }

  /* ---------------------------------------------------------------------- */
  /* Install                                                                */
  /* ---------------------------------------------------------------------- */

  public async installUpdate(): Promise<void> {
    if (this.state.status !== 'downloaded' || this.state.downloadedPath === null) {
      throw new Error('No downloaded update is ready to install.');
    }

    // Re-validate: the path came from a remote asset name, so it must still sit
    // inside the folder this updater owns and still be a `.exe`.
    const dir = this.destinationDir();
    const installerPath = assertPathInsideDir(dir, path.resolve(this.state.downloadedPath));
    if (!installerPath.toLowerCase().endsWith('.exe')) {
      throw new Error('The downloaded update is not a Windows executable.');
    }
    if (!existsSync(installerPath)) {
      this.setState({ status: 'available', downloadedPath: null, downloadedBytes: 0, percent: null });
      throw new Error('The downloaded installer disappeared from disk. Please download it again.');
    }

    // The portable app would race the old instance for the single-instance lock.
    // Reveal the verified file so the user can start it after quitting this app.
    if (this.options.installKind === 'portable') {
      this.options.revealInstaller(installerPath);
      return;
    }

    const launch = this.options.launchInstaller ?? ((filePath: string) => spawnDetached(filePath));
    await launch(installerPath);
    this.options.quitApp();
  }

  /* ---------------------------------------------------------------------- */
  /* State                                                                  */
  /* ---------------------------------------------------------------------- */

  private setState(patch: Partial<DesktopUpdateState>): void {
    this.state = { ...this.state, ...patch };
    try {
      this.options.emitState?.(this.getState());
    } catch {
      /* a broken listener must never break the updater */
    }
  }
}

/**
 * Start the installer as an independent process.
 *
 * `detached` + `unref` keeps it alive after StreamForge quits, and `shell: false`
 * guarantees the path is passed as a single argv entry (never interpolated into a
 * command line). Resolves on the `spawn` event so a missing/blocked executable
 * surfaces as a rejection instead of a silent no-op.
 */
export function spawnDetached(executablePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, [], {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
    });
    child.once('error', (error) => reject(error));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
