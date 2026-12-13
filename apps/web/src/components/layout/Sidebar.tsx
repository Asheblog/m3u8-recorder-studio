/**
 * `Sidebar` — the 228px desktop navigation rail.
 *
 * Structure (Figma "StreamForge Desktop / Sidebar"):
 *   ┌ brand
 *   ├ workspace switcher (server name in desktop mode)
 *   ├ nav items
 *   ├ (spacer)
 *   ├ storage quota footer  ← `StorageBar`, live from `/api/auth/quota`
 *   └ user card  (avatar, name, role, menu)
 */

import { NavLink } from 'react-router-dom';
import { useState } from 'react';
import { HardDrive, KeyRound, LogOut, Settings, UserRound } from 'lucide-react';

import { cn, formatBytes } from '@/lib/utils';
import { useAuthStore } from '@/stores/authStore';
import { StorageBar } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { useWsConnection } from '@/hooks/useWsConnection';
import { useQuery } from '@tanstack/react-query';
import { authApi } from '@/lib/api';
import { queryKeys } from '@/lib/queryClient';

import { navItemsFor } from './navItems';
import { ChangePasswordDialog } from './ChangePasswordDialog';

export interface SidebarProps {
  /** Opens the server drawer (desktop) / settings (web). */
  onOpenServers: () => void;
  onLogout: () => void;
}

/** `GET /api/auth/quota` → drives the footer bar. */
export function useQuota() {
  return useQuery({
    queryKey: queryKeys.auth.quota,
    queryFn: () => authApi.quota(),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });
}

function Brand({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2.5 rounded-[var(--radius-md)] px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--status-neutral-soft)]"
      title="返回工作台"
    >
      <span
        className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] shadow-[var(--shadow-sm)]"
        style={{ background: 'var(--accent-gradient)' }}
        aria-hidden
      >
        <svg viewBox="0 0 24 24" className="h-4 w-4 text-white" fill="none">
          <path d="M12 3.5 21 20H3L12 3.5Z" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
          <circle cx="12" cy="15" r="2.1" fill="currentColor" />
        </svg>
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[13px] font-semibold leading-tight tracking-[-0.01em] text-[var(--text-primary)]">
          StreamForge
        </span>
        <span className="block truncate text-[10px] font-medium uppercase tracking-[0.1em] text-[var(--text-muted)]">
          Studio
        </span>
      </span>
    </button>
  );
}

