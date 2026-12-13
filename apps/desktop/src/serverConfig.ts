/**
 * Server profile + desktop settings configuration.
 *
 * This module is intentionally **Electron-free** so it can be unit-tested in a
 * plain Node environment (`apps/desktop/tests/serverConfig.test.ts`). Callers
 * pass in absolute paths (`app.getPath('userData')` from `main.ts`).
 *
 * Responsibilities
 * - Zod-validated server profiles (`http:`/`https:` only, no credentials,
 *   no query string, no fragment, no trailing slash).
 * - Deterministic `ws:`/`wss:` derivation from the HTTP base URL.
 * - Default local archive directory + preferred player settings.
 * - Atomic JSON config persistence (`config.json`); secrets live in
 *   `vault.json` and are handled by `vault.ts` via Electron `safeStorage`.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export class ServerConfigError extends Error {
  public override readonly name = 'ServerConfigError';
}

/* -------------------------------------------------------------------------- */
/* URL normalization                                                          */
/* -------------------------------------------------------------------------- */

/** Paths users commonly paste that are not part of a server base URL. */
const REDUNDANT_PATH_SUFFIXES = ['/api/health', '/api/ws', '/health', '/api', '/ws'];

/** Schemes accepted as *input*; `ws`/`wss` are aliases for `http`/`https`. */
const SUPPORTED_INPUT_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

/**
 * Schemes that must be rejected even without `//`, so `javascript:alert(1)` or
 * `file:/etc/passwd` produce a clear message instead of a generic parse error.
 * A bare `host:3000` is a host + port, not a scheme, so it never appears here.
 */
const DANGEROUS_SCHEMES = new Set([
  'javascript:',
  'data:',
  'file:',
  'vbscript:',
  'blob:',
  'ftp:',
  'ftps:',
  'sftp:',
  'gopher:',
  'mailto:',
  'chrome:',
  'chrome-extension:',
  'about:',
  'jar:',
]);

export interface NormalizedServerUrl {
  /** Canonical HTTP(S) origin (+ optional base path), never ends with `/`. */
  baseUrl: string;
  /** `ws://` / `wss://` counterpart, always suffixed with `/ws`. */
  wsUrl: string;
}

function stripRedundantSuffix(pathname: string): string {
  let current = pathname;
  let changed = true;

  while (changed) {
    changed = false;
    for (const suffix of REDUNDANT_PATH_SUFFIXES) {
      if (current === suffix) {
        current = '';
        changed = true;
        break;
      }
      if (current.endsWith(suffix)) {
        current = current.slice(0, current.length - suffix.length);
        changed = true;
        break;
      }
    }
  }

  return current;
}

/**
 * Normalize a user-supplied server address.
 *
 * - Missing scheme defaults to `http://` (home/LAN servers are the common case).
 * - `ws://` / `wss://` is accepted as an alias for `http://` / `https://`, because
 *   users routinely paste the WebSocket endpoint they saw in the server log.
 * - Only `http:`/`https:` (and their ws equivalents) survive; every other scheme
 *   is rejected with an explanatory message.
 * - Credentials (`user:pass@`) are rejected outright — tokens belong in the vault.
 * - Query strings are rejected; fragments are silently dropped.
 * - Trailing slashes and pasted endpoint suffixes (`/api/health`, `/ws`) removed.
 *
 * @throws {ServerConfigError} with a user-facing message.
 */
