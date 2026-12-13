import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createEmptyConfig,
  createServerProfileRecord,
  defaultDesktopSettings,
  defaultDownloadDir,
  deriveWebSocketUrl,
  loadConfig,
  normalizeServerUrl,
  saveConfig,
  ServerProfileSchema,
  tryNormalizeServerUrl,
} from '../src/serverConfig.js';
import {
  assertPathInsideAnyDir,
  assertPathInsideDir,
  resolveTargetPath,
  sanitizeFileName,
  uniqueTargetPath,
  UnsafePathError,
} from '../src/paths.js';

/* -------------------------------------------------------------------------- */
/* URL normalization                                                          */
/* -------------------------------------------------------------------------- */

describe('normalizeServerUrl', () => {
  it('keeps an explicit http origin unchanged', () => {
    expect(normalizeServerUrl('http://192.168.1.9:3000')).toEqual({
      baseUrl: 'http://192.168.1.9:3000',
      wsUrl: 'ws://192.168.1.9:3000/ws',
    });
  });

  it('strips trailing slashes', () => {
    expect(normalizeServerUrl('http://nas.lan:3000///').baseUrl).toBe('http://nas.lan:3000');
    expect(normalizeServerUrl('https://rec.example.com/').baseUrl).toBe('https://rec.example.com');
  });

  it('defaults a missing scheme to http://', () => {
    expect(normalizeServerUrl('192.168.1.9:3000').baseUrl).toBe('http://192.168.1.9:3000');
    expect(normalizeServerUrl('recorder.lan').baseUrl).toBe('http://recorder.lan');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeServerUrl('   http://host:8080/  ').baseUrl).toBe('http://host:8080');
  });

  it('preserves a base path but removes pasted endpoint suffixes', () => {
    expect(normalizeServerUrl('https://example.com/studio').baseUrl).toBe('https://example.com/studio');
    expect(normalizeServerUrl('https://example.com/studio/api/health').baseUrl).toBe(
      'https://example.com/studio',
    );
    expect(normalizeServerUrl('http://host:3000/api').baseUrl).toBe('http://host:3000');
    expect(normalizeServerUrl('http://host:3000/api/health/').baseUrl).toBe('http://host:3000');
    expect(normalizeServerUrl('ws://host:3000/ws').baseUrl).toBe('http://host:3000');
  });

  it('drops a fragment', () => {
    expect(normalizeServerUrl('http://host:3000/#/tasks').baseUrl).toBe('http://host:3000');
  });

  it('rejects non-http(s) protocols', () => {
    for (const bad of [
      'ftp://host',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>',
      'vbscript:msgbox(1)',
      'gopher://host',
    ]) {
      expect(() => normalizeServerUrl(bad), bad).toThrow(/http/i);
    }
  });

  it('accepts a pasted ws:// or wss:// endpoint as an alias', () => {
    expect(normalizeServerUrl('ws://host:3000/ws')).toEqual({
      baseUrl: 'http://host:3000',
      wsUrl: 'ws://host:3000/ws',
    });
    expect(normalizeServerUrl('wss://rec.example.com/ws')).toEqual({
      baseUrl: 'https://rec.example.com',
      wsUrl: 'wss://rec.example.com/ws',
    });
  });

  it('rejects embedded credentials', () => {
    expect(() => normalizeServerUrl('http://user:pass@host:3000')).toThrow(/credentials/i);
  });

  it('rejects query strings', () => {
    expect(() => normalizeServerUrl('http://host:3000?token=abc')).toThrow(/query/i);
  });

  it('rejects whitespace, control characters and empty input', () => {
    expect(() => normalizeServerUrl('')).toThrow(/required/i);
    expect(() => normalizeServerUrl('   ')).toThrow(/required/i);
    expect(() => normalizeServerUrl('http://ho st:3000')).toThrow(/space/i);
    expect(() => normalizeServerUrl('http://host:3000\r\nHost: evil')).toThrow(/space|control/i);
  });

  it('rejects absurdly long addresses', () => {
    expect(() => normalizeServerUrl(`http://host/${'a'.repeat(2100)}`)).toThrow(/long/i);
  });

  it('is idempotent', () => {
    const once = normalizeServerUrl('HTTPS://Example.COM:8443/studio/');
    expect(once.baseUrl).toBe('https://example.com:8443/studio');
    expect(normalizeServerUrl(once.baseUrl).baseUrl).toBe(once.baseUrl);
  });
});

describe('deriveWebSocketUrl', () => {
  it('maps http -> ws and https -> wss', () => {
    expect(deriveWebSocketUrl('http://host:3000')).toBe('ws://host:3000/ws');
    expect(deriveWebSocketUrl('https://host:3000')).toBe('wss://host:3000/ws');
  });

  it('keeps a base path', () => {
    expect(deriveWebSocketUrl('https://example.com/studio')).toBe('wss://example.com/studio/ws');
  });

  it('does not double the /ws suffix', () => {
    expect(normalizeServerUrl('ws://host:3000/ws').wsUrl).toBe('ws://host:3000/ws');
  });
});

