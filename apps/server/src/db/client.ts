import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import * as schema from './schema.js';
import { getSchemaVersion, runMigrations } from './migrate.js';
import type { Env } from '../config/env.js';

/**
 * `better-sqlite3` singleton with Drizzle.
 *
 * Guarantees established here (all of them matter for a single-file SQLite
 * deployment behind Docker/1Panel):
 * - one connection per process, created eagerly so pragma failures are fatal;
 * - `journal_mode = WAL` for concurrent readers next to our one writer;
 * - `busy_timeout = 5000` so a brief writer collision retries instead of failing;
 * - `foreign_keys = ON` because SQLite defaults it **off** per connection;
 * - `synchronous = NORMAL` which is the recommended pairing with WAL.
 */

export interface DbHandle {
  readonly sqlite: DatabaseType;
  readonly db: BetterSQLite3Database<typeof schema>;
  readonly schemaVersion: number;
  close(): void;
}

const PRAGMAS: ReadonlyArray<readonly [string, string]> = [
  ['journal_mode', 'WAL'],
  ['busy_timeout', '5000'],
  ['foreign_keys', 'ON'],
  ['synchronous', 'NORMAL'],
  ['temp_store', 'MEMORY'],
];

let singleton: DbHandle | null = null;

export interface OpenDbOptions {
  /** Absolute path to the SQLite file, or `:memory:` for tests. */
  readonly file: string;
  /** Skip the migration run (tests that want to assert on an empty DB). */
  readonly skipMigrations?: boolean;
  /** Log sink for migration output. Defaults to a no-op. */
  readonly log?: (message: string) => void;
}

/** Open a connection, apply pragmas and run migrations. */
export function openDatabase(options: OpenDbOptions): DbHandle {
  const { file, skipMigrations = false, log = () => {} } = options;

  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  const sqlite = new Database(file);
  // `timeout` mirrors busy_timeout and additionally covers the native layer.
  sqlite.defaultSafeIntegers(false);

  for (const [pragma, value] of PRAGMAS) {
    sqlite.pragma(`${pragma} = ${value}`);
  }

  // Verify the critical pragmas actually took effect (a read-only or network
  // filesystem can silently refuse WAL, which would then surprise us in prod).
  const journalMode = String(sqlite.pragma('journal_mode', { simple: true }) ?? '').toLowerCase();
  if (file !== ':memory:' && journalMode !== 'wal') {
    log(`[db] WARNING: journal_mode is "${journalMode}" instead of "wal" (read-only or unsupported FS?)`);
  }
  const fkEnabled = Number(sqlite.pragma('foreign_keys', { simple: true }));
  if (fkEnabled !== 1) {
    throw new Error('FATAL: could not enable SQLite foreign_keys pragma');
  }

  if (!skipMigrations) {
    const result = runMigrations(sqlite);
    if (result.applied.length > 0) {
      log(
        `[db] schema migrated ${result.fromVersion} -> ${result.toVersion} ` +
          `(${result.applied.join(', ')})`,
      );
    }
  }

  const db = drizzle(sqlite, { schema });

  return {
    sqlite,
    db,
    schemaVersion: getSchemaVersion(sqlite),
    close(): void {
      try {
        // Fold the WAL back into the main file on a clean shutdown.
        sqlite.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        /* best effort */
      }
      sqlite.close();
    },
  };
}

/** Create (or return) the process-wide handle. */
export function initDatabase(env: Env, log?: (message: string) => void): DbHandle {
  if (singleton) return singleton;
  singleton = openDatabase({ file: env.databaseFile, log });
  return singleton;
}

/** Access the process-wide handle, throwing when the DB was never initialised. */
export function getDatabase(): DbHandle {
  if (!singleton) {
    throw new Error('Database not initialised: call initDatabase() during bootstrap');
  }
  return singleton;
}

/** Close and forget the singleton (graceful shutdown + test teardown). */
export function closeDatabase(): void {
  if (!singleton) return;
  singleton.close();
  singleton = null;
}
