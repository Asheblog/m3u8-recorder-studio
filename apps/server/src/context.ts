import type { Env } from './config/env.js';
import type { DbHandle } from './db/client.js';
import type { RecorderManager } from './engine/recorderManager.js';
import type { ScheduleManager } from './services/scheduler.js';
import type { AuditService } from './services/audit.js';
import type { SettingsService } from './services/settings.js';
import type { IptvHealthChecker } from './services/iptvHealthChecker.js';
import type { StorageService } from './services/storage.js';
import type { TicketService } from './services/tickets.js';
import type { AuthenticatedUser } from './security/rbac.js';
import type { TokenService } from './security/jwt.js';
import type { SsrfProxy } from './security/ssrfProxy.js';
import type { WsHub } from './ws/hub.js';

/**
 * Dependency container handed to every route plugin.
 *
 * An explicit object (rather than module-level singletons) keeps the server
 * testable: integration tests build a full context against a temp SQLite file and
 * a fake recorder binary.
 */
export interface AppContext {
  readonly env: Env;
  readonly dbh: DbHandle;
  readonly tokens: TokenService;
  readonly settings: SettingsService;
  readonly storage: StorageService;
  readonly audit: AuditService;
  readonly tickets: TicketService;
  readonly recorder: RecorderManager;
  /** 定时录制 scheduler; started by the process entry point, stopped on shutdown. */
  readonly scheduler: ScheduleManager;
  /**
   * Batch IPTV availability sweeps ("验证直播源可用情况并排除不可用的").
   *
   * Lives in the context so the IPTV routes and the shutdown hook share one
   * instance — a check holds open sockets and must be aborted on close.
   */
  readonly iptvHealthChecker: IptvHealthChecker;
  /**
   * Loopback egress filter every recording child process is forced through.
   *
   * `null` only when the proxy could not be started (its port is unavailable), in
   * which case recordings are still gated by the API-level SSRF checks but the
   * child-process isolation is degraded — a condition that is logged loudly.
   */
  readonly ssrfProxy: SsrfProxy | null;
  readonly hub: WsHub;
  readonly log: (message: string) => void;
  /** `HH:MM:SS`-style helpers shared by routes. */
  readonly version: string;
  /** Re-read an account row (used by the WS/image-proxy token fallback path). */
  readonly rbacLoadUser: (userId: string) => AuthenticatedUser | null;
}