export function normalizeServerUrl(input: string): NormalizedServerUrl {
  const raw = typeof input === 'string' ? input.trim() : '';

  if (raw.length === 0) {
    throw new ServerConfigError('Server address is required.');
  }
  if (raw.length > 2048) {
    throw new ServerConfigError('Server address is too long (max 2048 characters).');
  }
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\s\u0000-\u001f]/.test(raw)) {
    throw new ServerConfigError('Server address must not contain spaces or control characters.');
  }

  // Reject non-HTTP `scheme://` input before the URL parser so the message is
  // always about the scheme rather than a generic syntax error.
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
  if (schemeMatch) {
    const scheme = `${schemeMatch[1]!.toLowerCase()}:`;
    if (!SUPPORTED_INPUT_SCHEMES.has(scheme)) {
      throw new ServerConfigError(
        `Only http:// and https:// server addresses are supported (got "${scheme}//").`,
      );
    }
  }

  // Dangerously scheme-like input that has no `//` (e.g. `javascript:alert(1)`).
  // `host:3000` must NOT match, so the dangerous list is explicit.
  const bareScheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
  if (bareScheme) {
    const scheme = `${bareScheme[1]!.toLowerCase()}:`;
    if (DANGEROUS_SCHEMES.has(scheme)) {
      throw new ServerConfigError(
        `Only http:// and https:// server addresses are supported (got "${scheme}").`,
      );
    }
  }

  const isWebSocketScheme = /^wss?:\/\//i.test(raw);
  const upgraded = isWebSocketScheme
    ? `${raw.toLowerCase().startsWith('wss:') ? 'https:' : 'http:'}${raw.slice(raw.indexOf(':') + 1)}`
    : raw;

  // Default the scheme so "192.168.1.9:3000" and "myserver.lan" both work.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(upgraded) ? upgraded : `http://${upgraded}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new ServerConfigError(`"${raw}" is not a valid http:// or https:// address.`);
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new ServerConfigError(
      `Only http:// and https:// server addresses are supported (got "${parsed.protocol}//").`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new ServerConfigError(
      'Remove the credentials from the address — sign in inside the app so tokens can be stored in the OS vault.',
    );
  }

  if (parsed.search) {
    throw new ServerConfigError('Server address must not contain a query string (?…).');
  }

  if (!parsed.hostname) {
    throw new ServerConfigError('Server address is missing a host name.');
  }

  const pathname = stripRedundantSuffix(parsed.pathname.replace(/\/+$/, ''));
  const baseUrl = `${protocol}//${parsed.host}${pathname}`;

  return { baseUrl, wsUrl: deriveWebSocketUrl(baseUrl) };
}

/**
 * Derive the WebSocket endpoint that the browser/desktop client connects to.
 *
 * `https:` → `wss:`, `http:` → `ws:`, and the path becomes `<base>/ws`.
 */
export function deriveWebSocketUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const protocol = parsed.protocol.toLowerCase() === 'https:' ? 'wss:' : 'ws:';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${protocol}//${parsed.host}${pathname}/ws`;
}

/** Non-throwing wrapper used by the "add server" form in the renderer. */
export function tryNormalizeServerUrl(
  input: string,
): { ok: true; baseUrl: string; wsUrl: string } | { ok: false; error: string } {
  try {
    const { baseUrl, wsUrl } = normalizeServerUrl(input);
    return { ok: true, baseUrl, wsUrl };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid server address.' };
  }
}

/* -------------------------------------------------------------------------- */
/* Zod schemas                                                                */
/* -------------------------------------------------------------------------- */

export const PlayerKindSchema = z.enum(['potplayer', 'mpv', 'vlc', 'custom']);
export type PlayerKind = z.infer<typeof PlayerKindSchema>;

/** A normalized `http:`/`https:` base URL with no trailing slash. */
export const BaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const { baseUrl } = normalizeServerUrl(value);
      return baseUrl === value;
    } catch {
      return false;
    }
  }, 'Must be a normalized http(s) base URL without a trailing slash.');

export const WsUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => /^wss?:\/\//i.test(value), 'Must be a ws:// or wss:// URL.');

export const ServerProfileSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(64),
    baseUrl: BaseUrlSchema,
    wsUrl: WsUrlSchema,
    /**
     * Opt out of TLS certificate verification for this server only.
     *
     * Default `false` — an `https:` profile must present a certificate that
     * chains to a trusted root. Users running a home NAS with a self-signed
     * certificate flip this on deliberately; the health probe is the only
     * consumer today.
     */
    allowInsecureTls: z.boolean().default(false),
    isDefault: z.boolean().default(false),
    lastLatencyMs: z.number().int().nonnegative().nullable().default(null),
    lastCheckedAt: z.string().datetime({ offset: true }).nullable().default(null),
    serverVersion: z.string().max(64).nullable().default(null),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type ServerProfileRecord = z.infer<typeof ServerProfileSchema>;

export const DesktopSettingsSchema = z
  .object({
    /** Absolute archive folder; `null` = `defaultDownloadDir()`. */
    downloadDir: z.string().min(1).max(1024).nullable().default(null),
    playerKind: PlayerKindSchema.nullable().default('potplayer'),
    playerPath: z.string().min(1).max(1024).nullable().default(null),
    autoSyncDownloads: z.boolean().default(true),
    minimizeToTray: z.boolean().default(true),
    launchAtLogin: z.boolean().default(false),
    /** Check GitHub Releases on startup and periodically while in the tray. */
    autoCheckUpdates: z.boolean().default(true),
  })
  .strict();
