import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  assertRelativePath,
  isWithin,
  PathEscapeError,
  resolveWithin,
  tryResolveWithin,
} from '../src/security/paths.js';
import { sanitizeSegment } from '../src/services/storage.js';

/**
 * The classic `startsWith(base)` sandbox check is broken by sibling directories
 * (`/srv/media-evil` vs `/srv/media`). These tests cover the traversal payloads a
 * hostile filename / stored path could carry.
 */

const base = path.resolve('/srv/downloads');

describe('resolveWithin', () => {
  it('resolves a simple relative name inside the base', () => {
    expect(resolveWithin(base, 'user-1', 'task-1', 'a.mp4')).toBe(path.join(base, 'user-1', 'task-1', 'a.mp4'));
  });

  it('returns the base itself for an empty segment list', () => {
    expect(resolveWithin(base)).toBe(base);
  });

  it.each([
    ['..', 'etc', 'passwd'],
    ['../etc/passwd'],
    ['user-1', '../../etc/passwd'],
    ['..\\..\\windows\\system32'],
    ['a/../../../../etc/shadow'],
  ])('rejects traversal %s', (...segments) => {
    expect(() => resolveWithin(base, ...segments)).toThrow(PathEscapeError);
  });

  it('rejects an absolute segment that escapes the base', () => {
    expect(() => resolveWithin(base, '/etc/passwd')).toThrow(PathEscapeError);
  });

  /**
   * On POSIX, `\` is a legal filename character, so a Windows-style payload used
   * to resolve to a harmless-looking file *inside* the sandbox. `resolveWithin`
   * rewrites backslashes to `/` before `path.resolve`, so these must be caught
   * on every platform (Windows and Linux/macOS alike).
   */
  it.each([
    ['user-1', '..\\..\\etc\\passwd'],
    ['a\\..\\..\\..\\windows\\system32'],
    ['\\\\evil-host\\share\\file'],
  ])('rejects mixed backslash traversal %#', (...segments) => {
    expect(() => resolveWithin(base, ...segments)).toThrow(PathEscapeError);
  });

  it('rejects a NUL byte in a segment outright', () => {
    expect(() => resolveWithin(base, 'a\u0000b.mp4')).toThrow(PathEscapeError);
    expect(() => resolveWithin(base, 'a\u0000b.mp4')).toThrow(/NUL/);
  });

  it('rejects a Windows drive-letter segment outside the base', () => {
    // On POSIX a drive letter would otherwise become a harmless filename
    // *inside* the sandbox, so it is refused up front with a dedicated reason;
    // on Windows `path.resolve` already makes it an absolute path outside the
    // base and the `isWithin` check rejects it.
    expect(() => resolveWithin(base, 'Z:\\Windows\\System32')).toThrow(PathEscapeError);
    if (process.platform !== 'win32') {
      expect(() => resolveWithin(base, 'Z:\\Windows\\System32')).toThrow(/drive letter/);
    }
  });

  it('still accepts Windows-style relative names that stay inside the base', () => {
    expect(resolveWithin(base, 'user-1\\task-1\\a.mp4')).toBe(
      path.join(base, 'user-1', 'task-1', 'a.mp4'),
    );
  });

  it.skipIf(process.platform === 'win32').each([
    'C:movie.mp4',
    '//workspace/media/movie.mp4',
    '\\\\workspace\\media\\movie.mp4',
  ])('rejects Windows drive-relative and UNC paths on POSIX: %s', (segment) => {
    expect(() => resolveWithin('/workspace/media', segment)).toThrow(PathEscapeError);
  });

  it.runIf(process.platform === 'win32')('accepts a path within a Windows UNC base', () => {
    const share = '//workspace/media';
    expect(resolveWithin(share, '//workspace/media/movie.mp4')).toBe(path.join(share, 'movie.mp4'));
  });

  it('does not confuse a sibling directory with the base', () => {
    const sibling = `${base}-evil`;
    // `/srv/downloads-evil` starts with `/srv/downloads` as a *string*, so a naive
    // prefix check would allow it.
    expect(sibling.startsWith(base)).toBe(true);
    expect(() => resolveWithin(base, '../downloads-evil/x')).toThrow(PathEscapeError);
    expect(isWithin(base, sibling)).toBe(false);
  });

  it('accepts a name that merely looks dangerous', () => {
    expect(resolveWithin(base, 'user-1', 'file..backup.mp4')).toBe(
      path.join(base, 'user-1', 'file..backup.mp4'),
    );
  });

  it('accepts non-ASCII names', () => {
    expect(resolveWithin(base, 'user-1', '中文录制.mp4')).toBe(path.join(base, 'user-1', '中文录制.mp4'));
  });
});

describe('isWithin', () => {
  it('accepts the base itself and its children', () => {
    expect(isWithin(base, base)).toBe(true);
    expect(isWithin(base, path.join(base, 'a', 'b'))).toBe(true);
  });

  it('rejects parents and siblings', () => {
    expect(isWithin(base, path.dirname(base))).toBe(false);
    expect(isWithin(base, `${base}-evil`)).toBe(false);
  });
});

describe('tryResolveWithin', () => {
  it('returns null instead of throwing', () => {
    expect(tryResolveWithin(base, '../../etc/passwd')).toBeNull();
    expect(tryResolveWithin(base, 'a\u0000b.mp4')).toBeNull();
    expect(tryResolveWithin(base, 'ok.mp4')).toBe(path.join(base, 'ok.mp4'));
  });
});

describe('assertRelativePath', () => {
  it('accepts a normalised relative path', () => {
    expect(assertRelativePath('user-1/task-1/movie.mp4')).toBe('user-1/task-1/movie.mp4');
  });

  it('normalises Windows separators', () => {
    expect(assertRelativePath('user-1\\task-1\\movie.mp4')).toBe('user-1/task-1/movie.mp4');
  });

  it.each([['/etc/passwd'], ['C:\\Windows\\System32'], ['../outside.mp4'], ['a/../../b.mp4'], ['']])(
    'rejects %s',
    (value) => {
      expect(() => assertRelativePath(value)).toThrow(PathEscapeError);
    },
  );

  it('rejects NUL bytes', () => {
    expect(() => assertRelativePath('a\0b.mp4')).toThrow(PathEscapeError);
  });
});

describe('sanitizeSegment', () => {
  it('strips separators and dangerous characters', () => {
    // `..` survives the character filter but the leading dot run is replaced, so the
    // result can never be read as a parent reference inside the sandbox.
    expect(sanitizeSegment('../../etc/passwd')).toBe('__.._etc_passwd');
    expect(sanitizeSegment('../../etc/passwd')).not.toContain('/');
    expect(sanitizeSegment('a/b\\c')).toBe('a_b_c');
  });

  it('keeps normal ids untouched', () => {
    expect(sanitizeSegment('550e8400-e29b-41d4-a716-446655440000')).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    );
  });

  it('never returns an empty segment', () => {
    expect(sanitizeSegment('')).toBe('_');
    expect(sanitizeSegment('...')).not.toBe('');
  });
});
