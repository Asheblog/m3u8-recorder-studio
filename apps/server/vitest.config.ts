import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    reporters: ['default'],
    // Integration tests boot a Fastify instance against a throwaway SQLite file.
    // They are hermetic (temp dirs under os.tmpdir()), so a single fork is enough
    // and avoids better-sqlite3 native-handle contention across workers.
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