describe('tryNormalizeServerUrl', () => {
  it('returns a discriminated result instead of throwing', () => {
    expect(tryNormalizeServerUrl('host:3000')).toEqual({
      ok: true,
      baseUrl: 'http://host:3000',
      wsUrl: 'ws://host:3000/ws',
    });

    const failed = tryNormalizeServerUrl('ftp://host');
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toMatch(/http/i);
  });
});

/* -------------------------------------------------------------------------- */
/* Path safety                                                                */
/* -------------------------------------------------------------------------- */

describe('sanitizeFileName', () => {
  it('keeps ordinary names', () => {
    expect(sanitizeFileName('recording.mp4')).toBe('recording.mp4');
  });

  it('strips directory components and traversal', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('..\\..\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
    expect(sanitizeFileName('/absolute/path/clip.mkv')).toBe('clip.mkv');
    expect(sanitizeFileName('C:\\Users\\me\\Videos\\show.ts')).toBe('show.ts');
  });

  it('defeats Windows device names', () => {
    expect(sanitizeFileName('CON')).toBe('CON_file');
    expect(sanitizeFileName('nul.mp4')).toBe('nul_file.mp4');
    expect(sanitizeFileName('COM1.mkv')).toBe('COM1_file.mkv');
  });

  it('removes forbidden characters, control characters and trailing dots', () => {
    expect(sanitizeFileName('a<b>c:d"e|f?g*h.mp4')).toBe('a_b_c_d_e_f_g_h.mp4');
    expect(sanitizeFileName('clip\u0000\u001fname.mp4')).toBe('clipname.mp4');
    expect(sanitizeFileName('trailing...   ')).toBe('trailing');
  });

  it('falls back when nothing usable remains', () => {
    expect(sanitizeFileName('')).toBe('recording');
    expect(sanitizeFileName('...')).toBe('recording');
    expect(sanitizeFileName('///')).toBe('recording');
    expect(sanitizeFileName('', 'custom')).toBe('custom');
  });

  it('caps the length but preserves the extension', () => {
    const longName = `${'x'.repeat(500)}.mp4`;
    const result = sanitizeFileName(longName);
    expect(result.length).toBeLessThanOrEqual(180);
    expect(result.endsWith('.mp4')).toBe(true);
  });
});

describe('assertPathInsideDir', () => {
  const base = process.platform === 'win32' ? 'C:\\archive' : '/archive';

  it('accepts a direct child', () => {
    const child = path.join(base, 'clip.mp4');
    expect(assertPathInsideDir(base, child)).toBe(path.resolve(child));
  });

  it('accepts nested children', () => {
    const child = path.join(base, 'shows', '2026', 'clip.mp4');
    expect(assertPathInsideDir(base, child)).toBe(path.resolve(child));
  });

  it('rejects traversal above the base', () => {
    expect(() => assertPathInsideDir(base, path.join(base, '..', 'evil.mp4'))).toThrow(
      UnsafePathError,
    );
    expect(() => assertPathInsideDir(base, '../evil.mp4')).toThrow(UnsafePathError);
  });

  it('rejects the base directory itself', () => {
    expect(() => assertPathInsideDir(base, base)).toThrow(UnsafePathError);
    expect(assertPathInsideDir(base, base, { allowEqual: true })).toBe(path.resolve(base));
  });

  it('rejects unrelated absolute paths', () => {
    const foreign = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/etc';
    expect(() => assertPathInsideDir(base, foreign)).toThrow(UnsafePathError);
  });

  it('does not confuse a sibling directory sharing a prefix', () => {
    const sibling = `${base}-backup/clip.mp4`;
    expect(() => assertPathInsideDir(base, sibling)).toThrow(UnsafePathError);
  });
});

describe('assertPathInsideAnyDir', () => {
  const roots =
    process.platform === 'win32'
      ? ['C:\\archive', 'C:\\Users\\me\\AppData\\Roaming\\StreamForge']
      : ['/archive', '/home/me/.config/StreamForge'];

  it('accepts a path under any allowed root', () => {
    for (const root of roots) {
      const child = path.join(root, 'file.mp4');
      expect(assertPathInsideAnyDir(roots, child)).toBe(path.resolve(child));
    }
  });

  it('rejects relative paths and unknown roots', () => {
    expect(() => assertPathInsideAnyDir(roots, 'file.mp4')).toThrow(/absolute/i);
    expect(() => assertPathInsideAnyDir(roots, path.join(roots[0]!, '..', 'x'))).toThrow(
      UnsafePathError,
    );
  });
});