export type DesktopSettings = z.infer<typeof DesktopSettingsSchema>;

export const WindowStateSchema = z
  .object({
    width: z.number().int().min(880).max(10_000).default(1440),
    height: z.number().int().min(560).max(10_000).default(900),
    x: z.number().int().nullable().default(null),
    y: z.number().int().nullable().default(null),
    maximized: z.boolean().default(false),
  })
  .strict();
export type WindowState = z.infer<typeof WindowStateSchema>;

export const DesktopConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    activeServerId: z.string().min(1).max(64).nullable().default(null),
    servers: z.array(ServerProfileSchema).max(64).default([]),
    settings: DesktopSettingsSchema.default(() => defaultDesktopSettings()),
    window: WindowStateSchema.default(() => WindowStateSchema.parse({})),
  })
  .strict();
export type DesktopConfig = z.infer<typeof DesktopConfigSchema>;

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

/** `<home>/Videos/StreamForge` on Windows, `<home>/StreamForge` elsewhere. */
export function defaultDownloadDir(platform: NodeJS.Platform = process.platform): string {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return platform === 'win32'
    ? path.join(home, 'Videos', 'StreamForge')
    : path.join(home, 'StreamForge');
}

export function defaultDesktopSettings(): DesktopSettings {
  return DesktopSettingsSchema.parse({});
}

export function createEmptyConfig(): DesktopConfig {
  return DesktopConfigSchema.parse({});
}

/** Absolute archive directory for this profile, creating it if requested. */
export function resolveDownloadDir(settings: DesktopSettings, create = false): string {
  const dir = settings.downloadDir ?? defaultDownloadDir();
  if (create && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Read `config.json`.
 *
 * - Missing file → empty config (first launch).
 * - Corrupt/invalid file → renamed to `config.json.corrupt-<ts>` and replaced by
 *   an empty config, so the app always starts (secrets stay untouched).
 */
export function loadConfig(configPath: string): DesktopConfig {
  if (!existsSync(configPath)) return createEmptyConfig();

  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch (error) {
    throw new ServerConfigError(
      `Cannot read the desktop config file at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (raw.trim().length === 0) return createEmptyConfig();

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    quarantineCorruptConfig(configPath);
    return createEmptyConfig();
  }

  const result = DesktopConfigSchema.safeParse(parsedJson);
  if (!result.success) {
    quarantineCorruptConfig(configPath);
    return createEmptyConfig();
  }

  return result.data;
}

function quarantineCorruptConfig(configPath: string): void {
  const backup = `${configPath}.corrupt-${Date.now()}`;
  try {
    renameSync(configPath, backup);
  } catch {
    try {
      rmSync(configPath, { force: true });
    } catch {
      /* best effort — the caller still gets a usable in-memory config */
    }
  }
}

/** Validate then atomically write `config.json` (tmp file + rename). */
export function saveConfig(configPath: string, config: DesktopConfig): DesktopConfig {
  const validated = DesktopConfigSchema.parse(config);
  mkdirSync(path.dirname(configPath), { recursive: true });

  const tmpPath = `${configPath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, configPath);

  return validated;
}

/* -------------------------------------------------------------------------- */
/* Server profile helpers                                                     */
/* -------------------------------------------------------------------------- */

export interface CreateServerProfileInput {
  name: string;
  baseUrl: string;
  isDefault?: boolean;
  /** Default `false` — only set when the user opts into a self-signed server. */
  allowInsecureTls?: boolean;
}

/** Build a validated profile record from raw user input. */
export function createServerProfileRecord(
  input: CreateServerProfileInput,
  options: { id: string; now: string },
): ServerProfileRecord {
  const { baseUrl, wsUrl } = normalizeServerUrl(input.baseUrl);
  const name = input.name.trim();

  if (name.length === 0) {
    throw new ServerConfigError('Server name is required.');
  }

  return ServerProfileSchema.parse({
    id: options.id,
    name: name.slice(0, 64),
    baseUrl,
    wsUrl,
    isDefault: input.isDefault ?? false,
    allowInsecureTls: input.allowInsecureTls ?? false,
    lastLatencyMs: null,
    lastCheckedAt: null,
    serverVersion: null,
    createdAt: options.now,
    updatedAt: options.now,
  });
}
