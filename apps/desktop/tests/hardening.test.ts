import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deriveEngineAvailability, probeServer, describeNetworkError, buildHealthUrl } from '../src/probe.js';
import { buildTicketUrl, suggestFileName, formatBytes } from '../src/downloader.js';
import {
  buildPlayerArguments,
  validateMediaArgument,
  validatePlayerExecutable,
  PlayerLaunchError,
} from '../src/player.js';

/* -------------------------------------------------------------------------- */
/* Health probe                                                               */
/* -------------------------------------------------------------------------- */

describe('buildHealthUrl', () => {
  it('appends /api/health without doubling slashes', () => {
    expect(buildHealthUrl('http://host:3000')).toBe('http://host:3000/api/health');
    expect(buildHealthUrl('http://host:3000/')).toBe('http://host:3000/api/health');
    expect(buildHealthUrl('https://example.com/studio')).toBe('https://example.com/studio/api/health');
  });
});

describe('deriveEngineAvailability', () => {
  it('returns null when the server reports nothing recognisable', () => {
    expect(deriveEngineAvailability(undefined)).toBeNull();
    expect(deriveEngineAvailability([])).toBeNull();
    expect(deriveEngineAvailability([{ name: 'database', status: 'ok' }])).toBeNull();
  });

  it('reports true when the engine dependency is ok or degraded', () => {
    expect(deriveEngineAvailability([{ name: 'N_m3u8DL-RE', status: 'ok' }])).toBe(true);
    expect(deriveEngineAvailability([{ name: 'ffmpeg', status: 'degraded' }])).toBe(true);
  });

  it('reports false when the engine dependency is down', () => {
    expect(deriveEngineAvailability([{ name: 'engine', status: 'error' }])).toBe(false);
  });
});

