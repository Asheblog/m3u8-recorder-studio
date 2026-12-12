import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type TestHarness } from './helpers/harness.js';

/**
 * Static asset serving (SPA hosting).
 *
 * Regression guard for a production bug: the SPA fallback handler used to stream
 * files with `reply.send(fs.createReadStream(...))`, which sends **no
 * `Content-Type`**. Browsers then reject ES module scripts
 * ("Expected a JavaScript-or-Wasm module script ... MIME type of \"\"") and the
 * whole UI renders blank. Assets must be served through `@fastify/static`.
 */

const INDEX_HTML = '<!doctype html><html><head><title>StreamForge</title></head><body><div id="root"></div></body></html>';
const JS_BODY = 'console.log("streamforge app");\n';
const CSS_BODY = ':root{color-scheme:dark;}\n';
const SECRET_MP4 = 'binary-secret-download';
const OUTSIDE_BODY = 'outside-the-static-root';

describe('static asset serving', () => {
  let harness: TestHarness;
  let staticDir: string;
  let outsideDir: string;

  beforeAll(async () => {
    // A dedicated static root, plus a sibling dir that must never be reachable.
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-static-outside-'));
    staticDir = path.join(outsideDir, 'web-dist');
    fs.mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(staticDir, 'downloads'), { recursive: true });
    fs.writeFileSync(path.join(staticDir, 'index.html'), INDEX_HTML);
    fs.writeFileSync(path.join(staticDir, 'assets', 'app.js'), JS_BODY);
    fs.writeFileSync(path.join(staticDir, 'assets', 'app.css'), CSS_BODY);
    fs.writeFileSync(path.join(staticDir, '.env'), 'SECRET_SHOULD_NOT_LEAK=1\n');
    fs.writeFileSync(path.join(staticDir, 'downloads', 'secret.mp4'), SECRET_MP4);
    fs.writeFileSync(path.join(outsideDir, 'outside.txt'), OUTSIDE_BODY);

    harness = await createHarness({ env: { STATIC_DIR: staticDir } });
  });

  afterAll(async () => {
    await harness.close();
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('serves JS assets with a JavaScript Content-Type', async () => {
    const res = await harness.app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/javascript/i);
    expect(res.body).toBe(JS_BODY);
  });

  it('serves CSS assets with a text/css Content-Type', async () => {
    const res = await harness.app.inject({ method: 'GET', url: '/assets/app.css' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/css/i);
    expect(res.body).toBe(CSS_BODY);
  });

  it('supports HEAD on static assets with the correct Content-Type', async () => {
    const res = await harness.app.inject({ method: 'HEAD', url: '/assets/app.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/javascript/i);
    expect(res.headers['content-length']).toBe(String(Buffer.byteLength(JS_BODY)));
    expect(res.body).toBe('');
  });

  it('falls back to index.html (text/html) for unknown routes', async () => {
    for (const url of ['/', '/tasks/123']) {
      const res = await harness.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/html/i);
      expect(res.body).toBe(INDEX_HTML);
    }
  });

  it('returns a JSON 404 for unknown API routes instead of the SPA', async () => {
    const res = await harness.app.inject({ method: 'GET', url: '/api/nonexistent' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/json/i);
    expect(res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('never serves the storage (/downloads) tree, even via traversal', async () => {
    for (const url of ['/downloads/secret.mp4', '/sub/../downloads/secret.mp4']) {
      const res = await harness.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain(SECRET_MP4);
    }
  });

  it.each(['/downloads', '/downloads/', '/Downloads'])('returns 404 for the reserved route %s', async (url) => {
    const res = await harness.app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('never serves dotfiles from the static root', async () => {
    const res = await harness.app.inject({ method: 'GET', url: '/.env' });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('SECRET_SHOULD_NOT_LEAK');
  });

  it('does not return the SPA for a missing dotfile', async () => {
    const res = await harness.app.inject({ method: 'GET', url: '/.missing' });
    expect(res.statusCode).toBe(404);
  });

  it('never escapes the static root via traversal', async () => {
    for (const url of ['/../outside.txt', '/..%5Coutside.txt']) {
      const res = await harness.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(INDEX_HTML);
    }
  });
});