export function Sidebar({ onOpenServers, onLogout }: SidebarProps): React.JSX.Element {
  const user = useAuthStore((state) => state.user);
  const isAdmin = useAuthStore((state) => state.isAdmin());
  const items = navItemsFor(isAdmin);
  const quota = useQuota();
  const connection = useWsConnection();
  const [passwordOpen, setPasswordOpen] = useState(false);

  const usedBytes = quota.data?.usedBytes ?? user?.storageUsedBytes ?? 0;
  const quotaBytes = quota.data?.quotaBytes ?? user?.storageQuotaBytes ?? null;
  const isUnlimited = quota.data?.unlimited === true || quotaBytes === null;

  const usedRatio = quotaBytes !== null && quotaBytes > 0 ? usedBytes / quotaBytes : null;
  const quotaTone =
    usedRatio === null ? 'accent' : usedRatio >= 0.95 ? 'recording' : usedRatio >= 0.8 ? 'warning' : 'accent';

  return (
    <aside
      className={cn(
        'flex h-full w-[var(--sidebar-width)] shrink-0 flex-col',
        'border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]',
      )}
    >
      {/* Brand ------------------------------------------------------- */}
      <div className="px-3 pb-1 pt-3">
        <Brand onClick={onOpenServers} />
      </div>

      {/* Nav --------------------------------------------------------- */}
      <nav className="flex-1 overflow-y-auto px-2.5 py-2" aria-label="主导航">
        <ul className="flex flex-col gap-0.5">
          {items.map((item) => {
            const Icon = item.icon;
            return (
              <li key={item.to}>
                <NavLink
                  to={item.to}
                  end={item.to === '/'}
                  className={({ isActive }) =>
                    cn(
                      'group relative flex items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-[7px]',
                      'text-[13px] transition-colors duration-[var(--duration-fast)]',
                      isActive
                        ? 'bg-[var(--accent-primary-soft)] font-medium text-[var(--accent-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--status-neutral-soft)] hover:text-[var(--text-primary)]',
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      {isActive ? (
                        <span
                          className="absolute left-0 top-1/2 h-4 w-[2px] -translate-y-1/2 rounded-full bg-[var(--accent-primary)]"
                          aria-hidden
                        />
                      ) : null}
                      <Icon size={15} className="shrink-0" aria-hidden />
                      <span className="truncate">{item.label}</span>
                    </>
                  )}
                </NavLink>
              </li>
            );
          })}
        </ul>
      </nav>

      {/* Storage footer --------------------------------------------- */}
      <div className="border-t border-[var(--border-subtle)] px-3 py-2.5">
        <div className="mb-1.5 flex items-center gap-1.5">
          <HardDrive size={12} className="text-[var(--text-muted)]" aria-hidden />
          <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
            个人存储
          </span>
        </div>

        {quota.isPending ? (
          <div className="h-2 w-full animate-pulse rounded-full bg-[var(--status-neutral-soft)]" />
        ) : (
          <StorageBar
            usedBytes={usedBytes}
            quotaBytes={isUnlimited ? null : quotaBytes}
            usedLabel={formatBytes(usedBytes)}
            quotaLabel={isUnlimited ? '不限配额' : `共 ${formatBytes(quotaBytes ?? 0)}`}
            size={5}
          />
        )}

        <div className="mt-1.5 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
          <span
            className="inline-flex items-center gap-1"
            title={connection.isOnline ? '实时连接正常' : '实时连接已断开，正在重连'}
          >
            <span
              className={cn(
                'h-1.5 w-1.5 rounded-full',
                connection.isOnline ? 'sf-recording-dot' : '',
              )}
              style={{
                backgroundColor: connection.isOnline
                  ? 'var(--status-success)'
                  : connection.status === 'reconnecting'
                    ? 'var(--status-warning)'
                    : 'var(--status-recording)',
              }}
              aria-hidden
            />
            {connection.isOnline ? '实时同步' : '正在重连'}
          </span>
          {quotaTone !== 'accent' ? (
            <span className="text-[var(--status-warning)]">
              {usedRatio !== null ? `${Math.round(Math.min(1, usedRatio) * 100)}% 已用` : ''}
            </span>
          ) : null}
        </div>
      </div>

      {/* User card -------------------------------------------------- */}
      <div className="border-t border-[var(--border-subtle)] p-2.5">
        <div className="flex items-center gap-2 rounded-[var(--radius-md)] p-1.5 transition-colors hover:bg-[var(--status-neutral-soft)]">
          <span
            className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[11px] font-semibold uppercase text-[var(--accent-primary)]"
            aria-hidden
          >
            {user?.username.slice(0, 2) ?? <UserRound size={13} />}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12px] font-medium leading-tight text-[var(--text-primary)]">
              {user?.username ?? '未登录'}
            </p>
            <p className="truncate text-[10px] leading-tight text-[var(--text-muted)]">
              {isAdmin ? '管理员' : (user?.groupName ?? '普通用户')}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            aria-label="服务器与设置"
            title="服务器与设置"
            onClick={onOpenServers}
            className="!h-6 !w-6 !px-0"
          >
            <Settings size={13} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label="修改密码"
            title="修改密码"
            onClick={() => setPasswordOpen(true)}
            className="!h-6 !w-6 !px-0"
          >
            <KeyRound size={13} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label="退出登录"
            title="退出登录"
            onClick={onLogout}
            className="!h-6 !w-6 !px-0 hover:text-[var(--status-recording)]"
          >
            <LogOut size={13} />
          </Button>
        </div>
      </div>

      <ChangePasswordDialog open={passwordOpen} onClose={() => setPasswordOpen(false)} />
    </aside>
  );
}
