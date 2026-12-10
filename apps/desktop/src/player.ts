/**
 * Local player integration — PotPlayer / MPV / VLC / custom executable.
 *
 * Threat model: the renderer is the only untrusted-ish caller (it renders
 * remote server data such as file names). If a renderer could inject a shell
 * string, a malicious file name or a compromised web bundle could execute
 * arbitrary commands. Therefore:
 *
 * 1. **No shell, ever.** `spawn`/`execFile` are always called with an argv array
 *    and `{ shell: false, windowsHide: false }`. Arguments are passed verbatim
 *    to the OS; nothing is re-parsed by `cmd.exe`.
 * 2. **Executable allow-list.** Only paths whose basename is one of the known
 *    player executables are spawned. Anything else must be registered as a
 *    `custom` player by the user through the native file dialog, and even then
 *    script interpreters / LOLBins are rejected.
 * 3. **Media path validation.** The media argument must be an existing local
 *    file, or an `http(s)` / `rtsp` / `rtmp` URL. There is no `--input-…` style
 *    pass-through: the URL is always a single, separate argv element.
 * 4. **Remote streams**: the ticketed URL is handed to the player as one argv
 *    element, with the `Authorization` header passed via the player's own
 *    header syntax (`--http-header-fields` for mpv, `:http-referrer`-free plain
 *    URL for VLC/PotPlayer). Header values are CRLF-checked first.
 * 5. **No stale custom path.** A `playerPath` is only used when the caller
 *    asked for the `custom` kind (or named no kind at all). A user who once
 *    selected a custom executable and later switched to PotPlayer/mpv/VLC must
 *    get that player — see `planPlayerResolution`.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import type { PlayerKind } from './serverConfig.js';

export type { PlayerKind };

export interface LocalPlayerAvailability {
  potplayer: string | null;
  mpv: string | null;
  vlc: string | null;
}

export interface OpenMediaInput {
  /** Absolute path to a local file, or an http(s)/rtsp/rtmp URL. */
  path: string;
  /** `null`/omitted = PotPlayer, unless `playerPath` names an executable. */
  playerKind?: PlayerKind | null;
  /**
   * Absolute executable path. Only honoured for `playerKind === 'custom'` (or
   * when no `playerKind` is given at all) — it is ignored for
   * `potplayer`/`mpv`/`vlc` so a residual "custom" selection cannot hijack a
   * named player launch.
   */
  playerPath?: string | null;
  /** Optional extra HTTP headers for remote streams (e.g. `Referer`). */
  headers?: Record<string, string> | null;
}

/** Executables we are willing to spawn when the user has NOT picked a custom one. */
const KNOWN_PLAYERS: Record<Exclude<PlayerKind, 'custom'>, string[]> = {
  potplayer: ['PotPlayerMini64.exe', 'PotPlayerMini.exe', 'PotPlayer64.exe', 'PotPlayer.exe'],
  mpv: ['mpv.exe', 'mpv'],
  vlc: ['vlc.exe', 'vlc'],
};

/** Common install locations, checked in order. */
const INSTALL_CANDIDATES: Record<Exclude<PlayerKind, 'custom'>, string[]> = {
  potplayer: [
    'C:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe',
    'C:\\Program Files (x86)\\DAUM\\PotPlayer\\PotPlayerMini.exe',
    'C:\\Program Files\\PotPlayer\\PotPlayerMini64.exe',
  ],
  mpv: [
    'C:\\Program Files\\mpv\\mpv.exe',
    'C:\\Program Files (x86)\\mpv\\mpv.exe',
    'C:\\mpv\\mpv.exe',
  ],
  vlc: [
    'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
    'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe',
  ],
};

/**
 * Interpreters and "living off the land" binaries that must never be spawned
 * even if the user points a custom player at them.
 */
