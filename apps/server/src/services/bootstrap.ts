import bcrypt from 'bcryptjs';

import type { DbHandle } from '../db/client.js';
import {
  groupIptvAccess,
  iptvSources,
  taskPresets,
  userGroups,
  users,
} from '../db/schema.js';
import { generateStrongPassword, newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import type { Env } from '../config/env.js';
import type { SettingsService } from './settings.js';

/**
 * First-boot provisioning.
 *
 * On an empty `users` table we create:
 * - the two default groups (`默认管理组` unlimited, `标准用户组` 20 GiB / 2 tasks),
 * - the initial administrator account,
 * - the built-in task presets.
 *
 * The admin password is **never** a hard-coded `admin123`. If
 * `INITIAL_ADMIN_PASSWORD` is not provided we generate a 16-character
 * high-entropy password and print it once inside a loud box; the operator copies
 * it and changes it after logging in.
 */

const BCRYPT_ROUNDS = 12;

export interface BootstrapResult {
  readonly created: boolean;
  readonly adminUsername: string | null;
  readonly generatedPassword: string | null;
  readonly groups: readonly string[];
  readonly presetsCreated: number;
}

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  try {
    return await bcrypt.compare(plain, hash);
  } catch {
    return false;
  }
}

/** The unmissable console banner carrying a freshly generated admin password. */
export function renderAdminPasswordBanner(username: string, password: string): string {
  const line = '╔' + '═'.repeat(74) + '╗';
  const bottom = '╚' + '═'.repeat(74) + '╝';
  const row = (text: string): string => {
    const padded = text.padEnd(74, ' ');
    return `║${padded}║`;
  };
  return [
    '',
    line,
    row('  FIRST BOOT — INITIAL ADMINISTRATOR ACCOUNT CREATED'),
    row(''),
    row(`  Username : ${username}`),
    row(`  Password : ${password}`),
    row(''),
    row('  This password is shown ONLY ONCE and is not stored in plaintext.'),
    row('  Write it down now, sign in, and change it from the admin panel.'),
    row('  Prefer your own password? Set INITIAL_ADMIN_PASSWORD and recreate'),
    row('  the container before first start.'),
    bottom,
    '',
  ].join('\n');
}

/** Built-in presets every user can start from. */
const SYSTEM_PRESETS: ReadonlyArray<{
  name: string;
  description: string;
  nameTemplate: string;
  options: Record<string, unknown>;
  sortOrder: number;
}> = [
  {
    name: '标准录制',
    description: '默认参数，8 线程下载，MP4 封装',
    nameTemplate: '{title}',
    options: { threadCount: 8, downloadRetryCount: 3, muxFormat: 'mp4', autoSelect: true },
    sortOrder: 0,
  },
  {
    name: '直播实时合并',
    description: '直播流边下边合成，适合长时间录制',
    nameTemplate: '{title}-{date}',
    options: {
      threadCount: 4,
      muxFormat: 'mp4',
      liveRealTimeMerge: true,
      liveKeepSegments: false,
      liveRecordLimit: '04:00:00',
      autoSelect: true,
    },
    sortOrder: 10,
  },
  {
    name: '低带宽 (限速 2M)',
    description: '限速 2MB/s，2 线程，优先 720p 及以下清晰度',
    nameTemplate: '{title}',
    options: {
      threadCount: 2,
      maxSpeed: '2M',
      downloadRetryCount: 5,
      muxFormat: 'mp4',
      autoSelect: true,
      // A bandwidth-capped preset that still records a 4K variant defeats its own
      // purpose, so the quality policy caps the resolution as well.
      qualityPolicy: 'max_720p',
    },
    sortOrder: 20,
  },
  {
    name: '原始 TS 直出',
    description: '不封装，直接二进制合并为 .ts，速度快',
    nameTemplate: '{title}',
    options: { threadCount: 16, muxFormat: 'ts', autoSelect: true },
    sortOrder: 30,
  },
];

/**
 * Built-in IPTV subscriptions shipped with the application.
 *
 * Every entry was verified to answer with a valid `#EXTM3U` playlist, to stay
 * well below the 8 MB import ceiling and to parse into a non-trivial channel
 * list. They are global (`userId: null`) so they are visible to every user the
 * admin grants IPTV access to.
 */
