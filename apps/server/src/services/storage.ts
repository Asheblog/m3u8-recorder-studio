import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { assertRelativePath, isWithin, resolveWithin } from '../security/paths.js';

/**
 * Filesystem layout + storage accounting.
 *
 * ```
 * <downloadsDir>/<userId>/<taskId>/<file>.mp4     finished media (served via tickets)
 * <tempDir>/<userId>/<taskId>/...                 intermediate segments (wiped on boot)
 * ```
 *
 * Every path that reaches the filesystem is produced by {@link resolveWithin},
 * so a hostile `relativePath` in the DB (or a `..` smuggled through any future
 * code path) cannot escape the base directories.
 */

export interface StorageLayout {
  readonly downloadsDir: string;
  readonly tempDir: string;
  readonly dataDir: string;
}

export class StorageService {
  private readonly removingTemp = new Set<string>();

  constructor(readonly layout: StorageLayout) {}

  /** Create the base directories (idempotent). */
  ensureBaseDirs(): void {
    for (const dir of [this.layout.dataDir, this.layout.downloadsDir, this.layout.tempDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  /** `<downloads>/<userId>/<taskId>` */
  userTaskDownloadDir(userId: string, taskId: string): string {
    const dir = resolveWithin(this.layout.downloadsDir, sanitizeSegment(userId), sanitizeSegment(taskId));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** `<temp>/<userId>/<taskId>` */
  userTaskTempDir(userId: string, taskId: string): string {
    const dir = resolveWithin(this.layout.tempDir, sanitizeSegment(userId), sanitizeSegment(taskId));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** `<downloads>/<userId>` */
  userDownloadRoot(userId: string): string {
    return resolveWithin(this.layout.downloadsDir, sanitizeSegment(userId));
  }

  /** `<temp>/<userId>` */
  userTempRoot(userId: string): string {
    return resolveWithin(this.layout.tempDir, sanitizeSegment(userId));
  }

  /**
   * Absolute path for a stored `relativePath`.
   *
   * `relativePath` is relative to the downloads root (`<userId>/<taskId>/<file>`).
   * Anything absolute or containing `..` is rejected by `assertRelativePath`.
   */
  resolveStoredFile(relativePath: string): string {
    const normalised = assertRelativePath(relativePath);
    return resolveWithin(this.layout.downloadsDir, ...normalised.split('/'));
  }

  /**
   * Relative storage path for a freshly created file.
   *
   * The *file name* segment keeps every character the recorder actually wrote
   * (spaces, parentheses, CJK) — only characters that are genuinely invalid in a
   * path segment are replaced. Sanitising with {@link sanitizeSegment} here used
   * to rewrite `ABN China (720p).ts` into `ABN_China__720p_.ts`, so the DB row
   * pointed at a path that never existed on disk and every download of such a
   * file failed with `File is no longer on disk`.
   */
  relativePathFor(userId: string, taskId: string, fileName: string): string {
    return path.posix.join(
      sanitizeSegment(userId),
      sanitizeSegment(taskId),
      sanitizeStoredFileName(fileName),
    );
  }

  /** Recursive size in bytes. Missing paths => 0. */
  async directorySize(dir: string): Promise<number> {
    let total = 0;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += await this.directorySize(full);
      } else if (entry.isFile()) {
        try {
          const stat = await fsp.stat(full);
          total += stat.size;
        } catch {
          /* raced with cleanup */
        }
      }
    }
    return total;
  }

  /** Synchronous variant used from `close` handlers where awaiting is awkward. */
  directorySizeSync(dir: string): number {
    let total = 0;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          total += this.directorySizeSync(full);
        } else if (entry.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {
        /* raced with cleanup */
      }
    }
    return total;
  }

  /** Remove a directory tree, tolerating a missing path. Returns freed bytes. */
  async removeDirectory(dir: string): Promise<{ freedBytes: number; removed: boolean }> {
    if (!isWithin(this.layout.tempDir, dir) && !isWithin(this.layout.downloadsDir, dir)) {
      // Never delete outside our own trees, whatever the caller passes.
      return { freedBytes: 0, removed: false };
    }
    const freedBytes = await this.directorySize(dir);
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      return { freedBytes, removed: true };
    } catch {
      return { freedBytes: 0, removed: false };
    }
  }

  async fileSize(filePath: string): Promise<number | null> {
    try {
      const stat = await fsp.stat(filePath);
      return stat.isFile() ? stat.size : null;
    } catch {
      return null;
    }
  }

  /** Free/total bytes of the filesystem backing the downloads directory. */
  async diskSpace(): Promise<{ freeBytes: number | null; totalBytes: number | null }> {
    try {
      const stats = await fsp.statfs(this.layout.downloadsDir);
      return {
        freeBytes: Number(stats.bavail) * Number(stats.bsize),
        totalBytes: Number(stats.blocks) * Number(stats.bsize),
      };
    } catch {
      return { freeBytes: null, totalBytes: null };
    }
  }

  /**
   * Remove orphaned temp directories (segments left behind by a crash or a task
   * cancelled mid-download). Only directories whose owning task is not active are
   * removed — the caller supplies a live check, not a snapshot.
   */
  async cleanTemp(isActive: (taskId: string) => boolean): Promise<{ freedBytes: number; removedDirs: number }> {
    let freedBytes = 0;
    let removedDirs = 0;

    let userDirs: fs.Dirent[] = [];
    try {
      userDirs = await fsp.readdir(this.layout.tempDir, { withFileTypes: true });
    } catch {
      return { freedBytes: 0, removedDirs: 0 };
    }

    for (const userDir of userDirs) {
      if (!userDir.isDirectory()) continue;
      const userPath = path.join(this.layout.tempDir, userDir.name);
      let taskDirs: fs.Dirent[] = [];
      try {
        taskDirs = await fsp.readdir(userPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const taskDir of taskDirs) {
        const taskPath = path.join(userPath, taskDir.name);
        if (taskDir.isDirectory()) {
          const result = await this.removeTempDir(userDir.name, taskDir.name, isActive);
          if (result.removed) {
            freedBytes += result.freedBytes;
            removedDirs += 1;
          }
        } else if (taskDir.isFile()) {
          // Stray file directly under the user temp root.
          try {
            const stat = await fsp.stat(taskPath);
            await fsp.rm(taskPath, { force: true });
            freedBytes += stat.size;
          } catch {
            /* ignore */
          }
        }
      }
      // Drop the now-empty per-user directory.
      try {
        const remaining = await fsp.readdir(userPath);
        if (remaining.length === 0) await fsp.rmdir(userPath);
      } catch {
        /* ignore */
      }
    }

    return { freedBytes, removedDirs };
  }

  /**
   * Enumerate every `<temp>/<userId>/<taskId>` directory with its size and a
   * flag telling the caller whether the owning task is still active. Used by the
   * admin "临时分片目录" view.
   */
  async listTempDirs(
    activeTaskIds: ReadonlySet<string>,
  ): Promise<
    Array<{
      userId: string;
      taskId: string;
      relativePath: string;
      sizeBytes: number;
      updatedAt: string;
      active: boolean;
    }>
  > {
    const result: Array<{
      userId: string;
      taskId: string;
      relativePath: string;
      sizeBytes: number;
      updatedAt: string;
      active: boolean;
    }> = [];

    let userDirs: fs.Dirent[] = [];
    try {
      userDirs = await fsp.readdir(this.layout.tempDir, { withFileTypes: true });
    } catch {
      return result;
    }

    for (const userDir of userDirs) {
      if (!userDir.isDirectory()) continue;
      const userPath = path.join(this.layout.tempDir, userDir.name);
      let taskDirs: fs.Dirent[] = [];
      try {
        taskDirs = await fsp.readdir(userPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const taskDir of taskDirs) {
        if (!taskDir.isDirectory()) continue;
        const taskPath = path.join(userPath, taskDir.name);
        const sizeBytes = await this.directorySize(taskPath);
        let updatedAt = new Date(0).toISOString();
        try {
          const stat = await fsp.stat(taskPath);
          updatedAt = stat.mtime.toISOString();
        } catch {
          /* raced with cleanup */
        }
        result.push({
          userId: userDir.name,
          taskId: taskDir.name,
          relativePath: `${userDir.name}/${taskDir.name}`,
          sizeBytes,
          updatedAt,
          active: activeTaskIds.has(taskDir.name),
        });
      }
    }

    return result;
  }

  /** Remove one `<temp>/<userId>/<taskId>` dir unless its task is still active. */
  async removeTempDir(
    userId: string,
    taskId: string,
    isActive: (taskId: string) => boolean,
  ): Promise<{ removed: boolean; active: boolean; freedBytes: number }> {
    const missing = { removed: false, active: false, freedBytes: 0 };
    if (sanitizeSegment(userId) !== userId || sanitizeSegment(taskId) !== taskId || userId.endsWith('.') || taskId.endsWith('.')) {
      return missing;
    }
    if (isActive(process.platform === 'win32' ? taskId.toLowerCase() : taskId)) {
      return { removed: false, active: true, freedBytes: 0 };
    }
    const parent = resolveWithin(this.layout.tempDir, userId);
    const dir = resolveWithin(parent, taskId);
    const detached = resolveWithin(parent, 'cleanup-' + randomUUID());
    if (this.removingTemp.has(dir)) return missing;
    try {
      if (!fs.lstatSync(parent).isDirectory() || !fs.lstatSync(dir).isDirectory()) return missing;
      // Recorder startup cannot interleave the active check and this rename.
      // A later start can use the original path while the old tree is deleted.
      fs.renameSync(dir, detached);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing;
      throw error;
    }
    this.removingTemp.add(detached);
    try {
      const freedBytes = await this.directorySize(detached);
      await fsp.rm(detached, { recursive: true });
      return { removed: true, active: false, freedBytes };
    } finally {
      this.removingTemp.delete(detached);
    }
  }
}

/** Ids become single path segments; strip anything that is not URL-safe. */
export function sanitizeSegment(value: string): string {
  const cleaned = String(value).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  return cleaned.length === 0 ? '_' : cleaned.slice(0, 128);
}

/**
 * Make an arbitrary file name safe to use as **one** path segment while keeping
 * it recognisable.
 *
 * Unlike {@link sanitizeSegment} (which is for opaque ids), this deliberately
 * preserves Unicode, spaces, parentheses and dots: those are the names the
 * recorder produces for real channels (`CCTV-1 综合 (1080p).ts`) and rewriting
 * them would break the download path. Only characters that can change the
 * meaning of a path are replaced.
 */
export function sanitizeStoredFileName(value: string): string {
  const base = String(value).split(/[\\/]/).pop() ?? '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex -- NUL and other control chars are invalid in paths
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^[.\s]+/, '')
    .trim();
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') return 'recording';
  // Windows refuses trailing dots/spaces; trim them so the same path works there.
  const trimmed = cleaned.replace(/[.\s]+$/, '');
  const result = trimmed.length === 0 ? 'recording' : trimmed;
  return result.length > 240 ? result.slice(0, 240) : result;
}

/** Best-effort MIME type from an extension. */
export function mimeTypeFor(extension: string): string {
  switch (extension.toLowerCase()) {
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'mkv':
      return 'video/x-matroska';
    case 'ts':
      return 'video/mp2t';
    case 'webm':
      return 'video/webm';
    case 'mov':
      return 'video/quicktime';
    case 'avi':
      return 'video/x-msvideo';
    case 'flv':
      return 'video/x-flv';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    default:
      return 'application/octet-stream';
  }
}
