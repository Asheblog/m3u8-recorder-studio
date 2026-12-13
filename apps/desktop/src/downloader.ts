/**
 * Signed-download → local archive.
 *
 * The server never exposes a static `/downloads` route: a file can only be
 * fetched through a short-lived, single-use ticket
 * (`GET /api/files/:id/ticket` → `{ ticket, url, expiresAt, expiresIn }`).
 * That ticket URL is absolute and self-authorising, so the desktop client can
 * stream it straight to disk without putting a JWT in a URL.
 *
 * Security notes
 * - Only `http:`/`https:` URLs are accepted.
 * - The suggested file name is sanitized and the resolved path is re-validated
 *   against the archive directory (`paths.ts`): no traversal, no absolute
 *   paths, no writes outside the user-chosen folder.
 * - Partial downloads use a unique sibling `.part` file and are only renamed on success,
 *   so a cancelled transfer can never masquerade as a finished recording.
 */

import {
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { resolveDownloadDir, type DesktopSettings } from './serverConfig.js';
import { uniqueTargetPath } from './paths.js';

export interface DownloadRequest {
  /** Absolute, ticket-bearing URL (see `DownloadTicketResponse.url`). */
  url: string;
  /** Suggested file name; sanitized by the main process. */
  fileName: string;
  /** Optional ticket appended as `?ticket=…` when `url` has no query string. */
  ticket?: string | null;
  /** Override the archive directory for this download only. */
  saveDir?: string | null;
  /** Open the file with the configured player when it finishes. */
  openWhenDone?: boolean;
}

export interface DownloadResult {
  id: string;
  savedPath: string;
  sizeBytes: number;
  fileName: string;
}

export interface DownloadProgressEvent {
  id: string;
  fileName: string;
  receivedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  done: boolean;
  savedPath: string | null;
  error: string | null;
}

export interface DownloadManagerOptions {
  /** Current desktop settings (archive dir, player preference). */
  getSettings: () => DesktopSettings;
  /** Push a progress frame to every renderer window. */
  emitProgress: (event: DownloadProgressEvent) => void;
  /** Called after a completed download when `openWhenDone` is set. */
  onCompleted?: (result: DownloadResult) => void | Promise<void>;
  /** Progress throttle in ms (default 200). */
  progressIntervalMs?: number;
  /**
   * Whether a given absolute URL belongs to a server the user opted out of TLS
   * verification for. Default: never.
   *
   * The main process resolves this against the stored profiles by **exact
   * origin** (scheme + host + port, 443 normalised), so a renderer cannot widen
   * it by editing the request, and opting out for `https://nas.local:8443`
   * never relaxes `https://nas.local:443` or `https://nas.local:9000`.
   */
  resolveAllowInsecureTls?: (url: string) => boolean;
}

interface ActiveDownload {
  id: string;
  fileName: string;
  request: http.ClientRequest | null;
  abortController: AbortController;
  receivedBytes: number;
  totalBytes: number | null;
  partPath: string;
  finalPath: string;
  cancelled: boolean;
}

const MAX_REDIRECTS = 5;
const MAX_FILE_NAME_LENGTH_FOR_HEADER = 512;

/**
 * Stream downloads from a remote StreamForge server into the local archive.
 *
 * One instance lives in the main process; it is shared across windows so a
 * download keeps running when the UI is hidden to the tray.
 */
export class DownloadManager {
  private readonly active = new Map<string, ActiveDownload>();
  /** Final paths picked but not yet on disk, so parallel downloads never collide. */
  private readonly reservedPaths = new Set<string>();

  public constructor(private readonly options: DownloadManagerOptions) {}

  /** Currently running downloads (used to rehydrate the renderer after reload). */
  public listActive(): DownloadProgressEvent[] {
    return [...this.active.values()].map((download) => this.toProgressEvent(download, null));
  }

  /**
   * Download to the archive, or to an exact path approved by the native save dialog.
   *
   * @throws {Error} for an invalid URL, an unwritable directory, an HTTP error
   *   status, or an interrupted transfer (partial `.part` file is removed).
   */
  public async download(request: DownloadRequest, approvedSavePath?: string): Promise<DownloadResult> {
    const url = buildTicketUrl(request);
    const parsedUrl = new URL(url);

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`Unsupported download protocol "${parsedUrl.protocol}//".`);
    }
    if (request.fileName.length > MAX_FILE_NAME_LENGTH_FOR_HEADER) {
      throw new Error('File name is too long.');
    }

    const settings = this.options.getSettings();
    const targetDir = approvedSavePath
      ? path.dirname(approvedSavePath)
      : request.saveDir ?? resolveDownloadDir(settings, true);
    mkdirSync(targetDir, { recursive: true });

    const finalPath = approvedSavePath ?? uniqueTargetPath(
      targetDir,
      suggestFileName(request.fileName, parsedUrl),
      (candidate) => existsSync(candidate) || this.reservedPaths.has(pathKey(candidate)),
    );
    if (this.reservedPaths.has(pathKey(finalPath))) {
      throw new Error('A download to this file is already in progress.');
    }
    this.reservedPaths.add(pathKey(finalPath));
    const id = randomUUID();
    const partPath = path.join(targetDir, `.${id}.part`);

    const download: ActiveDownload = {
      id,
      fileName: path.basename(finalPath),
      request: null,
      abortController: new AbortController(),
      receivedBytes: 0,
      totalBytes: null,
      partPath,
      finalPath,
      cancelled: false,
    };

    this.active.set(download.id, download);
    this.emit(download, false, null);

    try {
      const response = await this.openStream(url, download, 0);

      if (download.totalBytes === null) {
        const contentLength = response.headers['content-length'];
        const parsedLength = contentLength ? Number.parseInt(contentLength, 10) : Number.NaN;
        download.totalBytes = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : null;
      }

      if (download.totalBytes !== null && download.totalBytes > 0) {
        const freeBytes = freeDiskBytesOrNull(targetDir);
        if (freeBytes !== null && freeBytes < download.totalBytes) {
          throw new Error(
            `Not enough free disk space in ${targetDir} (need ${formatBytes(download.totalBytes)}, ` +
              `have ${formatBytes(freeBytes)}).`,
          );
        }
      }

      let lastEmit = 0;
      const throttleMs = this.options.progressIntervalMs ?? 200;

      const counter = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          download.receivedBytes += chunk.length;
          const now = Date.now();
          if (now - lastEmit >= throttleMs) {
            lastEmit = now;
            this.emit(download, false, null);
          }
          callback(null, chunk);
        },
      });

      try {
        await pipeline(
          response,
          counter,
          createWriteStream(partPath, { mode: 0o600, flags: 'w' }),
          { signal: download.abortController.signal },
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ECONNRESET' && !response.complete) {
          throw new Error('Download incomplete: the server closed the connection.', { cause: error });
        }
        throw error;
      }

      if (download.cancelled) {
        throw new Error('Download cancelled.');
      }

      renameSyncPortable(partPath, finalPath);

      const sizeBytes = safeFileSize(finalPath) ?? download.receivedBytes;
      download.receivedBytes = sizeBytes;

      const result: DownloadResult = {
        id: download.id,
        savedPath: finalPath,
        sizeBytes,
        fileName: download.fileName,
      };

      this.emit(download, true, null);
      if (request.openWhenDone && this.options.onCompleted) {
        void this.options.onCompleted(result);
      }

      return result;
    } catch (error) {
      // Never leave a half-written file behind.
      try {
        if (existsSync(partPath)) rmSync(partPath, { force: true });
      } catch {
        /* ignore */
      }
      const message = download.cancelled
        ? 'Download cancelled.'
        : error instanceof Error
          ? error.message
          : String(error);
      this.emit(download, true, message);
      throw new Error(message, { cause: error });
    } finally {
      this.active.delete(download.id);
      this.reservedPaths.delete(pathKey(finalPath));
    }
  }

  /** Abort a running download. Returns `false` when the id is unknown. */
  public cancel(id: string): boolean {
    const download = this.active.get(id);
    if (!download || download.cancelled) return false;

    download.cancelled = true;
    download.request?.destroy(new Error('Download cancelled.'));
    download.abortController.abort();

    return true;
  }

  /** Abort everything (app quit / renderer teardown). */
  public cancelAll(): void {
    for (const id of [...this.active.keys()]) this.cancel(id);
  }

  /* -- internals --------------------------------------------------------- */

  private openStream(
    url: string,
    download: ActiveDownload,
    redirectsFollowed: number,
  ): Promise<http.IncomingMessage> {
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const transport = isHttps ? https : http;
      // Strict by default; only an exact origin the user marked as self-signed
      // skips verification. Redirects re-enter `openStream`, so the decision is
      // made per hop against *that* hop's origin — a redirect to a different
      // port or host is re-vetted instead of inheriting the opt-out.
      const rejectUnauthorized =
        isHttps && this.options.resolveAllowInsecureTls?.(url) === true ? false : true;

      const request = transport.request(
        parsedUrl,
        {
          method: 'GET',
          headers: {
            accept: 'application/octet-stream,*/*;q=0.8',
            'user-agent': 'StreamForge-Desktop/downloader',
          },
          ...(isHttps ? { rejectUnauthorized } : {}),
          timeout: 30_000,
        },
        (response) => {
          const status = response.statusCode ?? 0;

          // Follow redirects (storage nodes / reverse proxies) but never downgrade
          // an https URL to plain http.
          if (status >= 300 && status < 400 && response.headers.location) {
            response.resume();
            if (redirectsFollowed >= MAX_REDIRECTS) {
              reject(new Error('Too many redirects while downloading.'));
              return;
            }
            const nextUrl = new URL(response.headers.location, parsedUrl).toString();
            if (parsedUrl.protocol === 'https:' && nextUrl.startsWith('http:')) {
              reject(new Error('Refusing to follow a redirect from https:// to http://.'));
              return;
            }
            this.openStream(nextUrl, download, redirectsFollowed + 1).then(resolve, reject);
            return;
          }

          if (status !== 200) {
            response.resume();
            const hint =
              status === 401 || status === 403
                ? 'The download ticket is invalid or has expired — request a new one.'
                : status === 404
                  ? 'The file no longer exists on the server.'
                  : `Unexpected HTTP ${status}.`;
            reject(new Error(hint));
            return;
          }

          resolve(response);
        },
      );

      download.request = request;

      request.on('timeout', () => {
        request.destroy(new Error('The download connection stalled (30 s without progress).'));
      });

      request.on('error', (error: Error) => {
        reject(download.cancelled ? new Error('Download cancelled.') : error);
      });

      request.end();
    });
  }

  private emit(download: ActiveDownload, done: boolean, error: string | null): void {
    this.options.emitProgress(this.toProgressEvent(download, error, done));
  }

  private toProgressEvent(
    download: ActiveDownload,
    error: string | null,
    done = false,
  ): DownloadProgressEvent {
    const totalBytes = download.totalBytes;
    const percent =
      totalBytes !== null && totalBytes > 0
        ? Math.min(100, Math.round((download.receivedBytes / totalBytes) * 1000) / 10)
        : null;

    return {
      id: download.id,
      fileName: download.fileName,
      receivedBytes: download.receivedBytes,
      totalBytes,
      percent,
      done,
      savedPath: done && error === null ? download.finalPath : null,
      error,
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Attach `?ticket=` when the server handed us the pieces separately. */
export function buildTicketUrl(request: Pick<DownloadRequest, 'url' | 'ticket'>): string {
  const raw = (request.url ?? '').trim();
  if (raw.length === 0) throw new Error('A download URL is required.');

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('The download URL is not a valid absolute URL.');
  }

  if (request.ticket && !parsed.searchParams.has('ticket')) {
    parsed.searchParams.set('ticket', request.ticket);
  }

  return parsed.toString();
}

/**
 * Prefer the name the UI knows, fall back to the URL's last segment.
 *
 * The final sanitization/sandboxing happens in `uniqueTargetPath`.
 */
export function suggestFileName(fileName: string, url?: URL): string {
  const fromRequest = (fileName ?? '').trim();
  if (fromRequest.length > 0) return fromRequest;

  if (url) {
    const lastSegment = url.pathname.split('/').filter(Boolean).pop();
    if (lastSegment) {
      try {
        return decodeURIComponent(lastSegment);
      } catch {
        return lastSegment;
      }
    }
  }

  return 'recording';
}

function renameSyncPortable(from: string, to: string): void {
  // `renameSync` is atomic on the same volume on both NTFS and ext4.
  renameSync(from, to);
}

function pathKey(candidate: string): string {
  return process.platform === 'win32' ? candidate.toLowerCase() : candidate;
}

function safeFileSize(filePath: string): number | null {
  try {
    return statSync(filePath).size;
  } catch {
    return null;
  }
}

/**
 * Free bytes on the volume that holds `dir`, or `null` when the platform or the
 * file system cannot report it (the check is best effort, never fatal).
 */
export function freeDiskBytesOrNull(dir: string): number | null {
  try {
    if (typeof statfsSync !== 'function') return null;
    const stats = statfsSync(dir);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = unitIndex === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}