export const DEFAULT_IPTV_SOURCES: ReadonlyArray<{
  name: string;
  description: string;
  url: string;
}> = [
  {
    name: 'vbskycn IPv4',
    description: '国内 IPv4 直播源，频道精简、连通率高',
    url: 'https://live.zbds.top/tv/iptv4.m3u',
  },
  {
    name: 'Guovin IPTV',
    description: 'Guovin/iptv-api 每日自动更新结果，频道数量大',
    url: 'https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/result.m3u',
  },
  {
    name: 'suxuang IPv4',
    description: 'suxuang/myIPTV IPv4 列表，央视与卫视覆盖完整',
    url: 'https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv4.m3u',
  },
  {
    name: 'iptv-org 中文 (CN)',
    description: 'iptv-org 官方按国家归档的中国频道列表',
    url: 'https://iptv-org.github.io/iptv/countries/cn.m3u',
  },
  {
    name: 'iptv-org 华语 (zho)',
    description: 'iptv-org 官方按语言归档的华语频道列表',
    url: 'https://iptv-org.github.io/iptv/languages/zho.m3u',
  },
];

/**
 * Insert any missing built-in IPTV source (idempotent by URL).
 *
 * `onlyWhenEmpty` keeps first-boot provisioning from touching an existing
 * installation that deliberately removed the defaults.
 */
export function ensureDefaultIptvSources(
  dbh: DbHandle,
  log?: (message: string) => void,
  opts: { onlyWhenEmpty?: boolean } = {},
): { added: number; sources: Array<typeof iptvSources.$inferSelect> } {
  const existing = dbh.db.select().from(iptvSources).all();
  if (opts.onlyWhenEmpty === true && existing.length > 0) {
    return { added: 0, sources: existing };
  }

  const knownUrls = new Set(existing.map((row) => row.url).filter((url): url is string => !!url));
  let added = 0;
  for (const source of DEFAULT_IPTV_SOURCES) {
    if (knownUrls.has(source.url)) continue;
    const createdAt = nowIso();
    dbh.db
      .insert(iptvSources)
      .values({
        id: newId(),
        userId: null,
        name: source.name,
        description: source.description,
        type: 'm3u',
        url: source.url,
        username: null,
        password: null,
        customProxy: null,
        channelCount: 0,
        isEnabled: true,
        // Refresh every 6 hours: these upstreams publish new lists daily.
        syncIntervalMinutes: 360,
        syncStatus: 'idle',
        lastSyncedAt: null,
        lastSyncError: null,
        createdAt,
        updatedAt: createdAt,
      })
      .run();
    knownUrls.add(source.url);
    added += 1;
  }

  if (added > 0) log?.(`[bootstrap] seeded ${added} default IPTV source(s)`);
  return { added, sources: dbh.db.select().from(iptvSources).all() };
}

/** Create the default groups + admin + presets when the DB is empty. */
export async function bootstrapFirstRun(
  dbh: DbHandle,
  env: Env,
  settings: SettingsService,
  log: (message: string) => void,
): Promise<BootstrapResult> {
  settings.ensureRow();

  const existingUsers = dbh.sqlite.prepare('SELECT COUNT(*) AS count FROM users').get() as
    | { count: number }
    | undefined;
  const userCount = Number(existingUsers?.count ?? 0);

  let groupsCreated: string[] = [];
  const groupIds = ensureDefaultGroups(dbh, settings.get().defaultMaxConcurrentTasks, log);
  groupsCreated = Object.keys(groupIds);

  const presetsCreated = ensureSystemPresets(dbh, log);

  if (userCount > 0) {
    return {
      created: false,
      adminUsername: null,
      generatedPassword: null,
      groups: groupsCreated,
      presetsCreated,
    };
  }

  // ---- initial administrator ------------------------------------------------
  const username = env.initialAdminUsername;
  const password = env.initialAdminPassword ?? generateStrongPassword(16);
  const passwordHash = await hashPassword(password);
  const adminGroupId = groupIds['默认管理组'] ?? null;
  const createdAt = nowIso();

  dbh.db
    .insert(users)
    .values({
      id: newId(),
      username,
      passwordHash,
      role: 'admin',
      status: 'approved',
      email: null,
      groupId: adminGroupId,
      storageQuotaBytes: 0,
      storageUsedBytes: 0,
      isActive: true,
      lastLoginAt: null,
      createdAt,
      updatedAt: createdAt,
    })
    .run();

  if (env.initialAdminPassword === null) {
    // The banner goes straight to stdout: it must survive `LOG_LEVEL=silent` and a
    // logger that buffers, because it is the only copy of the password.
    console.log(renderAdminPasswordBanner(username, password));
  } else {
    log(`[bootstrap] initial administrator "${username}" created with INITIAL_ADMIN_PASSWORD`);
  }

  // Ship the verified public subscriptions on a brand-new installation. Tests
  // keep a clean DB so assertions about "no sources yet" stay valid, and the
  // admin API can seed an existing deployment on demand.
  if (!env.isTest) {
    ensureDefaultIptvSources(dbh, log, { onlyWhenEmpty: true });
  }

  return {
    created: true,
    adminUsername: username,
    generatedPassword: env.initialAdminPassword === null ? password : null,
    groups: groupsCreated,
    presetsCreated,
  };
}