const BLOCKED_EXECUTABLE_BASENAMES = new Set([
  'cmd.exe',
  'cmd',
  'powershell.exe',
  'powershell',
  'pwsh.exe',
  'pwsh',
  'wscript.exe',
  'wscript',
  'cscript.exe',
  'cscript',
  'mshta.exe',
  'mshta',
  'rundll32.exe',
  'rundll32',
  'regsvr32.exe',
  'regsvr32',
  'reg.exe',
  'reg',
  'bitsadmin.exe',
  'bitsadmin',
  'certutil.exe',
  'certutil',
  'bash',
  'sh',
  'zsh',
  'dash',
  'python',
  'python.exe',
  'python3',
  'node.exe',
  'node',
  'java.exe',
  'java',
  'explorer.exe',
  'conhost.exe',
  'mstsc.exe',
  'control.exe',
  'schtasks.exe',
  'sc.exe',
  'netsh.exe',
  'curl.exe',
  'wget.exe',
]);

const ALLOWED_REMOTE_PROTOCOLS = new Set(['http:', 'https:', 'rtsp:', 'rtmp:']);

export class PlayerLaunchError extends Error {
  public override readonly name = 'PlayerLaunchError';
}

/* -------------------------------------------------------------------------- */
/* Detection                                                                  */
/* -------------------------------------------------------------------------- */

function isExecutableFile(candidate: string): boolean {
  try {
    if (!existsSync(candidate)) return false;
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Look for each supported player in the usual Windows install locations (and
 * on `PATH` for mpv/VLC on Linux/macOS).
 *
 * Returns the absolute executable path per player, or `null` when absent.
 */
export async function detectLocalPlayers(): Promise<LocalPlayerAvailability> {
  const result: LocalPlayerAvailability = { potplayer: null, mpv: null, vlc: null };

  for (const kind of ['potplayer', 'mpv', 'vlc'] as const) {
    for (const candidate of INSTALL_CANDIDATES[kind]) {
      if (isExecutableFile(candidate)) {
        result[kind] = candidate;
        break;
      }
    }

    if (result[kind] === null) {
      const onPath = await whichAny(KNOWN_PLAYERS[kind]);
      if (onPath) result[kind] = onPath;
    }
  }

  return result;
}

/** `where.exe <name>` / `which <name>` without a shell. */
async function whichAny(names: readonly string[]): Promise<string | null> {
  const isWindows = process.platform === 'win32';
  const probe = isWindows ? 'where.exe' : 'which';

  // `where.exe` accepts several names at once; POSIX `which` takes one, so loop.
  const argumentLists: string[][] = isWindows ? [[...names]] : names.map((name) => [name]);

  for (const argumentList of argumentLists) {
    const found = await new Promise<string | null>((resolve) => {
      execFile(
        probe,
        argumentList,
        { shell: false, windowsHide: true, timeout: 3_000 },
        (error, stdout) => {
          if (error) {
            resolve(null);
            return;
          }
          const firstLine = stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find(Boolean);
          resolve(firstLine && isExecutableFile(firstLine) ? firstLine : null);
        },
      );
    });
    if (found) return found;
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

/** Reject anything that is not a plausible, allowed media argument. */
export function validateMediaArgument(media: string): void {
  const value = media.trim();
  if (value.length === 0) {
    throw new PlayerLaunchError('No media path or URL was provided.');
  }
  if (value.length > 4096) {
    throw new PlayerLaunchError('The media path is too long.');
  }
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f]/.test(value)) {
    throw new PlayerLaunchError('The media path contains control characters.');
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new PlayerLaunchError('The media URL is malformed.');
    }
    if (!ALLOWED_REMOTE_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      throw new PlayerLaunchError(
        `Refusing to open "${parsed.protocol}//" — only http, https, rtsp and rtmp are supported.`,
      );
    }
    return;
  }

  // A bare path (or a Windows drive-letter path). Must exist and be a file.
  if (!isExecutableFile(value)) {
    throw new PlayerLaunchError(`Local file not found: ${value}`);
  }
}

/** Reject interpreter/LOLBin targets and non-existent executables. */
export function validatePlayerExecutable(executablePath: string): string {
  const value = executablePath.trim();
  if (value.length === 0) {
    throw new PlayerLaunchError('No player executable was provided.');
  }

  const baseName = path.basename(value).toLowerCase();
  if (BLOCKED_EXECUTABLE_BASENAMES.has(baseName)) {
    throw new PlayerLaunchError(
      `"${baseName}" is a shell/interpreter and cannot be used as a media player.`,
    );
  }

  if (!isExecutableFile(value)) {
    throw new PlayerLaunchError(`Player executable not found: ${value}`);
  }

  return value;
}

/**
 * Turn extra headers into a validated `Name: value` list.
 *
 * CR/LF/NUL are rejected so a header value can never smuggle a second header
 * into the player's command line.
 */
function buildHeaderArguments(headers: Record<string, string> | null | undefined): string[] {
  if (!headers) return [];

  const pairs: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const cleanName = name.trim();
    const cleanValue = value.trim();
    if (!cleanName || !cleanValue) continue;
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(cleanName)) {
      throw new PlayerLaunchError(`Invalid HTTP header name "${cleanName}".`);
    }
    // eslint-disable-next-line no-control-regex -- rejecting CR/LF/NUL is the point
    if (/[\r\n\u0000]/.test(cleanValue)) {
      throw new PlayerLaunchError(`Invalid HTTP header value for "${cleanName}".`);
    }
    if (cleanName.toLowerCase() === 'authorization' || cleanName.toLowerCase() === 'cookie') {
      throw new PlayerLaunchError(
        'Do not pass tokens to an external player — use the ticketed download URL instead.',
      );
    }
    pairs.push(`${cleanName}: ${cleanValue}`);
  }
  return pairs;
}

