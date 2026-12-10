import { eq } from 'drizzle-orm';
import type { SystemSettings, UpdateSystemSettings } from '@m3u8-studio/shared';
import { SystemSettingsSchema } from '@m3u8-studio/shared';

import type { DbHandle } from '../db/client.js';
import { systemSettings } from '../db/schema.js';
import { nowIso } from '../lib/time.js';

/**
 * System settings live in a single row (`id = 'default'`). They are cached in
 * memory because they are read on nearly every request (concurrency limits, speed
 * limits, registration policy) and written rarely.
 */

const ROW_ID = 'default';

export class SettingsService {
  private cache: SystemSettings | null = null;

  constructor(private readonly dbh: DbHandle) {}

  /** Create the singleton row when missing; safe to call on every boot. */
  ensureRow(): void {
    const existing = this.dbh.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.id, ROW_ID))
      .get();
    if (existing) return;
    this.dbh.db.insert(systemSettings).values({ id: ROW_ID, updatedAt: nowIso() }).run();
    this.cache = null;
  }

  get(): SystemSettings {
    if (this.cache) return this.cache;
    const row = this.dbh.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.id, ROW_ID))
      .get();
    if (!row) {
      this.ensureRow();
      return this.get();
    }
    const parsed = SystemSettingsSchema.parse({
      urlMaskingEnabled: row.urlMaskingEnabled,
      globalSpeedLimitKbps: Number(row.globalSpeedLimitKbps),
      downloadSpeedLimitKbps: Number(row.downloadSpeedLimitKbps),
      defaultMaxConcurrentTasks: Number(row.defaultMaxConcurrentTasks),
      defaultStorageQuotaBytes: Number(row.defaultStorageQuotaBytes),
      registrationRequiresApproval: row.registrationRequiresApproval,
      iptvEnabled: row.iptvEnabled,
      iptvAllowPrivateProxy: row.iptvAllowPrivateProxy,
    });
    this.cache = parsed;
    return parsed;
  }

  update(patch: UpdateSystemSettings): SystemSettings {
    const current = this.get();
    const next = SystemSettingsSchema.parse({ ...current, ...patch });

    this.dbh.db
      .update(systemSettings)
      .set({
        urlMaskingEnabled: next.urlMaskingEnabled,
        globalSpeedLimitKbps: next.globalSpeedLimitKbps,
        downloadSpeedLimitKbps: next.downloadSpeedLimitKbps,
        defaultMaxConcurrentTasks: next.defaultMaxConcurrentTasks,
        defaultStorageQuotaBytes: next.defaultStorageQuotaBytes,
        registrationRequiresApproval: next.registrationRequiresApproval,
        iptvEnabled: next.iptvEnabled,
        iptvAllowPrivateProxy: next.iptvAllowPrivateProxy,
        updatedAt: nowIso(),
      })
      .where(eq(systemSettings.id, ROW_ID))
      .run();

    this.cache = next;
    return next;
  }

  invalidate(): void {
    this.cache = null;
  }
}
