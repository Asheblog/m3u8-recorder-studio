import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { splitCommandLine } from '../lib/commandLine.js';

/**
 * Environment configuration with **fail-fast** production safety.
 *
 * The single most dangerous deployment mistake for this application is shipping
 * with a default/placeholder `JWT_SECRET`: every token (including refresh tokens
 * stored in the DB) becomes forgeable. We therefore hard-abort the process in
 * production instead of silently continuing with a weak secret.
 */

/** Secrets that are publicly known and therefore never acceptable. */
const PLACEHOLDER_SECRETS = new Set([
  'change-me',
  'change_me',
  'changeme',
  'change-me-please',
  'your-secret-key',
  'your_secret_key',
  'yoursecretkey',
  'secret',
  'jwt-secret',
  'jwt_secret',
  'jwtsecret',
  'please-change-me',
  'please_change_me',
  'please-change-me-32-chars-minimum',
  'please_change_me_32_chars_minimum',
  'replace-me',
  'replace_me',
  'default',
  'test',
  'development',
  'dev-secret',
  'admin',
  'password',
  'supersecret',
  'super-secret',
  'insecure',
  'insecure-secret',
  'changethis',
]);

const MIN_SECRET_LENGTH = 32;

export interface Env {
  readonly nodeEnv: 'development' | 'production' | 'test';
  readonly isProduction: boolean;
  readonly isTest: boolean;
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly downloadsDir: string;
  readonly tempDir: string;
  readonly staticDir: string | null;
  readonly databaseFile: string;
  readonly jwtSecret: string;
  /** `true` when the secret was generated in-process (dev/test only). */
  readonly jwtSecretGenerated: boolean;
  readonly accessTokenTtlSeconds: number;
  readonly refreshTokenTtlSeconds: number;
  readonly corsOrigins: string[];
  readonly initialAdminUsername: string;
  readonly initialAdminPassword: string | null;
  readonly recorderBin: string;
  readonly recorderArgs: readonly string[];
  readonly ffmpegBin: string;
  readonly ffmpegArgs: readonly string[];
  readonly logLevel: string;
  readonly trustProxy: boolean;
}

/**
 * Read a trimmed, non-empty string from the given environment.
 *
 * All readers take the environment explicitly (`source`) rather than reaching for
 * `process.env`, so `loadEnv` can be unit tested with a literal object.
 */
