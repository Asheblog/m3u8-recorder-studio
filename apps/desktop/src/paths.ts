/**
 * Path hardening helpers shared by the desktop downloader and the config store.
 *
 * Deliberately free of any `electron` import so it can be unit-tested in a plain
 * Node environment. The rules mirror `@m3u8-studio/shared`'s `sanitizeFileName`
 * (the desktop app cannot import that ESM package from its CommonJS main
 * bundle, so the behaviour is duplicated here and pinned by tests).
 */

import path from 'node:path';

/** Windows device names that can never be used as a file stem. */
const WINDOWS_RESERVED_STEMS = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

/** Control characters (`\u0000`-`\u001f`) plus DEL — intentionally matched to strip them. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** Characters Windows refuses in a path segment, plus both path separators. */
const FORBIDDEN_CHARS = /[<>:"|?*/\\]/g;

export const MAX_FILE_NAME_LENGTH = 180;
export const FALLBACK_FILE_NAME = 'recording';

export class UnsafePathError extends Error {
  public override readonly name = 'UnsafePathError';
}

/**
 * Reduce arbitrary input to a single, filesystem-safe path segment.
 *
 * Defeats: `../` traversal, absolute paths (`C:\Windows\System32`), NUL bytes,
 * Windows-reserved characters and device names (`CON`, `NUL`, `COM1`, …),
 * trailing dots/spaces, and pathological lengths.
 */
export function sanitizeFileName(raw: string, fallback: string = FALLBACK_FILE_NAME): string {
  let name = String(raw ?? '');

  // Keep only the last segment of any path-ish input (POSIX and Windows).
  name = name.split(/[\\/]/).pop() ?? '';

  name = name.replace(CONTROL_CHARS, '').replace(FORBIDDEN_CHARS, '_');

  // Collapse leading dots so `.` / `..` cannot survive; block traversal runs.
  name = name.replace(/\.{2,}/g, '.');
  name = name.replace(/^[.\s]+/, '');

  // Trim trailing dots and spaces (Windows silently strips them -> collisions).
  name = name.replace(/[.\s]+$/, '');

  if (name.length === 0) return fallback;

  const parsed = path.parse(name);
  const ext = parsed.ext.slice(0, 16);
  let stem = parsed.ext ? name.slice(0, name.length - parsed.ext.length) : name;

  if (stem.length === 0) return fallback;

  if (WINDOWS_RESERVED_STEMS.has(stem.toLowerCase())) {
    stem = `${stem}_file`;
  }

  const maxStemLength = Math.max(1, MAX_FILE_NAME_LENGTH - ext.length);
  if (stem.length > maxStemLength) {
    stem = stem.slice(0, maxStemLength);
  }

  const result = `${stem}${ext}`.replace(/[.\s]+$/, '');
  return result.length === 0 ? fallback : result;
}

/**
 * Resolve `candidate` and prove it is strictly inside `baseDir`.
 *
 * Uses the OS-native `path` implementation, compares case-insensitively on
 * Windows, and rejects the base directory itself unless `allowEqual` is set.
 *
 * @throws {UnsafePathError} when the candidate escapes the sandbox.
 */
export function assertPathInsideDir(
  baseDir: string,
  candidate: string,
  options: InsideDirOptions = {},
): string {
  if (!baseDir || !candidate) {
    throw new UnsafePathError('Both a base directory and a target path are required.');
  }

  const caseInsensitive = process.platform === 'win32';
  const base = path.resolve(baseDir);
  const target = path.resolve(base, candidate);

  const normalize = (value: string): string => (caseInsensitive ? value.toLowerCase() : value);

  const baseNorm = normalize(base).replace(/[\\/]+$/, '');
  const targetNorm = normalize(target);

  if (targetNorm === baseNorm) {
    if (options.allowEqual) return target;
    throw new UnsafePathError(`Refusing to write to the archive directory itself: ${candidate}`);
  }

  const withSeparator = `${baseNorm}${path.sep}`;
  const inside = targetNorm.startsWith(withSeparator) || targetNorm.startsWith(`${baseNorm}/`);

  if (!inside) {
    throw new UnsafePathError(`Refusing to write outside the archive directory: ${candidate}`);
  }

  return target;
}

export interface InsideDirOptions {
  /** Allow the target to be the base directory itself. Default `false`. */
  allowEqual?: boolean;
}

/**
 * Assert that `candidate` lives inside **one** of the allowed base directories.
 *
 * Used by the IPC layer for user-facing paths (archive folder, downloaded file
 * to reveal in Explorer) so a compromised renderer cannot ask the main process
 * to touch `C:\Windows\System32` or the user's SSH keys.
 *
 * @throws {UnsafePathError} when the path escapes every allowed root.
 */
export function assertPathInsideAnyDir(
  baseDirs: readonly string[],
  candidate: string,
  options: InsideDirOptions = {},
): string {
  if (!candidate || candidate.trim().length === 0) {
    throw new UnsafePathError('A target path is required.');
  }
  if (!path.isAbsolute(candidate)) {
    throw new UnsafePathError(`Expected an absolute path, received "${candidate}".`);
  }

  const roots = baseDirs.filter((dir) => typeof dir === 'string' && dir.length > 0);
  if (roots.length === 0) {
    throw new UnsafePathError('No allowed root directory is configured.');
  }

  const caseInsensitive = process.platform === 'win32';
  const normalize = (value: string): string => {
    const resolved = path.resolve(value).replace(/[\\/]+$/, '');
    return caseInsensitive ? resolved.toLowerCase() : resolved;
  };

  const targetNorm = normalize(candidate);
  const allowEqual = options.allowEqual ?? false;

  for (const root of roots) {
    const rootNorm = normalize(root);
    if (targetNorm === rootNorm) {
      if (allowEqual) return path.resolve(candidate);
      continue;
    }
    if (
      targetNorm.startsWith(`${rootNorm}${path.sep}`) ||
      targetNorm.startsWith(`${rootNorm}/`) ||
      targetNorm.startsWith(`${rootNorm}\\`)
    ) {
      return path.resolve(candidate);
    }
  }

  throw new UnsafePathError(
    `Refusing to touch "${candidate}" — it is outside the folders StreamForge manages.`,
  );
}

/**
 * Turn an untrusted file name into an absolute path inside `baseDir`.
 *
 * @throws {UnsafePathError} on traversal attempts (defence in depth: the name is
 *   sanitized first, then the resolved path is re-validated).
 */
export function resolveTargetPath(baseDir: string, rawFileName: string): string {
  const safeName = sanitizeFileName(rawFileName);
  return assertPathInsideDir(baseDir, safeName);
}

/**
 * Make `fileName` unique inside `dir` without ever leaving it: `clip.mp4`,
 * `clip (1).mp4`, `clip (2).mp4`, …
 */
export function uniqueTargetPath(
  dir: string,
  fileName: string,
  exists: (candidate: string) => boolean,
): string {
  const first = resolveTargetPath(dir, fileName);
  if (!exists(first)) return first;

  const parsed = path.parse(first);
  const extension = parsed.ext;
  const stem = parsed.base.slice(0, parsed.base.length - extension.length);

  for (let index = 1; index < 1000; index += 1) {
    const candidate = assertPathInsideDir(dir, `${stem} (${index})${extension}`);
    if (!exists(candidate)) return candidate;
  }

  throw new UnsafePathError(`Cannot find a free file name for "${fileName}".`);
}
