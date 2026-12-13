import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DownloadManager, type DownloadProgressEvent } from '../src/downloader.js';
import { defaultDesktopSettings, type DesktopSettings } from '../src/serverConfig.js';

/**
 * End-to-end downloader tests: a real local HTTP server streams real bytes, the
 * manager writes a real file to a temp "archive" directory, and the renderer-side
 * progress events are captured.
 */

const PAYLOAD = Buffer.alloc(512 * 1024, 'S');

let server: Server;
let baseUrl = '';
let archiveDir = '';
let events: DownloadProgressEvent[] = [];

function makeManager(overrides: Partial<DesktopSettings> = {}): DownloadManager {
  return new DownloadManager({
    getSettings: () => ({ ...defaultDesktopSettings(), downloadDir: archiveDir, ...overrides }),
    emitProgress: (event) => {
      events.push(event);
    },
    progressIntervalMs: 0,
  });
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/file/ok') {
      response.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': String(PAYLOAD.length),
      });
      response.end(PAYLOAD);
      return;
    }

    if (url.pathname === '/file/ticket') {
      // Requires the single-use ticket to be present.
      if (url.searchParams.get('ticket') !== 'good-ticket') {
        response.writeHead(403, { 'content-type': 'application/json' });
        response.end('{"error":"invalid ticket"}');
        return;
      }
      response.writeHead(200, { 'content-length': String(PAYLOAD.length) });
      response.end(PAYLOAD);
      return;
    }

    if (url.pathname === '/file/redirect') {
      response.writeHead(302, { location: '/file/ok' });
      response.end();
      return;
    }

    if (url.pathname === '/file/slow') {
      response.writeHead(200, { 'content-length': String(PAYLOAD.length) });
      // Trickle so the test can cancel mid-flight.
      let sent = 0;
      const timer = setInterval(() => {
        if (sent >= PAYLOAD.length) {
          clearInterval(timer);
          response.end();
          return;
        }
        response.write(PAYLOAD.subarray(sent, sent + 4096));
        sent += 4096;
      }, 10);
      request.on('close', () => clearInterval(timer));
      return;
    }

    if (url.pathname === '/file/missing') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"gone"}');
      return;
    }

    if (url.pathname === '/file/truncated') {
      response.writeHead(200, { 'content-length': String(PAYLOAD.length) });
      response.write(PAYLOAD.subarray(0, 1024));
      setTimeout(() => response.destroy(), 10);
      return;
    }

    response.writeHead(400);
    response.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  archiveDir = mkdtempSync(path.join(os.tmpdir(), 'streamforge-dl-'));
  events = [];
});

afterEach(() => {
  rmSync(archiveDir, { recursive: true, force: true });
});