describe('resolveTargetPath / uniqueTargetPath', () => {
  const base = process.platform === 'win32' ? 'C:\\archive' : '/archive';

  it('resolves a sanitized absolute path inside the archive', () => {
    expect(resolveTargetPath(base, '../../evil.mp4')).toBe(path.join(path.resolve(base), 'evil.mp4'));
  });

  it('picks a free name instead of overwriting', () => {
    const taken = new Set([path.join(path.resolve(base), 'clip.mp4')]);
    const next = uniqueTargetPath(base, 'clip.mp4', (candidate) => taken.has(candidate));
    expect(next).toBe(path.join(path.resolve(base), 'clip (1).mp4'));
  });
});

/* -------------------------------------------------------------------------- */
/* Config persistence                                                         */
/* -------------------------------------------------------------------------- */

describe('config persistence', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'streamforge-config-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns an empty config when the file is missing', () => {
    const config = loadConfig(path.join(tmpDir, 'config.json'));
    expect(config.version).toBe(1);
    expect(config.servers).toEqual([]);
    expect(config.activeServerId).toBeNull();
    expect(config.settings.autoSyncDownloads).toBe(true);
    expect(config.window.width).toBe(1440);
  });

  it('round-trips a saved config', () => {
    const configPath = path.join(tmpDir, 'nested', 'config.json');
    const profile = createServerProfileRecord(
      { name: 'Living room NAS', baseUrl: 'nas.lan:3000/' },
      { id: 'srv-1', now: new Date().toISOString() },
    );

    saveConfig(configPath, {
      ...createEmptyConfig(),
      activeServerId: profile.id,
      servers: [profile],
    });

    const loaded = loadConfig(configPath);
    expect(loaded.servers).toHaveLength(1);
    expect(loaded.servers[0]?.baseUrl).toBe('http://nas.lan:3000');
    expect(loaded.servers[0]?.wsUrl).toBe('ws://nas.lan:3000/ws');
    expect(loaded.activeServerId).toBe('srv-1');
  });

  it('writes the file with restrictive permissions on POSIX', () => {
    if (process.platform === 'win32') return;
    const configPath = path.join(tmpDir, 'config.json');
    saveConfig(configPath, createEmptyConfig());
    const { mode } = statSync(configPath);
    expect(mode & 0o077).toBe(0);
  });

  it('quarantines a corrupt config instead of crashing', () => {
    const configPath = path.join(tmpDir, 'config.json');
    writeFileSync(configPath, '{ not json', 'utf8');

    const loaded = loadConfig(configPath);
    expect(loaded.servers).toEqual([]);

    const backups = readdirSync(tmpDir).filter((name: string) =>
      name.startsWith('config.json.corrupt-'),
    );
    expect(backups).toHaveLength(1);
  });

  it('rejects an out-of-schema config and resets to empty', () => {
    const configPath = path.join(tmpDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({ version: 1, servers: [{ id: 'x', name: 'y' }], extra: true }),
      'utf8',
    );
    expect(loadConfig(configPath).servers).toEqual([]);
  });

  it('rejects profiles with an unnormalized base URL', () => {
    const configPath = path.join(tmpDir, 'config.json');
    const profile = createServerProfileRecord(
      { name: 'x', baseUrl: 'http://host:3000' },
      { id: 'a', now: new Date().toISOString() },
    );

    writeFileSync(
      configPath,
      JSON.stringify({ ...createEmptyConfig(), servers: [{ ...profile, baseUrl: 'http://host:3000/' }] }),
      'utf8',
    );
    expect(loadConfig(configPath).servers).toEqual([]);
  });

  it('round-trips the per-server TLS opt-out', () => {
    const configPath = path.join(tmpDir, 'config.json');
    const now = new Date().toISOString();
    const strict = createServerProfileRecord(
      { name: 'Cloud', baseUrl: 'https://rec.example.com' },
      { id: 'strict', now },
    );
    const selfSigned = createServerProfileRecord(
      { name: 'NAS', baseUrl: 'https://nas.lan:5001', allowInsecureTls: true },
      { id: 'self', now },
    );

    saveConfig(configPath, { ...createEmptyConfig(), servers: [strict, selfSigned] });

    const loaded = loadConfig(configPath);
    expect(loaded.servers.map((server) => server.allowInsecureTls)).toEqual([false, true]);
  });

  it('validates settings written through saveConfig', () => {
    const configPath = path.join(tmpDir, 'config.json');
    expect(() =>
      saveConfig(configPath, {
        ...createEmptyConfig(),
        settings: { ...defaultDesktopSettings(), playerKind: 'not-a-player' as never },
      }),
    ).toThrow();
  });

  it('fills autoCheckUpdates=true for a config written before the field existed', () => {
    // An older `config.json` has no `autoCheckUpdates`; loading it must keep the
    // updater on rather than silently disabling the version check.
    const configPath = path.join(tmpDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        servers: [],
        activeServerId: null,
        settings: {
          downloadDir: null,
          playerKind: 'potplayer',
          playerPath: null,
          autoSyncDownloads: true,
          minimizeToTray: true,
          launchAtLogin: false,
        },
        window: { width: 1440, height: 900, x: null, y: null, maximized: false },
      }),
      'utf8',
    );
    expect(loadConfig(configPath).settings.autoCheckUpdates).toBe(true);
  });
});