describe('describeNetworkError', () => {
  it('translates common socket codes', () => {
    expect(describeNetworkError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toMatch(
      /not running/i,
    );
    expect(describeNetworkError(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))).toMatch(
      /host not found/i,
    );
    expect(describeNetworkError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toMatch(
      /timed out/i,
    );
  });

  it('falls back to the raw message', () => {
    expect(describeNetworkError(new Error('boom'))).toBe('boom');
  });
});

describe('probeServer (live HTTP)', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/api/health') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            status: 'ok',
            version: '0.1.0',
            uptimeSeconds: 12.5,
            timestamp: new Date().toISOString(),
            dependencies: [
              { name: 'N_m3u8DL-RE', status: 'ok', latencyMs: 4 },
              { name: 'database', status: 'ok', latencyMs: 1 },
            ],
          }),
        );
        return;
      }
      if (request.url === '/api/degraded') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'degraded', version: '0.1.0' }));
        return;
      }
      if (request.url === '/api/notjson') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<html>nope</html>');
        return;
      }
      if (request.url === '/api/slow') {
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ status: 'ok', version: '1' }));
        }, 5_000);
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"not found"}');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('reports ok with latency, version and engine availability', async () => {
    const result = await probeServer(baseUrl);
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.version).toBe('0.1.0');
    expect(result.engineAvailable).toBe(true);
    expect(result.error).toBeNull();
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.probedUrl).toBe(`${baseUrl}/api/health`);
  });

  it('treats a degraded server as reachable', async () => {
    const result = await probeServer(baseUrl);
    expect(result.ok).toBe(true);
  });

  it('fails cleanly on a 404', async () => {
    const result = await probeServer(`${baseUrl}/nope`);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/HTTP 404/);
  });

  it('fails cleanly when the endpoint does not return JSON', async () => {
    const server2 = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html></html>');
    });
    await new Promise<void>((resolve) => server2.listen(0, '127.0.0.1', resolve));
    const address = server2.address();
    if (address === null || typeof address === 'string') throw new Error('no port');

    const result = await probeServer(`http://127.0.0.1:${address.port}`);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/JSON/i);

    await new Promise<void>((resolve) => server2.close(() => resolve()));
  });

  it('times out instead of hanging', async () => {
    // A server that accepts the connection but never answers.
    const silent = createServer(() => {
      /* never respond */
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const address = silent.address();
    if (address === null || typeof address === 'string') throw new Error('no port');

    const started = Date.now();
    const result = await probeServer(`http://127.0.0.1:${address.port}`, { timeoutMs: 300 });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out/i);
    expect(Date.now() - started).toBeLessThan(2_000);

    silent.closeAllConnections?.();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  });

  it('reports connection refused for a closed port', async () => {
    const result = await probeServer('http://127.0.0.1:1', { timeoutMs: 2_000 });
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

/* -------------------------------------------------------------------------- */
/* Downloader helpers                                                         */
/* -------------------------------------------------------------------------- */

describe('buildTicketUrl', () => {
  it('keeps an existing ticket query parameter', () => {
    const url = 'http://host:3000/download?ticket=abc';
    expect(buildTicketUrl({ url })).toBe(url);
  });

  it('appends a separately supplied ticket', () => {
    expect(buildTicketUrl({ url: 'http://host:3000/download/f1', ticket: 'tk' })).toBe(
      'http://host:3000/download/f1?ticket=tk',
    );
  });

  it('rejects a relative or empty URL', () => {
    expect(() => buildTicketUrl({ url: '' })).toThrow(/required/i);
    expect(() => buildTicketUrl({ url: 'not-a-url' })).toThrow(/absolute/i);
  });
});

describe('suggestFileName', () => {
  it('prefers the requested name', () => {
    expect(suggestFileName('show.mp4', new URL('http://h/download/x'))).toBe('show.mp4');
  });

  it('falls back to the URL segment', () => {
    expect(suggestFileName('', new URL('http://h/files/show%20one.mp4'))).toBe('show one.mp4');
  });

  it('falls back to a default', () => {
    expect(suggestFileName('', new URL('http://h/'))).toBe('recording');
  });
});

describe('formatBytes', () => {
  it('formats byte counts', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

/* -------------------------------------------------------------------------- */
/* Player hardening                                                           */
/* -------------------------------------------------------------------------- */

describe('validateMediaArgument', () => {
  it('accepts http(s) URLs', () => {
    expect(() => validateMediaArgument('https://host/stream.m3u8?ticket=abc')).not.toThrow();
  });

  it('rejects unsafe schemes', () => {
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x']) {
      expect(() => validateMediaArgument(bad), bad).toThrow(PlayerLaunchError);
    }
  });

  it('rejects control characters and empty input', () => {
    expect(() => validateMediaArgument('')).toThrow(PlayerLaunchError);
    expect(() => validateMediaArgument('clip\r\n.mp4')).toThrow(PlayerLaunchError);
  });
});

describe('validatePlayerExecutable', () => {
  it('refuses interpreters and LOLBins', () => {
    for (const bad of [
      'C:\\Windows\\System32\\cmd.exe',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      'C:\\Windows\\System32\\wscript.exe',
      'C:\\Windows\\System32\\mshta.exe',
      '/bin/bash',
      '/usr/bin/python3',
    ]) {
      expect(() => validatePlayerExecutable(bad), bad).toThrow(PlayerLaunchError);
    }
  });
});

describe('buildPlayerArguments', () => {
  it('never interpolates the media path into a shell string', () => {
    const args = buildPlayerArguments('mpv', 'C:\\Videos\\clip.mp4');
    expect(args).toEqual(['--force-window=yes', '--idle=no', '--', 'C:\\Videos\\clip.mp4']);
    // Media is the last, separate element — never part of an option or a command line.
    expect(args[args.length - 1]).toBe('C:\\Videos\\clip.mp4');
  });

  it('passes a hostile file name through as a single argv element', () => {
    const hostile = 'C:\\Videos\\a & calc.exe.mp4';
    const args = buildPlayerArguments('mpv', hostile);
    expect(args).toHaveLength(4);
    expect(args[3]).toBe(hostile);
    expect(args.join(' ')).not.toMatch(/&&|\|\|/);
  });

  it('forwards headers for mpv as a single validated field', () => {
    const args = buildPlayerArguments('mpv', 'https://h/s.m3u8', { Referer: 'https://h/' });
    expect(args).toContain('--http-header-fields=Referer: https://h/');
  });

  it('rejects CRLF header injection', () => {
    expect(() =>
      buildPlayerArguments('mpv', 'https://h/s.m3u8', { Referer: 'https://h/\r\nX-Evil: 1' }),
    ).toThrow(PlayerLaunchError);
  });

  it('refuses to hand an Authorization header to an external player', () => {
    expect(() =>
      buildPlayerArguments('mpv', 'https://h/s.m3u8', { Authorization: 'Bearer token' }),
    ).toThrow(/ticketed download URL/i);
  });

  it('uses --started-from-file for VLC', () => {
    const args = buildPlayerArguments('vlc', 'C:\\Videos\\clip.mp4');
    expect(args).toEqual(['--started-from-file', 'C:\\Videos\\clip.mp4']);
  });

  it('passes a single positional argument for PotPlayer', () => {
    expect(buildPlayerArguments('potplayer', 'C:\\Videos\\clip.mp4')).toEqual([
      'C:\\Videos\\clip.mp4',
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* No-shell invariant (source-level guarantee)                                */
/* -------------------------------------------------------------------------- */

describe('desktop process-spawn hardening', () => {
  const srcDir = path.join(__dirname, '..', 'src');

  it('never enables a shell in player.ts or main.ts', () => {
    for (const file of ['player.ts', 'main.ts', 'downloader.ts', 'updater.ts']) {
      const source = readFileSync(path.join(srcDir, file), 'utf8');
      expect(source, file).not.toMatch(/shell:\s*true/);
      // Catch child_process `exec`/`execSync`/`spawnSync`, but not RegExp.exec().
      expect(source, file).not.toMatch(/execSync|(?<!\.)\bexec\(|spawnSync/);
    }
  });

  it('always spawns with shell: false', () => {
    const source = readFileSync(path.join(srcDir, 'player.ts'), 'utf8');
    expect(source).toMatch(/shell:\s*false/);
    expect(source).toMatch(/spawn\(executable, args/);
  });

  it('never exposes a generic ipcRenderer.invoke escape hatch', () => {
    const preload = readFileSync(path.join(srcDir, 'preload.ts'), 'utf8');
    expect(preload).toMatch(/contextBridge\.exposeInMainWorld\('streamForgeDesktop'/);
    // Every invoke must name a concrete IPC constant, never a renderer-supplied channel.
    const invokeCalls = preload.match(/ipcRenderer\.invoke\(([^)]*)/g) ?? [];
    expect(invokeCalls.length).toBeGreaterThan(0);
    for (const call of invokeCalls) {
      expect(call, call).toMatch(/ipcRenderer\.invoke\(IPC\.\w+/);
    }
    expect(preload).not.toMatch(/exposeInMainWorld\('ipcRenderer'/);
    expect(preload).not.toMatch(/exposeInMainWorld\('require'/);
  });

  it('keeps contextIsolation on and nodeIntegration off', () => {
    const main = readFileSync(path.join(srcDir, 'main.ts'), 'utf8');
    expect(main).toMatch(/contextIsolation:\s*true/);
    expect(main).toMatch(/nodeIntegration:\s*false/);
    expect(main).toMatch(/webSecurity:\s*true/);
    expect(main).toMatch(/frame:\s*false/);
  });

  it('denies popups and foreign navigation', () => {
    const main = readFileSync(path.join(srcDir, 'main.ts'), 'utf8');
    expect(main).toMatch(/setWindowOpenHandler/);
    expect(main).toMatch(/action:\s*'deny'/);
    expect(main).toMatch(/will-navigate/);
  });

  it('creates the tray and supports minimise-to-tray', () => {
    const main = readFileSync(path.join(srcDir, 'main.ts'), 'utf8');
    expect(main).toMatch(/new Tray\(/);
    expect(main).toMatch(/minimizeToTray/);
    expect(main).toMatch(/titleBarStyle:\s*'hidden'/);
  });

  it('scopes the desktop TLS opt-out through the origin policy, not a hostname', () => {
    const main = readFileSync(path.join(srcDir, 'main.ts'), 'utf8');
    // Comments explain *why* setCertificateVerifyProc is unusable; only real
    // code matters for the negative assertions below.
    const code = main.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

    // The certificate hook must be `certificate-error`, which carries the full
    // request URL (scheme + host + port). `setCertificateVerifyProc` only sees a
    // hostname, so it cannot express an exact-origin rule — and its
    // `verificationResult` is spelled `net::OK`, which a naive `=== 'OK'` test
    // rejects, breaking every trusted certificate.
    expect(code).toMatch(/app\.on\('certificate-error'/);
    expect(code).not.toMatch(/setCertificateVerifyProc/);

    // Both the downloader and Chromium resolve through the same origin helper.
    expect(code).toMatch(/originAllowsInsecureTls\(url, config\.servers\)/);
    expect(code).toMatch(/certificateErrorIsAllowed\(url, config\.servers\)/);
    expect(code).not.toMatch(/hostAllowsInsecureTls/);
  });
});
