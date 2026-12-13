import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  compareSemver,
  detectInstallKind,
  isAllowedUpdateUrl,
  normalizeSha256,
  parseReleasePayload,
  parseSha256Sums,
  selectReleaseAsset,
  DesktopUpdater,
  type UpdateAsset,
} from '../src/updater.js';

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

describe('compareSemver', () => {
  it('orders numeric segments', () => {
    expect(compareSemver('1.0.0', '1.0.1')).toBeLessThan(0);
    expect(compareSemver('2.0.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareSemver('1.2.3', '1.2.3')).toBe(0);
  });

  it('ignores a leading v and treats short versions as zero-padded', () => {
    expect(compareSemver('v2.3.0', '2.3.0')).toBe(0);
    expect(compareSemver('1.2', '1.2.0')).toBe(0);
    expect(compareSemver('1.2', '1.2.1')).toBeLessThan(0);
  });

  it('sorts a prerelease before its release', () => {
    // A release candidate must not be offered over the stable build.
    expect(compareSemver('2.3.0-rc.1', '2.3.0')).toBeLessThan(0);
    expect(compareSemver('2.3.0', '2.3.0-rc.1')).toBeGreaterThan(0);
    expect(compareSemver('2.3.0-rc.1', '2.3.0-rc.2')).toBeLessThan(0);
  });
});

describe('detectInstallKind', () => {
  it('detects a portable build via the portable env vars', () => {
    expect(detectInstallKind({ PORTABLE_EXECUTABLE_FILE: 'C:/app/StreamForge.exe' })).toBe('portable');
    expect(detectInstallKind({ PORTABLE_EXECUTABLE_DIR: 'C:/app' })).toBe('portable');
  });

  it('defaults to nsis', () => {
    expect(detectInstallKind({})).toBe('nsis');
    expect(detectInstallKind({ PORTABLE_EXECUTABLE_FILE: '   ' })).toBe('nsis');
  });
});

describe('isAllowedUpdateUrl', () => {
  it('accepts https on the allow-listed GitHub hosts', () => {
    expect(isAllowedUpdateUrl('https://api.github.com/repos/x/y/releases/latest')).toBe(true);
    expect(isAllowedUpdateUrl('https://objects.githubusercontent.com/a/b')).toBe(true);
    expect(isAllowedUpdateUrl('https://github.com/x/y/releases/download/v1/f.exe')).toBe(true);
  });

  it('rejects plain http, foreign hosts and unsupported schemes', () => {
    expect(isAllowedUpdateUrl('http://api.github.com/x')).toBe(false);
    expect(isAllowedUpdateUrl('https://evil.example/x')).toBe(false);
    expect(isAllowedUpdateUrl('ftp://github.com/x')).toBe(false);
    expect(isAllowedUpdateUrl('not a url')).toBe(false);
  });

  it('rejects embedded credentials', () => {
    expect(isAllowedUpdateUrl('https://user:pass@github.com/x')).toBe(false);
  });

  it('only allows loopback when explicitly opted in for tests', () => {
    expect(isAllowedUpdateUrl('http://127.0.0.1:8080/x')).toBe(false);
    expect(isAllowedUpdateUrl('http://127.0.0.1:8080/x', true)).toBe(true);
    expect(isAllowedUpdateUrl('http://localhost:8080/x', true)).toBe(true);
  });
});

describe('selectReleaseAsset', () => {
  const assets: UpdateAsset[] = [
    { name: 'StreamForge-Setup-2.2.0-x64.exe', url: 'u1', sizeBytes: 10, sha256: null },
    { name: 'StreamForge-2.2.0-x64-portable.exe', url: 'u2', sizeBytes: 11, sha256: null },
    { name: 'SHA256SUMS.txt', url: 'u3', sizeBytes: 12, sha256: null },
  ];

  it('picks the installer for an nsis build', () => {
    expect(selectReleaseAsset(assets, 'nsis')?.name).toBe('StreamForge-Setup-2.2.0-x64.exe');
  });

  it('picks the portable exe for a portable build', () => {
    expect(selectReleaseAsset(assets, 'portable')?.name).toBe('StreamForge-2.2.0-x64-portable.exe');
  });

  it('returns null when no matching artifact exists', () => {
    expect(selectReleaseAsset([assets[2]!], 'nsis')).toBeNull();
  });
});

describe('parseSha256Sums', () => {
  it('parses hex + name lines, including the binary-mode asterisk', () => {
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    const text = [
      '# comment',
      `${hashA}  StreamForge-Setup-2.2.0-x64.exe`,
      `${hashB} *StreamForge-2.2.0-x64-portable.exe`,
      'garbage line',
    ].join('\n');
    const map = parseSha256Sums(text);
    expect(map.get('StreamForge-Setup-2.2.0-x64.exe')).toBe(hashA);
    expect(map.get('StreamForge-2.2.0-x64-portable.exe')).toBe(hashB);
    expect(map.size).toBe(2);
  });
});

describe('normalizeSha256', () => {
  it('accepts a bare hex digest and the sha256: prefix', () => {
    const hex = 'c'.repeat(64);
    expect(normalizeSha256(hex)).toBe(hex);
    expect(normalizeSha256(`sha256:${hex.toUpperCase()}`)).toBe(hex);
  });

  it('rejects non-strings and malformed digests', () => {
    expect(normalizeSha256(undefined)).toBeNull();
    expect(normalizeSha256('too short')).toBeNull();
    expect(normalizeSha256(123)).toBeNull();
  });
});

describe('parseReleasePayload', () => {
  const base = {
    tag_name: 'v2.3.0',
    name: 'StreamForge 2.3.0',
    body: 'notes',
    html_url: 'https://github.com/x/y/releases/tag/v2.3.0',
    published_at: '2026-01-01T00:00:00Z',
    draft: false,
    prerelease: false,
    assets: [{ name: 'a.exe', browser_download_url: 'https://github.com/a.exe', size: 5, digest: `sha256:${'d'.repeat(64)}` }],
  };

  it('maps a published release and strips the tag v prefix', () => {
    const release = parseReleasePayload(base);
    expect(release?.version).toBe('2.3.0');
    expect(release?.assets).toHaveLength(1);
    expect(release?.assets[0]?.sha256).toBe('d'.repeat(64));
  });

  it('rejects drafts, prereleases and payloads without a tag', () => {
    expect(parseReleasePayload({ ...base, draft: true })).toBeNull();
    expect(parseReleasePayload({ ...base, prerelease: true })).toBeNull();
    expect(parseReleasePayload({ ...base, tag_name: '' })).toBeNull();
    expect(parseReleasePayload({ ...base, assets: 'nope' })).toBeNull();
    expect(parseReleasePayload(null)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Integration over a local HTTP server                                       */
/* -------------------------------------------------------------------------- */

interface Scenario {
  release: unknown;
  checksums: string;
  download: Buffer;
}

describe('DesktopUpdater (loopback HTTP)', () => {
  let server: Server;
  let base: string;
  let scenario: Scenario;
  let updatesDir: string;

  const goodBuffer = Buffer.from('StreamForge installer payload v2.2.0');
  const goodHash = createHash('sha256').update(goodBuffer).digest('hex');

  const buildRelease = (version: string): unknown => ({
    tag_name: `v${version}`,
    name: `StreamForge ${version}`,
    body: `Release notes for ${version}`,
    html_url: `https://github.com/Asheblog/m3u8-recorder-studio/releases/tag/v${version}`,
    published_at: '2026-02-01T00:00:00Z',
    draft: false,
    prerelease: false,
    assets: [
      {
        name: `StreamForge-Setup-${version}-x64.exe`,
        browser_download_url: `${base}/download/StreamForge-Setup-${version}-x64.exe`,
        size: goodBuffer.length,
      },
      { name: 'SHA256SUMS.txt', browser_download_url: `${base}/SHA256SUMS.txt` },
    ],
  });

  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = request.url ?? '';
      if (url === '/release') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(scenario.release));
        return;
      }
      if (url === '/SHA256SUMS.txt') {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end(scenario.checksums);
        return;
      }
      if (url.startsWith('/download/')) {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(scenario.download.length),
        });
        response.end(scenario.download);
        return;
      }
      response.writeHead(404);
      response.end('nope');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    updatesDir = mkdtempSync(path.join(os.tmpdir(), 'sf-updater-'));
    scenario = {
      release: buildRelease('2.2.0'),
      checksums: `${goodHash}  StreamForge-Setup-2.2.0-x64.exe\n`,
      download: goodBuffer,
    };
  });

  afterEach(() => {
    rmSync(updatesDir, { recursive: true, force: true });
  });

  const makeUpdater = (
    overrides: Partial<ConstructorParameters<typeof DesktopUpdater>[0]> = {},
  ): DesktopUpdater =>
    new DesktopUpdater({
      currentVersion: '2.1.0',
      installKind: 'nsis',
      updatesDir,
      releaseApiUrl: `${base}/release`,
      allowLoopbackForTests: true,
      quitApp: () => {},
      revealInstaller: vi.fn(),
      progressIntervalMs: 10,
      ...overrides,
    });

  it('reports up-to-date when the release is not newer', async () => {
    scenario.release = buildRelease('2.0.0');
    scenario.checksums = `${goodHash}  StreamForge-Setup-2.0.0-x64.exe\n`;
    const updater = makeUpdater({ currentVersion: '2.1.0' });

    const state = await updater.checkForUpdates();
    expect(state.status).toBe('up-to-date');
    expect(state.latestVersion).toBe('2.0.0');
    expect(state.downloadedPath).toBeNull();
  });

  it('reports available and resolves the expected SHA-256 from SHA256SUMS.txt', async () => {
    const updater = makeUpdater();
    const state = await updater.checkForUpdates();
    expect(state.status).toBe('available');
    expect(state.latestVersion).toBe('2.2.0');
    expect(state.assetName).toBe('StreamForge-Setup-2.2.0-x64.exe');
    expect(state.totalBytes).toBe(goodBuffer.length);
  });

  it('downloads, verifies the SHA-256 and lands the installer at the final path', async () => {
    const updater = makeUpdater();
    await updater.checkForUpdates();
    const state = await updater.downloadUpdate();

    expect(state.status).toBe('downloaded');
    expect(state.percent).toBe(100);
    expect(state.downloadedPath?.endsWith('StreamForge-Setup-2.2.0-x64.exe')).toBe(true);
    expect(state.downloadedPath?.startsWith(path.resolve(updatesDir))).toBe(true);

    const written = readFileSync(state.downloadedPath!);
    expect(written.equals(goodBuffer)).toBe(true);
    // The temporary `.part` file must not linger after a successful rename.
    expect(existsSync(`${state.downloadedPath}.part`)).toBe(false);
  });

  it('discards a download whose SHA-256 does not match and reports an error', async () => {
    const updater = makeUpdater();
    await updater.checkForUpdates();

    // The server now serves different bytes than the checksum promises.
    scenario.download = Buffer.from('tampered payload');

    const state = await updater.downloadUpdate();
    expect(state.status).toBe('error');
    expect(state.error).toMatch(/SHA-256/i);
    expect(state.downloadedPath).toBeNull();

    const target = path.join(path.resolve(updatesDir), 'StreamForge-Setup-2.2.0-x64.exe');
    expect(existsSync(target)).toBe(false);
    expect(existsSync(`${target}.part`)).toBe(false);
  });

  it('launches the installer and quits the app on installUpdate', async () => {
    const launched: string[] = [];
    const quitApp = vi.fn();
    const updater = makeUpdater({
      launchInstaller: async (filePath: string) => {
        launched.push(filePath);
      },
      quitApp,
    });

    await updater.checkForUpdates();
    const downloaded = await updater.downloadUpdate();
    expect(downloaded.status).toBe('downloaded');

    await updater.installUpdate();
    expect(launched).toHaveLength(1);
    expect(launched[0]).toBe(downloaded.downloadedPath);
    expect(launched[0]?.toLowerCase().endsWith('.exe')).toBe(true);
    expect(quitApp).toHaveBeenCalledTimes(1);
  });

  it('waits for the installer to spawn before quitting the app', async () => {
    // The install must not quit until the new process is actually up: quitting
    // first would let the installer relaunch into a half-released single-instance
    // lock. This pins the await ordering across the NSIS path.
    const events: string[] = [];
    let finishSpawn!: () => void;
    const updater = makeUpdater({
      launchInstaller: () =>
        new Promise<void>((resolve) => {
          finishSpawn = () => {
            events.push('spawned');
            resolve();
          };
        }),
      quitApp: () => {
        events.push('quit');
      },
    });

    await updater.checkForUpdates();
    const downloaded = await updater.downloadUpdate();
    expect(downloaded.status).toBe('downloaded');

    const installing = updater.installUpdate();
    await Promise.resolve();
    expect(events).toEqual([]);

    finishSpawn();
    await installing;
    expect(events).toEqual(['spawned', 'quit']);
  });

  it('portable: stages and reveals the new exe without relaunching this instance', async () => {
    // A portable build is a standalone .exe the user runs directly. Relaunching it
    // from inside the running instance races the single-instance lock (the new
    // portable starts while this one is still shutting down, sees the lock held,
    // and self-quits), leaving the app dead. So the portable path must NOT launch
    // the new exe or quit; it reveals the downloaded file and lets the user start
    // it once this instance is closed.
    scenario.release = {
      tag_name: 'v2.2.0',
      name: 'StreamForge 2.2.0',
      body: 'notes',
      html_url: 'https://github.com/Asheblog/m3u8-recorder-studio/releases/tag/v2.2.0',
      published_at: '2026-02-01T00:00:00Z',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: 'StreamForge-2.2.0-x64-portable.exe',
          browser_download_url: `${base}/download/StreamForge-2.2.0-x64-portable.exe`,
          size: goodBuffer.length,
        },
        { name: 'SHA256SUMS.txt', browser_download_url: `${base}/SHA256SUMS.txt` },
      ],
    };
    scenario.checksums = `${goodHash}  StreamForge-2.2.0-x64-portable.exe\n`;

    const portableDir = mkdtempSync(path.join(os.tmpdir(), 'sf-portable-'));
    const launched: string[] = [];
    const revealed: string[] = [];
    const quitApp = vi.fn();
    const updater = makeUpdater({
      installKind: 'portable',
      portableDir,
      launchInstaller: async (filePath: string) => {
        launched.push(filePath);
      },
      revealInstaller: (filePath) => {
        revealed.push(filePath);
      },
      quitApp,
    });

    try {
      await updater.checkForUpdates();
      const downloaded = await updater.downloadUpdate();
      expect(downloaded.status).toBe('downloaded');
      expect(downloaded.downloadedPath?.startsWith(path.resolve(portableDir))).toBe(true);

      await updater.installUpdate();
      expect(launched).toHaveLength(0);
      expect(quitApp).not.toHaveBeenCalled();
      expect(revealed).toEqual([downloaded.downloadedPath]);
    } finally {
      rmSync(portableDir, { recursive: true, force: true });
    }
  });

  it('refuses to install before a download has completed', async () => {
    const updater = makeUpdater();
    await updater.checkForUpdates();
    await expect(updater.installUpdate()).rejects.toThrow(/No downloaded update/i);
  });

  it('surfaces an error when the release server returns 404', async () => {
    const updater = makeUpdater({ releaseApiUrl: `${base}/missing` });
    const state = await updater.checkForUpdates();
    expect(state.status).toBe('error');
    expect(state.error).toMatch(/404|No published release/i);
  });
});