describe('DownloadManager.download', () => {
  it('streams a file to disk and reports progress', async () => {
    const manager = makeManager();
    const result = await manager.download({
      url: `${baseUrl}/file/ok`,
      fileName: 'episode-01.mp4',
    });

    expect(result.fileName).toBe('episode-01.mp4');
    expect(result.savedPath).toBe(path.join(archiveDir, 'episode-01.mp4'));
    expect(result.sizeBytes).toBe(PAYLOAD.length);
    expect(existsSync(result.savedPath)).toBe(true);
    expect(readFileSync(result.savedPath).length).toBe(PAYLOAD.length);

    const finished = events.filter((event) => event.done);
    expect(finished).toHaveLength(1);
    expect(finished[0]?.error).toBeNull();
    expect(finished[0]?.savedPath).toBe(result.savedPath);
    expect(finished[0]?.percent).toBe(100);
    expect(events.some((event) => !event.done && event.receivedBytes > 0)).toBe(true);
  });

  it('sends the single-use ticket and refuses without it', async () => {
    const manager = makeManager();

    await expect(
      manager.download({ url: `${baseUrl}/file/ticket`, fileName: 'a.mp4' }),
    ).rejects.toThrow(/ticket is invalid or has expired/i);

    const result = await manager.download({
      url: `${baseUrl}/file/ticket`,
      fileName: 'a.mp4',
      ticket: 'good-ticket',
    });
    expect(result.sizeBytes).toBe(PAYLOAD.length);
  });

  it('follows a redirect to the real file', async () => {
    const manager = makeManager();
    const result = await manager.download({ url: `${baseUrl}/file/redirect`, fileName: 'b.mp4' });
    expect(result.sizeBytes).toBe(PAYLOAD.length);
  });

  it('sanitizes a traversal file name into the archive directory', async () => {
    const manager = makeManager();
    const result = await manager.download({
      url: `${baseUrl}/file/ok`,
      fileName: '../../../../Windows/System32/evil.mp4',
    });

    expect(result.savedPath).toBe(path.join(archiveDir, 'evil.mp4'));
    expect(path.dirname(result.savedPath)).toBe(archiveDir);
  });

  it('does not overwrite an existing file', async () => {
    const manager = makeManager();
    const first = await manager.download({ url: `${baseUrl}/file/ok`, fileName: 'dup.mp4' });
    const second = await manager.download({ url: `${baseUrl}/file/ok`, fileName: 'dup.mp4' });

    expect(second.savedPath).not.toBe(first.savedPath);
    expect(second.fileName).toBe('dup (1).mp4');
  });

  it('uses the exact native Save As path after the user confirms replacing it', async () => {
    const manager = makeManager();
    const chosen = path.join(archiveDir, '片段..重命名 (1).mp4');
    writeFileSync(chosen, 'old recording');
    writeFileSync(chosen + '.part', 'unrelated file');
    const result = await manager.download({
      url: `${baseUrl}/file/ok`,
      fileName: path.basename(chosen),
    }, chosen);

    expect(result.savedPath).toBe(chosen);
    expect(readFileSync(chosen)).toEqual(PAYLOAD);
    expect(readFileSync(chosen + '.part', 'utf8')).toBe('unrelated file');
  });

  it('keeps concurrent downloads of the same name apart', async () => {
    const manager = makeManager();
    const [first, second] = await Promise.all([
      manager.download({ url: `${baseUrl}/file/ok`, fileName: 'same.mp4' }),
      manager.download({ url: `${baseUrl}/file/ok`, fileName: 'same.mp4' }),
    ]);

    expect(first.savedPath).not.toBe(second.savedPath);
    expect(readFileSync(first.savedPath).length).toBe(PAYLOAD.length);
    expect(readFileSync(second.savedPath).length).toBe(PAYLOAD.length);
    expect(readdirSync(archiveDir).filter((name) => name.endsWith('.part'))).toEqual([]);
  });

  it('fails cleanly on a 404 and leaves no partial file', async () => {
    const manager = makeManager();
    await expect(
      manager.download({ url: `${baseUrl}/file/missing`, fileName: 'c.mp4' }),
    ).rejects.toThrow(/no longer exists/i);

    const leftovers = readdirSync(archiveDir);
    expect(leftovers.filter((name) => name.startsWith('c.mp4'))).toEqual([]);

    const last = events[events.length - 1];
    expect(last?.error).toBeTruthy();
  });

  it('rejects a transfer that ends before Content-Length', async () => {
    const manager = makeManager();
    await expect(
      manager.download({ url: `${baseUrl}/file/truncated`, fileName: 'short.mp4' }),
    ).rejects.toThrow(/incomplete|truncated/i);

    expect(readdirSync(archiveDir).filter((name) => name.startsWith('short.mp4'))).toEqual([]);
    expect(manager.listActive()).toHaveLength(0);
  });

  it('rejects a non-http protocol', async () => {
    const manager = makeManager();
    await expect(
      manager.download({ url: 'file:///etc/passwd', fileName: 'x' }),
    ).rejects.toThrow(/unsupported download protocol/i);
  });

  it('cancels an in-flight download and removes the .part file', async () => {
    const manager = makeManager();
    const promise = manager.download({ url: `${baseUrl}/file/slow`, fileName: 'slow.mp4' });

    // Wait for the first progress frame, then cancel.
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    const active = manager.listActive();
    expect(active).toHaveLength(1);
    expect(manager.cancel(active[0]!.id)).toBe(true);

    await expect(promise).rejects.toThrow(/cancelled/i);

    const leftovers = readdirSync(archiveDir).filter((name) => name.startsWith('slow.mp4'));
    expect(leftovers).toEqual([]);
    expect(manager.listActive()).toHaveLength(0);
  });

  it('returns false when cancelling an unknown id', () => {
    expect(makeManager().cancel('nope')).toBe(false);
  });

  it('honours a per-download saveDir override inside the sandbox', async () => {
    const nested = path.join(archiveDir, 'shows', '2026');
    const manager = makeManager();
    const result = await manager.download({
      url: `${baseUrl}/file/ok`,
      fileName: 'nested.mp4',
      saveDir: nested,
    });

    expect(result.savedPath).toBe(path.join(nested, 'nested.mp4'));
    expect(existsSync(result.savedPath)).toBe(true);
  });
});
