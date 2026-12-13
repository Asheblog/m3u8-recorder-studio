import fs from 'node:fs';
import path from 'node:path';

/**
 * Resolve a configured binary name to an **absolute path**.
 *
 * `N_m3u8DL-RE` validates `--ffmpeg-binary-path` with `File.Exists` and never
 * searches `PATH`, so handing it a bare `ffmpeg` aborts the whole recording with
 * `FileNotFoundException`. Resolving the executable once at startup keeps both
 * the recorder argv and the recorded logs unambiguous, and makes a missing tool a
 * single, obvious startup-time fact instead of a per-task failure.
 *
 * A name that already carries a path separator is returned untouched: the caller
 * chose an explicit path (container image, Windows install dir, a wrapper
 * script), and rewriting it would break that choice.
 *
 * When nothing matches, the original value is returned unchanged. That keeps
 * `loadEnv`'s documented defaults (`FFMPEG_BIN=ffmpeg`) and every test that
 * asserts on them intact, and leaves the engine's own `PATH` lookup in charge.
 */
export function resolveExecutableOnPath(
  bin: string,
  searchPath: string = process.env.PATH ?? '',
  platform: NodeJS.Platform = process.platform,
): string {
  const candidate = bin.trim();
  if (candidate.length === 0) return bin;
  if (candidate.includes('/') || candidate.includes('\\')) return candidate;
  if (path.isAbsolute(candidate)) return candidate;

  // Windows runs `ffmpeg` through `ffmpeg.exe`; POSIX uses the bare name.
  const suffixes =
    platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];

  for (const dir of searchPath.split(path.delimiter)) {
    if (dir.trim().length === 0) continue;
    for (const suffix of ['', ...suffixes]) {
      const full = path.join(dir, `${candidate}${suffix}`);
      try {
        if (fs.statSync(full).isFile()) return path.resolve(full);
      } catch {
        /* keep looking */
      }
    }
  }

  return bin;
}