/**
 * Build the argv for a player. Purely functional and exported so the argument
 * construction is unit-testable without launching anything.
 */
export function buildPlayerArguments(
  kind: Exclude<PlayerKind, 'custom'>,
  media: string,
  headers?: Record<string, string> | null,
): string[] {
  const headerPairs = buildHeaderArguments(headers);

  switch (kind) {
    case 'mpv': {
      const args = ['--force-window=yes', '--idle=no'];
      if (headerPairs.length > 0) {
        args.push(`--http-header-fields=${headerPairs.join(',')}`);
      }
      // `--` terminates option parsing so a path can never look like an option.
      args.push('--', media);
      return args;
    }
    case 'vlc': {
      const args: string[] = [];
      if (headerPairs.length > 0) {
        // VLC has no generic header switch; http-referrer is the safe subset.
        const referer = headerPairs.find((pair) => pair.toLowerCase().startsWith('referer:'));
        if (referer) args.push(`--http-referrer=${referer.slice(referer.indexOf(':') + 1).trim()}`);
        const userAgent = headerPairs.find((pair) => pair.toLowerCase().startsWith('user-agent:'));
        if (userAgent) {
          args.push(`--http-user-agent=${userAgent.slice(userAgent.indexOf(':') + 1).trim()}`);
        }
      }
      args.push('--started-from-file', media);
      return args;
    }
    case 'potplayer':
    default: {
      // PotPlayer opens positional arguments; options are not forwarded so a
      // crafted path cannot enable a script or an http header override.
      return [media];
    }
  }
}

/** The strategy a launch will actually follow, before touching the filesystem. */
export type PlayerResolution =
  /** A named player: look up its well-known install locations / `PATH`. */
  | { kind: Exclude<PlayerKind, 'custom'>; source: 'detected'; customPath: null }
  /** The user's explicitly configured executable (`playerKind === 'custom'`). */
  | { kind: 'custom'; source: 'custom'; customPath: string };