/** Idempotently create the two default groups; returns `name -> id`. */
export function ensureDefaultGroups(
  dbh: DbHandle,
  defaultMaxConcurrentTasks: number,
  log: (message: string) => void,
): Record<string, string> {
  const definitions: ReadonlyArray<{
    name: string;
    description: string;
    storageQuotaBytes: number;
    maxConcurrentTasks: number;
    canUseIptv: boolean;
    canUseProxy: boolean;
    isDefault: boolean;
  }> = [
    {
      name: '默认管理组',
      description: '管理组：不限存储空间，10 个并行任务，可使用 IPTV 与代理',
      storageQuotaBytes: 0,
      maxConcurrentTasks: 10,
      canUseIptv: true,
      canUseProxy: true,
      isDefault: true,
    },
    {
      name: '标准用户组',
      description: '标准用户：20 GiB 存储空间，2 个并行任务',
      storageQuotaBytes: 20 * 1024 * 1024 * 1024,
      maxConcurrentTasks: Math.min(64, Math.max(1, defaultMaxConcurrentTasks)),
      canUseIptv: false,
      canUseProxy: false,
      isDefault: false,
    },
  ];

  const ids: Record<string, string> = {};
  for (const definition of definitions) {
    const existing = dbh.db.select().from(userGroups).all().find((row) => row.name === definition.name);
    if (existing) {
      ids[definition.name] = existing.id;
      continue;
    }
    const id = newId();
    const createdAt = nowIso();
    dbh.db
      .insert(userGroups)
      .values({
        id,
        name: definition.name,
        description: definition.description,
        storageQuotaBytes: definition.storageQuotaBytes,
        maxConcurrentTasks: definition.maxConcurrentTasks,
        defaultSpeedLimitKbps: null,
        canUseIptv: definition.canUseIptv,
        canUseProxy: definition.canUseProxy,
        isDefault: definition.isDefault,
        createdAt,
        updatedAt: createdAt,
      })
      .run();
    // Every group gets an access row so the admin UI always has something to edit.
    dbh.db
      .insert(groupIptvAccess)
      .values({
        groupId: id,
        allowAllSources: definition.canUseIptv,
        sourceIdsJson: '[]',
        speedLimitKbps: null,
        createdAt,
        updatedAt: createdAt,
      })
      .run();
    ids[definition.name] = id;
    log(`[bootstrap] created default group "${definition.name}"`);
  }
  return ids;
}

/** Seed read-only system presets (idempotent by name). */
export function ensureSystemPresets(dbh: DbHandle, log: (message: string) => void): number {
  const existing = dbh.sqlite
    .prepare(`SELECT name FROM task_presets WHERE is_system = 1`)
    .all() as Array<{ name: string }>;
  const existingNames = new Set(existing.map((row) => row.name));

  let created = 0;
  for (const preset of SYSTEM_PRESETS) {
    if (existingNames.has(preset.name)) continue;
    const createdAt = nowIso();
    dbh.db
      .insert(taskPresets)
      .values({
        id: newId(),
        userId: null,
        isSystem: true,
        name: preset.name,
        description: preset.description,
        nameTemplate: preset.nameTemplate,
        optionsJson: JSON.stringify(preset.options),
        sortOrder: preset.sortOrder,
        createdAt,
        updatedAt: createdAt,
      })
      .run();
    created += 1;
  }
  if (created > 0) log(`[bootstrap] seeded ${created} system preset(s)`);
  return created;
}
