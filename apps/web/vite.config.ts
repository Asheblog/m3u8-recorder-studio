import { fileURLToPath, URL } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * Electron loads the built bundle over `file://`, where the document origin is
 * opaque (`null`). Vite tags module scripts and preload links with
 * `crossorigin`, which turns those subresource fetches into CORS requests that a
 * `file://` response can never satisfy — the scripts are then blocked and the
 * window stays blank.
 *
 * Same-origin web hosting never needs the attribute (it only matters for
 * cross-origin CDN assets with SRI), so stripping it is safe in both modes.
 */
function stripCrossoriginForFileProtocol(): Plugin {
  return {
    name: 'streamforge:strip-crossorigin',
    enforce: 'post',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(/\s+crossorigin(=["'][^"']*["'])?/g, '');
    },
  };
}

/**
 * Vite config for the StreamForge Studio web console.
 *
 * - `base: './'` keeps every emitted asset URL relative so the exact same
 *   `dist/` bundle can be (a) served same-origin by the Fastify server,
 *   (b) loaded by the Electron desktop shell over `file://`, and (c) proxied
 *   from a reverse proxy under a sub-path.
 * - `/api` + `/ws` are proxied to the local server during `vite dev` so the
 *   browser stays on one origin (no CORS, no cookie/WS origin surprises).
 */
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), stripCrossoriginForFileProtocol()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        ws: true,
      },
    },
  },
  preview: {
    port: 4173,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: true,
    chunkSizeWarningLimit: 1200,
    modulePreload: {
      // The preload polyfill uses `document.createElement('link')` at runtime,
      // which is exactly the path that misbehaves under `file://`.
      polyfill: false,
    },
  },
});
