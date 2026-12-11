import path from 'node:path';

/**
 * Path sandboxing.
 *
 * `path.join(base, '../etc/passwd')` happily escapes the base directory, and a
 * naive `startsWith(base)` check is broken in two ways:
 *
 * - `/srv/media` vs `/srv/media-evil` share a prefix but are siblings;
 * - Windows comparisons are case-insensitive and accept `/` as a separator.
 *
 * {@link resolveWithin} therefore resolves both sides to absolute paths and then
 * compares against `base + path.sep` (with a special case for the base itself),
 * which is the only comparison that survives sibling directories and mixed
 * separators.
 */

export class PathEscapeError extends Error {
  readonly attempted: string;
  readonly baseDir: string;

  constructor(baseDir: string, attempted: string, reason = 'path escapes the sandbox directory') {
    super(`${reason}: "${attempted}" is not inside "${baseDir}"`);
    this.name = 'PathEscapeError';
    this.baseDir = baseDir;
    this.attempted = attempted;
  }
}

/** Normalise a base directory to an absolute, trailing-separator-free path. */
export function normaliseBase(baseDir: string): string {
  const resolved = path.resolve(baseDir);
  // `path.parse('/').root === '/'`; keep the filesystem root as-is.
  return resolved.length > 1 && resolved.endsWith(path.sep)
    ? resolved.slice(0, -1)
    : resolved;
}

/** True when `candidate` is `baseDir` itself or contained by it. */
export function isWithin(baseDir: string, candidate: string): boolean {
  const base = normaliseBase(baseDir);
  const target = path.resolve(candidate);

  if (target === base) return true;

  // Windows and macOS compare case-insensitively; Linux does not. Using
  // lowercase for the comparison on those platforms avoids false negatives on
  // paths that only differ in case (e.g. `C:\Data` vs `c:\data`).
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  const normalise = (value: string): string => (caseInsensitive ? value.toLowerCase() : value);

  const baseWithSep = normalise(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
  return normalise(target).startsWith(baseWithSep);
}

/**
 * Resolve `segments` under `baseDir`, refusing anything that escapes it.
 *
 * Reject NUL bytes and treat both slashes as path separators. On POSIX, reject
 * Windows drive prefixes and UNC roots rather than interpreting them as local
 * paths. Windows uses its native drive and UNC rules for the containment check.
 *
 * @throws {PathEscapeError} when a segment is invalid or the path leaves the sandbox.
 */
export function resolveWithin(baseDir: string, ...segments: readonly (string | number)[]): string {
  const base = normaliseBase(baseDir);
  const normalised = segments.map((segment) => {
    const raw = String(segment);
    if (raw.includes('\0')) {
      throw new PathEscapeError(base, raw, 'path segment contains NUL');
    }
    const portable = raw.replace(/\\/g, '/');
    if (process.platform !== 'win32') {
      if (/^[A-Za-z]:/.test(portable)) {
        throw new PathEscapeError(base, raw, 'path segment contains Windows drive letter');
      }
      if (portable.startsWith('//')) {
        throw new PathEscapeError(base, raw, 'path segment contains a Windows UNC root');
      }
    }
    return portable;
  });
  const joined = path.resolve(base, ...normalised);

  if (!isWithin(base, joined)) {
    throw new PathEscapeError(base, joined);
  }
  return joined;
}

/**
 * Non-throwing variant: returns `null` instead of raising {@link PathEscapeError}.
 * Convenient in request handlers that want to answer 404 for hostile paths.
 */
export function tryResolveWithin(
  baseDir: string,
  ...segments: readonly (string | number)[]
): string | null {
  try {
    return resolveWithin(baseDir, ...segments);
  } catch (error) {
    if (error instanceof PathEscapeError) return null;
    throw error;
  }
}

/**
 * Validate a *relative* storage path from the database (`downloads/<user>/<file>`).
 * Absolute input, `..` segments, NUL bytes and Windows drive letters are rejected.
 */
export function assertRelativePath(relativePath: string): string {
  if (typeof relativePath !== 'string' || relativePath.trim().length === 0) {
    throw new PathEscapeError('<storage>', String(relativePath), 'empty storage path');
  }
  if (relativePath.includes('\0')) {
    throw new PathEscapeError('<storage>', relativePath, 'storage path contains NUL');
  }
  if (path.isAbsolute(relativePath) || /^[A-Za-z]:[\\/]/.test(relativePath)) {
    throw new PathEscapeError('<storage>', relativePath, 'storage path must be relative');
  }
  const segments = relativePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw new PathEscapeError('<storage>', relativePath, 'storage path is empty');
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new PathEscapeError('<storage>', relativePath, 'storage path contains traversal');
    }
  }
  return segments.join('/');
}
