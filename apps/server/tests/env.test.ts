import { describe, expect, it } from 'vitest';

import { loadEnv, FatalConfigError, isPlaceholderSecret, jwtSecretHelp } from '../src/config/env.js';
import { splitCommandLine } from '../src/lib/commandLine.js';

/**
 * The most expensive way to fail is to boot with a placeholder `JWT_SECRET`:
 * every access and refresh token becomes forgeable. `loadEnv` must refuse to
 * start in production in that case, with an actionable message.
 */

describe('loadEnv — production fail-fast', () => {
  it('throws when JWT_SECRET is missing in production', () => {
    expect(() => loadEnv({ NODE_ENV: 'production' })).toThrow(FatalConfigError);
  });

  it('throws when JWT_SECRET is too short', () => {
    expect(() => loadEnv({ NODE_ENV: 'production', JWT_SECRET: 'short-secret' })).toThrow(/only 12/);
  });

  it.each([
    'change-me',
    'change-me-please',
    'your-secret-key',
    'PLEASE_CHANGE_ME_32_CHARS_MINIMUM',
    'please_change_me_32_chars_minimum',
    'changeme',
    'jwt-secret',
    'replace-me',
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'change-me-0123456789abcdefghijklmnop',
  ])('throws for the placeholder %s', (secret) => {
    expect(() => loadEnv({ NODE_ENV: 'production', JWT_SECRET: secret })).toThrow(FatalConfigError);
  });

  it('accepts a strong 64-character secret', () => {
    const secret = '3f7a91c4e28b50d6a1f39c7e4b20d85f6c1a9e3b7d24f80c5a6b1e9d3c7f2a48';
    expect(secret).toHaveLength(64);
    const env = loadEnv({ NODE_ENV: 'production', JWT_SECRET: secret });
    expect(env.isProduction).toBe(true);
    expect(env.jwtSecretGenerated).toBe(false);
    expect(env.jwtSecret).toBe(secret);
  });

  it('prints an actionable 1Panel message', () => {
    const message = jwtSecretHelp();
    expect(message).toContain('JWT_SECRET');
    expect(message).toContain('1Panel');
    expect(message).toContain('openssl rand -hex 32');
    expect(message).toContain('at least 32 characters');
  });

  it('generates an in-process random secret outside production', () => {
    const first = loadEnv({ NODE_ENV: 'development' });
    const second = loadEnv({ NODE_ENV: 'development' });
    expect(first.jwtSecret).toHaveLength(128); // 64 bytes as hex
    expect(first.jwtSecretGenerated).toBe(true);
    // A fresh secret every boot: tokens cannot survive a restart by accident.
    expect(first.jwtSecret).not.toBe(second.jwtSecret);
  });

  it('never generates a secret in production', () => {
    expect(() => loadEnv({ NODE_ENV: 'production', JWT_SECRET: undefined })).toThrow(FatalConfigError);
  });
});

describe('isPlaceholderSecret', () => {
  it('flags prefixes of known placeholders', () => {
    expect(isPlaceholderSecret('change-me-now-with-more-chars-1234')).toBe(true);
    expect(isPlaceholderSecret('your-secret-key-in-this-deployment')).toBe(true);
  });

  it('flags single-character repetition', () => {
    expect(isPlaceholderSecret('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz')).toBe(true);
  });

  it('accepts a genuine random secret', () => {
    expect(isPlaceholderSecret('a8f3d9c2b1e7f40a5c6d8e9f1234567890abcdef1234567890abcdef12345678')).toBe(
      false,
    );
  });
});

describe('loadEnv — defaults', () => {
  it('applies the documented defaults', () => {
    const env = loadEnv({ NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32) });
    expect(env.port).toBe(3000);
    expect(env.host).toBe('0.0.0.0');
    expect(env.initialAdminUsername).toBe('admin');
    expect(env.recorderBin).toBe('N_m3u8DL-RE');
    expect(env.ffmpegBin).toBe('ffmpeg');
    expect(env.accessTokenTtlSeconds).toBe(900);
    expect(env.refreshTokenTtlSeconds).toBe(7 * 24 * 3600);
    expect(env.corsOrigins).toEqual(['*']);
    expect(env.staticDir).toBeNull();
    // No INITIAL_ADMIN_PASSWORD means one will be generated (never `admin123`).
    expect(env.initialAdminPassword).toBeNull();
  });

  it('resolves relative directories against the working directory', () => {
    const env = loadEnv({ NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), DATA_DIR: './data' });
    expect(env.dataDir.endsWith('data')).toBe(true);
    expect(env.databaseFile.endsWith('m3u8-studio.db')).toBe(true);
  });

  it('parses a CORS origin allow-list', () => {
    const env = loadEnv({
      NODE_ENV: 'test',
      JWT_SECRET: 'x'.repeat(32),
      CORS_ORIGIN: 'https://a.example, https://b.example',
    });
    expect(env.corsOrigins).toEqual(['https://a.example', 'https://b.example']);
  });

  it('clamps an out-of-range port instead of crashing', () => {
    const env = loadEnv({ NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), PORT: '99999' });
    expect(env.port).toBe(65_535);
  });
});

describe('splitCommandLine', () => {
  it('splits a bare executable', () => {
    expect(splitCommandLine('N_m3u8DL-RE')).toEqual({ bin: 'N_m3u8DL-RE', args: [] });
  });

  it('splits an executable with arguments', () => {
    expect(splitCommandLine('/usr/bin/node /opt/recorder.js --flag')).toEqual({
      bin: '/usr/bin/node',
      args: ['/opt/recorder.js', '--flag'],
    });
  });

  it('honours quoted paths with spaces', () => {
    expect(splitCommandLine('"C:\\Program Files\\node.exe" "C:\\my tools\\rec.js"')).toEqual({
      bin: 'C:\\Program Files\\node.exe',
      args: ['C:\\my tools\\rec.js'],
    });
  });

  it('supports single quotes', () => {
    expect(splitCommandLine("'/opt/my tool/bin' --version")).toEqual({
      bin: '/opt/my tool/bin',
      args: ['--version'],
    });
  });

  it('returns an empty bin for an empty string', () => {
    expect(splitCommandLine('')).toEqual({ bin: '', args: [] });
  });

  it('never interprets shell metacharacters', () => {
    // `$(...)`/`|`/`;` stay literal arguments; nothing is executed by a shell.
    expect(splitCommandLine('/bin/echo $(whoami) | cat')).toEqual({
      bin: '/bin/echo',
      args: ['$(whoami)', '|', 'cat'],
    });
  });
});
