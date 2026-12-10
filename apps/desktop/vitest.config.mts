import { defineConfig } from 'vitest/config';

/**
 * Desktop unit tests.
 *
 * The tested modules (`serverConfig.ts`, `paths.ts`, `probe.ts`) are
 * Electron-free by design, so a plain Node environment is enough — no
 * `electron` binary, no display server, no Windows runner required.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    reporters: ['default'],
    testTimeout: 15_000,
  },
});