describe('defaults', () => {
  it('derives a platform-appropriate archive folder', () => {
    expect(defaultDownloadDir('win32')).toMatch(/Videos[\\/]StreamForge$/);
    expect(defaultDownloadDir('linux')).toMatch(/StreamForge$/);
  });

  it('defaults to PotPlayer with auto-sync enabled', () => {
    const settings = defaultDesktopSettings();
    expect(settings.playerKind).toBe('potplayer');
    expect(settings.playerKind).not.toBe('system');
    expect(settings.downloadDir).toBeNull();
    expect(settings.minimizeToTray).toBe(true);
    expect(settings.launchAtLogin).toBe(false);
    expect(settings.autoCheckUpdates).toBe(true);
  });
});

describe('createServerProfileRecord', () => {
  it('normalizes and stamps timestamps', () => {
    const now = '2026-01-01T00:00:00.000Z';
    const record = createServerProfileRecord(
      { name: '  Home  ', baseUrl: 'https://example.com/studio/' },
      { id: 'id-1', now },
    );

    expect(record).toMatchObject({
      id: 'id-1',
      name: 'Home',
      baseUrl: 'https://example.com/studio',
      wsUrl: 'wss://example.com/studio/ws',
      isDefault: false,
      lastLatencyMs: null,
      lastCheckedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  });

  it('rejects an empty name', () => {
    expect(() =>
      createServerProfileRecord({ name: '   ', baseUrl: 'http://h:1' }, { id: 'a', now: new Date().toISOString() }),
    ).toThrow(/name/i);
  });

  it('truncates an over-long name instead of failing', () => {
    const record = createServerProfileRecord(
      { name: 'n'.repeat(200), baseUrl: 'http://h:1' },
      { id: 'a', now: new Date().toISOString() },
    );
    expect(record.name).toHaveLength(64);
  });

  it('defaults allowInsecureTls to false (strict certificate verification)', () => {
    const record = createServerProfileRecord(
      { name: 'Home', baseUrl: 'https://rec.example.com' },
      { id: 'a', now: new Date().toISOString() },
    );
    expect(record.allowInsecureTls).toBe(false);
  });

  it('records an explicit allowInsecureTls opt-in', () => {
    const record = createServerProfileRecord(
      { name: 'NAS', baseUrl: 'https://nas.lan:5001', allowInsecureTls: true },
      { id: 'a', now: new Date().toISOString() },
    );
    expect(record.allowInsecureTls).toBe(true);
  });
});

describe('ServerProfileSchema.allowInsecureTls', () => {
  const base = {
    id: 'id-1',
    name: 'Home',
    baseUrl: 'https://rec.example.com',
    wsUrl: 'wss://rec.example.com/ws',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('fills in false for profiles persisted before the field existed', () => {
    // Older `config.json` files have no `allowInsecureTls`; they must keep
    // verifying certificates rather than silently becoming permissive.
    expect(ServerProfileSchema.parse(base).allowInsecureTls).toBe(false);
  });

  it('accepts an explicit true', () => {
    expect(ServerProfileSchema.parse({ ...base, allowInsecureTls: true }).allowInsecureTls).toBe(
      true,
    );
  });

  it('rejects non-boolean values instead of coercing them', () => {
    for (const bad of ['true', 1, 0, null, {}]) {
      expect(
        ServerProfileSchema.safeParse({ ...base, allowInsecureTls: bad }).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Vault file shape (structural only — safeStorage needs Electron)            */
/* -------------------------------------------------------------------------- */

describe('vault file contract', () => {
  it('documents that tokens are stored base64-encrypted, never as plaintext', async () => {
    const source = readFileSync(path.join(__dirname, '..', 'src', 'vault.ts'), 'utf8');
    expect(source).toContain('safeStorage.encryptString');
    expect(source).toContain('safeStorage.decryptString');
    expect(source).toContain("toString('base64')");
    // No plaintext token write path may exist.
    expect(source).not.toMatch(/accessToken:\s*tokens\.accessToken\s*,/);
    expect(source).toMatch(/mode:\s*0o600/);
  });
});