function readString(source: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = source[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function readInt(source: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = readString(source, key);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function readBoolean(source: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = readString(source, key)?.toLowerCase();
  if (raw === undefined) return fallback;
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/** Resolve a possibly relative directory against `process.cwd()`. */
function resolveDir(value: string): string {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(process.cwd(), value);
}

export function isPlaceholderSecret(secret: string): boolean {
  const normalised = secret.trim().toLowerCase();
  if (PLACEHOLDER_SECRETS.has(normalised)) return true;
  // Catch variants like "change-me-0123456789..." or "your-secret-key-here".
  for (const placeholder of PLACEHOLDER_SECRETS) {
    if (placeholder.length >= 8 && normalised.startsWith(placeholder)) return true;
  }
  // A secret made of a single repeated character has almost no entropy.
  if (/^(.)\1+$/.test(normalised)) return true;
  return false;
}

export class FatalConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalConfigError';
  }
}

/** The scary, actionable message a 1Panel / Docker operator sees. */
export function jwtSecretHelp(): string {
  const line = '='.repeat(78);
  return [
    '',
    line,
    '  FATAL: JWT_SECRET is missing, too short, or still a well-known placeholder.',
    line,
    '',
    '  Refusing to start in production: a weak secret lets anyone forge access',
    '  tokens and refresh tokens for every account in this instance.',
    '',
    '  Fix it in 1Panel -> Containers -> m3u8-recorder-studio -> Environment:',
    '',
    '    JWT_SECRET=<paste a random 64-character hex string here>',
    '',
    '  Generate one right now with either command:',
    '',
    '    openssl rand -hex 32',
    '    node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
    '',
    '  Requirements: at least 32 characters, not a dictionary word, not one of',
    '  change-me / your-secret-key / PLEASE_CHANGE_ME_32_CHARS_MINIMUM.',
    '',
    '  Then recreate the container:  1Panel -> Containers -> Restart',
    '',
    line,
    '',
  ].join('\n');
}

/**
 * Load and validate the environment.
 *
 * @throws {FatalConfigError} in production when the JWT secret is unsafe.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const nodeEnvRaw = (source.NODE_ENV ?? 'development').trim().toLowerCase();
  const nodeEnv: Env['nodeEnv'] =
    nodeEnvRaw === 'production' ? 'production' : nodeEnvRaw === 'test' ? 'test' : 'development';
  const isProduction = nodeEnv === 'production';
  const isTest = nodeEnv === 'test';

  const dataDir = resolveDir(source.DATA_DIR?.trim() || './data');
  const downloadsDir = resolveDir(source.DOWNLOADS_DIR?.trim() || './downloads');
  const tempDir = resolveDir(source.TEMP_DIR?.trim() || './temp');
  const staticDirRaw = source.STATIC_DIR?.trim();
  const staticDir = staticDirRaw && staticDirRaw.length > 0 ? resolveDir(staticDirRaw) : null;

  const explicitSecret = source.JWT_SECRET?.trim();
  let jwtSecret: string;
  let jwtSecretGenerated = false;

  if (explicitSecret && explicitSecret.length > 0) {
    const tooShort = explicitSecret.length < MIN_SECRET_LENGTH;
    const placeholder = isPlaceholderSecret(explicitSecret);
    if (isProduction && (tooShort || placeholder)) {
      const reason = tooShort
        ? `JWT_SECRET is only ${explicitSecret.length} characters long (minimum ${MIN_SECRET_LENGTH}).`
        : 'JWT_SECRET is a known placeholder value.';
      const message = `${reason}\n${jwtSecretHelp()}`;
      // Print before throwing so the operator sees it even if the process
      // supervisor swallows the exception message.
      console.error(message);
      throw new FatalConfigError(message);
    }
    jwtSecret = explicitSecret;
  } else {
    if (isProduction) {
      const message = `JWT_SECRET environment variable is not set.\n${jwtSecretHelp()}`;
      console.error(message);
      throw new FatalConfigError(message);
    }
    // Development/test convenience: an in-process random secret. Tokens become
    // invalid on restart, which is exactly what we want for local work.
    jwtSecret = randomBytes(64).toString('hex');
    jwtSecretGenerated = true;
  }

  const corsRaw = source.CORS_ORIGIN?.trim() ?? '';
  const corsOrigins =
    corsRaw.length === 0 || corsRaw === '*'
      ? ['*']
      : corsRaw
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);

  const rawAdminPassword = source.INITIAL_ADMIN_PASSWORD;
  const initialAdminPassword =
    rawAdminPassword !== undefined && rawAdminPassword.trim().length > 0 ? rawAdminPassword : null;

  // A configured binary may carry leading arguments (e.g. a node wrapper script).
  const recorderSpec = splitCommandLine(source.RECORDER_BIN?.trim() || 'N_m3u8DL-RE');
  const ffmpegSpec = splitCommandLine(source.FFMPEG_BIN?.trim() || 'ffmpeg');

  return {
    nodeEnv,
    isProduction,
    isTest,
    port: readInt(source, 'PORT', 3000, 1, 65_535),
    host: source.HOST?.trim() || '0.0.0.0',
    dataDir,
    downloadsDir,
    tempDir,
    staticDir,
    databaseFile: source.DATABASE_FILE?.trim()
      ? resolveDir(source.DATABASE_FILE.trim())
      : path.join(dataDir, 'm3u8-studio.db'),
    jwtSecret,
    jwtSecretGenerated,
    accessTokenTtlSeconds: readInt(source, 'ACCESS_TOKEN_TTL_SECONDS', 15 * 60, 60, 86_400),
    refreshTokenTtlSeconds: readInt(source, 'REFRESH_TOKEN_TTL_SECONDS', 7 * 24 * 60 * 60, 300, 90 * 86_400),
    corsOrigins,
    initialAdminUsername: source.INITIAL_ADMIN_USERNAME?.trim() || 'admin',
    initialAdminPassword,
    recorderBin: recorderSpec.bin,
    recorderArgs: recorderSpec.args,
    ffmpegBin: ffmpegSpec.bin,
    ffmpegArgs: ffmpegSpec.args,
    logLevel: source.LOG_LEVEL?.trim() || (isTest ? 'silent' : isProduction ? 'info' : 'debug'),
    trustProxy: readBoolean(source, 'TRUST_PROXY', true),
  };
}