/**
 * Decide which player a launch targets — pure, no filesystem access.
 *
 * `playerPath` is **only** honoured for a custom player:
 * - `playerKind === 'custom'` → use `playerPath`;
 * - `playerKind` is `'potplayer' | 'mpv' | 'vlc'` → always that player, a
 *   leftover `playerPath` is ignored (this is the bug the strictness fixes: a
 *   path saved while "custom" was selected used to win over the named player);
 * - `playerKind` omitted (`null`/`undefined`) → `playerPath` is still respected
 *   as an explicit "custom executable" request, otherwise PotPlayer is the
 *   default.
 *
 * @throws {PlayerLaunchError} when `playerKind === 'custom'` but no usable path
 *   was supplied.
 */
export function planPlayerResolution(
  kind: PlayerKind | null | undefined,
  customPath: string | null | undefined,
): PlayerResolution {
  const requestedPath = (customPath ?? '').trim();

  if (kind === 'custom') {
    if (requestedPath.length === 0) {
      throw new PlayerLaunchError(
        'No custom player is configured. Pick the player executable in Settings first.',
      );
    }
    return { kind: 'custom', source: 'custom', customPath: requestedPath };
  }

  if (kind === 'potplayer' || kind === 'mpv' || kind === 'vlc') {
    return { kind, source: 'detected', customPath: null };
  }

  // No explicit kind: a supplied path is an unambiguous "open with this".
  if (requestedPath.length > 0) {
    return { kind: 'custom', source: 'custom', customPath: requestedPath };
  }

  return { kind: 'potplayer', source: 'detected', customPath: null };
}

/**
 * Resolve which executable to launch for the requested kind.
 *
 * A named player (`potplayer`/`mpv`/`vlc`) is resolved strictly: only its own
 * install locations and `PATH` names are considered, and any residual
 * `customPath` from an earlier `custom` selection is ignored.
 */
export async function resolvePlayerExecutable(
  kind: PlayerKind | null | undefined,
  customPath: string | null | undefined,
): Promise<string> {
  const plan = planPlayerResolution(kind, customPath);

  if (plan.source === 'custom') {
    return validatePlayerExecutable(plan.customPath);
  }

  const detected = await detectLocalPlayers();
  const found = detected[plan.kind];
  if (found) return validatePlayerExecutable(found);

  throw new PlayerLaunchError(
    plan.kind === 'potplayer'
      ? 'PotPlayer was not found. Install it, or choose another player in Settings.'
      : `${plan.kind.toUpperCase()} was not found. Install it or choose a custom player in Settings.`,
  );
}

/* -------------------------------------------------------------------------- */
/* Launch                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Open a local recording or a ticketed remote stream in a local player.
 *
 * Resolves once the child process has been spawned (not when it exits).
 *
 * @throws {PlayerLaunchError} when the media, the executable or an HTTP header
 *   fails validation.
 */
export async function openWithLocalPlayer(input: OpenMediaInput): Promise<void> {
  const media = input.path.trim();
  validateMediaArgument(media);

  const executable = await resolvePlayerExecutable(input.playerKind, input.playerPath);

  const isRemote = /^[a-z][a-z0-9+.-]*:\/\//i.test(media);
  const kind: Exclude<PlayerKind, 'custom'> =
    input.playerKind && input.playerKind !== 'custom' ? input.playerKind : inferKindFromExecutable(executable);

  const args = isRemote
    ? buildPlayerArguments(kind, media, input.headers)
    : buildPlayerArguments(kind, media);

  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, {
      shell: false,
      windowsHide: false,
      detached: true,
      stdio: 'ignore',
    });

    child.once('error', (error) => {
      reject(new PlayerLaunchError(`Failed to start ${path.basename(executable)}: ${error.message}`));
    });

    child.once('spawn', () => {
      // Detach so quitting StreamForge never kills a playing video.
      child.unref();
      resolve();
    });
  });
}

function inferKindFromExecutable(executable: string): Exclude<PlayerKind, 'custom'> {
  const baseName = path.basename(executable).toLowerCase();
  if (baseName.includes('potplayer')) return 'potplayer';
  if (baseName.includes('vlc')) return 'vlc';
  return 'mpv';
}
