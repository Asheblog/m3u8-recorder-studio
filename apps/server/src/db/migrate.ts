import type { Database } from 'better-sqlite3';

/**
 * Versioned SQL migrations driven by `PRAGMA user_version`.
 *
 * Each entry in {@link MIGRATIONS} is applied exactly once, in order, inside a
 * transaction, and bumps `user_version` to `index + 1`. This keeps upgrades
 * linear and idempotent: a repeated boot on an up-to-date DB is a no-op.
 *
 * Rules:
 * - never edit or reorder a shipped migration, append a new one;
 * - every statement must be safe to run on an empty database;
 * - no `IF NOT EXISTS` crutches are needed because `user_version` gates execution
 *   (they are still used for defensive boot-time repair indexes).
 */

export interface Migration {
  /** Human readable label, logged once during the upgrade. */
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    name: '001-initial-schema',
    sql: /* sql */ `
      /* ------------------------------- user groups ------------------------------- */
      CREATE TABLE user_groups (
        id                       TEXT PRIMARY KEY,
        name                     TEXT NOT NULL,
        description              TEXT,
        storage_quota_bytes      INTEGER NOT NULL DEFAULT 0,
        max_concurrent_tasks     INTEGER NOT NULL DEFAULT 2,
        default_speed_limit_kbps INTEGER,
        can_use_iptv             INTEGER NOT NULL DEFAULT 0,
        can_use_proxy            INTEGER NOT NULL DEFAULT 0,
        is_default               INTEGER NOT NULL DEFAULT 0,
        created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      /* ---------------------------------- users ---------------------------------- */
      CREATE TABLE users (
        id                   TEXT PRIMARY KEY,
        username             TEXT NOT NULL,
        password_hash        TEXT NOT NULL,
        role                 TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
        status               TEXT NOT NULL DEFAULT 'pending'
                             CHECK (status IN ('pending','approved','rejected')),
        email                TEXT,
        group_id             TEXT REFERENCES user_groups(id) ON DELETE SET NULL,
        storage_quota_bytes  INTEGER NOT NULL DEFAULT 0,
        storage_used_bytes   INTEGER NOT NULL DEFAULT 0,
        is_active            INTEGER NOT NULL DEFAULT 1,
        last_login_at        TEXT,
        created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE UNIQUE INDEX users_username_unique ON users(username);
      CREATE INDEX users_group_idx  ON users(group_id);
      CREATE INDEX users_status_idx ON users(status);

      /* ------------------------------ refresh tokens ---------------------------- */
      /* Only the SHA-256 hash of a refresh JWT is stored; a DB leak cannot be
         replayed as a session. family_id groups one login lineage so that token
         reuse detection can revoke the whole chain. */
      CREATE TABLE refresh_tokens (
        id                TEXT PRIMARY KEY,
        user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash        TEXT NOT NULL,
        family_id         TEXT NOT NULL,
        revoked_at        TEXT,
        replaced_by_hash  TEXT,
        expires_at        TEXT NOT NULL,
        user_agent        TEXT,
        ip_address        TEXT,
        created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE UNIQUE INDEX refresh_tokens_hash_unique  ON refresh_tokens(token_hash);
      CREATE INDEX        refresh_tokens_user_idx     ON refresh_tokens(user_id);
      CREATE INDEX        refresh_tokens_family_idx   ON refresh_tokens(family_id);
      CREATE INDEX        refresh_tokens_expires_idx  ON refresh_tokens(expires_at);

      /* ---------------------------- group IPTV access --------------------------- */
      CREATE TABLE group_iptv_access (
        group_id           TEXT PRIMARY KEY REFERENCES user_groups(id) ON DELETE CASCADE,
        allow_all_sources  INTEGER NOT NULL DEFAULT 0,
        source_ids_json    TEXT NOT NULL DEFAULT '[]',
        speed_limit_kbps   INTEGER,
        created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      /* ----------------------------- task groups -------------------------------- */
      CREATE TABLE task_groups (
        id          TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        description TEXT,
        color       TEXT,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX        task_groups_user_idx       ON task_groups(user_id);
      CREATE UNIQUE INDEX task_groups_user_name_unique ON task_groups(user_id, name);

      /* --------------------------------- tasks ---------------------------------- */
      CREATE TABLE tasks (
        id                    TEXT PRIMARY KEY,
        user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        group_id              TEXT REFERENCES task_groups(id) ON DELETE SET NULL,
        url                   TEXT NOT NULL,
        title                 TEXT,
        status                TEXT NOT NULL DEFAULT 'queued'
                              CHECK (status IN ('queued','running','muxing','completed','failed','cancelled')),
        progress              INTEGER NOT NULL DEFAULT 0,
        speed_bytes_per_second INTEGER,
        downloaded_bytes      INTEGER NOT NULL DEFAULT 0,
        total_bytes           INTEGER,
        output_path           TEXT,
        file_name             TEXT,
        mux_format            TEXT NOT NULL DEFAULT 'mp4' CHECK (mux_format IN ('mp4','mkv','ts')),
        options_json          TEXT NOT NULL DEFAULT '{}',
        preset_id             TEXT,
        error_code            TEXT,
        error_message         TEXT,
        retry_count           INTEGER NOT NULL DEFAULT 0,
        priority              INTEGER NOT NULL DEFAULT 50,
        pid                   INTEGER,
        created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        started_at            TEXT,
        finished_at           TEXT
      );
      CREATE INDEX tasks_user_idx    ON tasks(user_id);
      CREATE INDEX tasks_status_idx  ON tasks(status);
      CREATE INDEX tasks_group_idx   ON tasks(group_id);
      CREATE INDEX tasks_created_idx ON tasks(created_at);

      /* ------------------------------- media files ------------------------------ */
      CREATE TABLE media_files (
        id              TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        task_id         TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        name            TEXT NOT NULL,
        relative_path   TEXT NOT NULL,
        size_bytes      INTEGER NOT NULL DEFAULT 0,
        mime_type       TEXT,
        extension       TEXT,
        duration_seconds INTEGER,
        checksum_sha256 TEXT,
        is_deleted      INTEGER NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX media_files_user_idx    ON media_files(user_id);
      CREATE INDEX media_files_task_idx    ON media_files(task_id);
      CREATE INDEX media_files_deleted_idx ON media_files(is_deleted);

      /* ----------------------------- download tickets --------------------------- */
      /* Short-lived (5 min) opaque tickets so a JWT never travels in a URL. Only the
         SHA-256 hash is stored. */
      CREATE TABLE download_tickets (
        ticket_hash TEXT PRIMARY KEY,
        file_id     TEXT NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at  TEXT NOT NULL,
        used_at     TEXT,
        created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX download_tickets_file_idx    ON download_tickets(file_id);
      CREATE INDEX download_tickets_user_idx    ON download_tickets(user_id);
      CREATE INDEX download_tickets_expires_idx ON download_tickets(expires_at);

      /* --------------------------------- IPTV ---------------------------------- */
      CREATE TABLE iptv_sources (
        id                    TEXT PRIMARY KEY,
        user_id               TEXT REFERENCES users(id) ON DELETE CASCADE,
        name                  TEXT NOT NULL,
        description           TEXT,
        type                  TEXT NOT NULL DEFAULT 'm3u' CHECK (type IN ('m3u','txt','xtream')),
        url                   TEXT,
        username              TEXT,
        password              TEXT,
        custom_proxy          TEXT,
        channel_count         INTEGER NOT NULL DEFAULT 0,
        is_enabled            INTEGER NOT NULL DEFAULT 1,
        sync_interval_minutes INTEGER NOT NULL DEFAULT 0,
        sync_status           TEXT NOT NULL DEFAULT 'idle'
                              CHECK (sync_status IN ('idle','syncing','success','failed')),
        last_synced_at        TEXT,
        last_sync_error       TEXT,
        created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX iptv_sources_user_idx ON iptv_sources(user_id);

      CREATE TABLE iptv_channels (
        id          TEXT PRIMARY KEY,
        source_id   TEXT NOT NULL REFERENCES iptv_sources(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        name        TEXT NOT NULL,
        url         TEXT NOT NULL,
        logo_url    TEXT,
        group_title TEXT,
        tvg_id      TEXT,
        category    TEXT,
        is_enabled  INTEGER NOT NULL DEFAULT 1,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX        iptv_channels_source_idx ON iptv_channels(source_id);
      CREATE INDEX        iptv_channels_name_idx   ON iptv_channels(name);
      CREATE UNIQUE INDEX iptv_channels_source_external_unique ON iptv_channels(source_id, external_id);

      /* ------------------------------ system settings --------------------------- */
      CREATE TABLE system_settings (
        id                            TEXT PRIMARY KEY,
        url_masking_enabled           INTEGER NOT NULL DEFAULT 1,
        global_speed_limit_kbps       INTEGER NOT NULL DEFAULT 0,
        download_speed_limit_kbps     INTEGER NOT NULL DEFAULT 0,
        default_max_concurrent_tasks  INTEGER NOT NULL DEFAULT 2,
        default_storage_quota_bytes   INTEGER NOT NULL DEFAULT 0,
        registration_requires_approval INTEGER NOT NULL DEFAULT 1,
        iptv_enabled                  INTEGER NOT NULL DEFAULT 0,
        iptv_allow_private_proxy      INTEGER NOT NULL DEFAULT 0,
        updated_at                    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      /* -------------------------------- audit logs ------------------------------ */
      CREATE TABLE audit_logs (
        id           TEXT PRIMARY KEY,
        user_id      TEXT REFERENCES users(id) ON DELETE SET NULL,
        username     TEXT,
        action       TEXT NOT NULL,
        target_type  TEXT,
        target_id    TEXT,
        details_json TEXT,
        ip_address   TEXT,
        user_agent   TEXT,
        success      INTEGER NOT NULL DEFAULT 1,
        created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX audit_logs_user_idx    ON audit_logs(user_id);
      CREATE INDEX audit_logs_action_idx  ON audit_logs(action);
      CREATE INDEX audit_logs_created_idx ON audit_logs(created_at);

      /* -------------------------------- task presets ---------------------------- */
      CREATE TABLE task_presets (
        id            TEXT PRIMARY KEY,
        user_id       TEXT REFERENCES users(id) ON DELETE CASCADE,
        is_system     INTEGER NOT NULL DEFAULT 0,
        name          TEXT NOT NULL,
        description   TEXT,
        name_template TEXT,
        options_json  TEXT NOT NULL DEFAULT '{}',
        sort_order    INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX task_presets_user_idx ON task_presets(user_id);
    `,
  },
  {
    name: '002-scheduled-recordings',
    sql: /* sql */ `
      /* --------------------------- scheduled recordings ------------------------- */
      CREATE TABLE scheduled_recordings (
        id                  TEXT PRIMARY KEY,
        user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name                TEXT NOT NULL,
        description         TEXT,
        url                 TEXT NOT NULL,
        channel_id          TEXT,
        schedule_type       TEXT NOT NULL
                            CHECK (schedule_type IN ('once','daily','weekly','cron')),
        run_at              TEXT,
        time_of_day         TEXT,
        days_of_week_json   TEXT,
        cron_expr           TEXT,
        timezone            TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        duration_seconds    INTEGER NOT NULL DEFAULT 3600,
        group_id            TEXT REFERENCES task_groups(id) ON DELETE SET NULL,
        preset_id           TEXT REFERENCES task_presets(id) ON DELETE SET NULL,
        options_json        TEXT NOT NULL DEFAULT '{}',
        is_enabled          INTEGER NOT NULL DEFAULT 1,
        next_run_at         TEXT,
        last_run_at         TEXT,
        last_task_id        TEXT,
        last_status         TEXT
                            CHECK (last_status IS NULL OR last_status IN ('queued','success','failed','skipped')),
        last_error          TEXT,
        created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX scheduled_recordings_user_idx ON scheduled_recordings(user_id);
      CREATE INDEX scheduled_recordings_due_idx
        ON scheduled_recordings(is_enabled, next_run_at);
    `,
  },
  {
    name: '003-task-live-detection',
    sql: 'ALTER TABLE tasks ADD COLUMN is_live INTEGER NOT NULL DEFAULT 0;',
  },
  {
    name: '004-iptv-channel-health',
    sql: /* sql */ `
      /* ------------------------- IPTV channel health ---------------------------- */
      /* Availability is a per-channel fact discovered by an explicit probe, so it
         lives next to the row instead of in a separate job table: the UI needs it
         on every channel card and the "exclude unavailable" pass is a plain
         UPDATE. The value 'unknown' keeps freshly imported channels neutral. */
      ALTER TABLE iptv_channels ADD COLUMN health_status TEXT NOT NULL DEFAULT 'unknown'
        CHECK (health_status IN ('unknown','online','offline'));
      ALTER TABLE iptv_channels ADD COLUMN latency_ms INTEGER;
      ALTER TABLE iptv_channels ADD COLUMN last_checked_at TEXT;
      ALTER TABLE iptv_channels ADD COLUMN last_check_error TEXT;

      /* Counting enabled/disabled channels per source is the hot path for the
         source list (channelCount + disabledChannelCount). */
      CREATE INDEX iptv_channels_source_enabled_idx ON iptv_channels(source_id, is_enabled);
    `,
  },
  {
    name: '005-iptv-channel-bitrate',
    sql: /* sql */ `
      /* ------------------------ IPTV channel bitrate ---------------------------- */
      /* Average stream bitrate in kbps. Populated opportunistically — from the HLS
         manifests already fetched during a health check, or from the preview
         player's own segment stats — so tracking it never costs extra traffic.
         NULL means "not known yet"; it is reset when the channel goes offline. */
      ALTER TABLE iptv_channels ADD COLUMN bitrate_kbps INTEGER;
    `,
  },
];

