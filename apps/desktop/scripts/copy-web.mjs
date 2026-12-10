/**
 * Copy the built web renderer (`apps/web/dist`) into the desktop app so
 * electron-builder can bundle it as `resources/web-dist`.
 *
 * The packaged app loads `resources/web-dist/index.html` over `file://`, which
 * is why the Vite build must use a relative `base: './'`.
 *
 * Exits 0 with a warning when the web build is missing (dev / CI typecheck
 * only), so `pnpm build` never fails just because the renderer was not built.
 *
 * @typedef {import('node:fs').Dirent} Dirent
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, '..');
const webDist = resolve(desktopRoot, '..', 'web', 'dist');
const target = resolve(desktopRoot, 'web-dist');

/**
 * Total size in bytes of a directory tree.
 *
 * @param {string} dir
 * @returns {number}
 */
function directorySize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    total += entry.isDirectory() ? directorySize(full) : statSync(full).size;
  }
  return total;
}

if (!existsSync(webDist)) {
  console.warn(
    `[copy:web] ${relative(desktopRoot, webDist)} does not exist — ` +
      'skipping the renderer bundle. Build apps/web first for a release build.',
  );
  process.exit(0);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
cpSync(webDist, target, { recursive: true, dereference: true });

if (!existsSync(join(target, 'index.html'))) {
  console.error(`[copy:web] ${relative(desktopRoot, webDist)} has no index.html — aborting.`);
  process.exit(1);
}

const megabytes = (directorySize(target) / (1024 * 1024)).toFixed(2);
console.log(`[copy:web] copied ${relative(desktopRoot, webDist)} -> web-dist (${megabytes} MB)`);