export interface MigrationResult {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly applied: readonly string[];
}

/**
 * Apply all pending migrations.
 *
 * @param db A `better-sqlite3` connection with `foreign_keys = ON` already set.
 */
export function runMigrations(db: Database): MigrationResult {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const fromVersion = Number(row?.user_version ?? 0);

  if (!Number.isInteger(fromVersion) || fromVersion < 0) {
    throw new Error(`Corrupt PRAGMA user_version: ${String(row?.user_version)}`);
  }
  if (fromVersion > MIGRATIONS.length) {
    throw new Error(
      `Database schema version ${fromVersion} is newer than this build supports ` +
        `(${MIGRATIONS.length}). Refusing to start to avoid data loss.`,
    );
  }

  const applied: string[] = [];
  for (let index = fromVersion; index < MIGRATIONS.length; index += 1) {
    const migration = MIGRATIONS[index];
    if (!migration) continue;
    // `better-sqlite3` forbids nested transactions inside `exec`, so the whole
    // migration body plus its version bump runs through one explicit transaction.
    const apply = db.transaction(() => {
      db.exec(migration.sql);
      // Interpolating a literal integer is safe (no parameter binding possible in
      // PRAGMA statements); `index + 1` is derived from array order only.
      db.exec(`PRAGMA user_version = ${index + 1};`);
    });
    apply();
    applied.push(migration.name);
  }

  const afterRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  return {
    fromVersion,
    toVersion: Number(afterRow?.user_version ?? MIGRATIONS.length),
    applied,
  };
}

/** Read the current schema version without modifying anything (used by tests). */
export function getSchemaVersion(db: Database): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}
