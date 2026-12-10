/**
 * `AppShell` — the responsive frame every authenticated page renders inside.
 *
 * Three layouts from one component tree, switching purely with CSS breakpoints
 * so no JS media query can disagree with the stylesheet:
 *
 *   ≥ 1024px   228px sidebar + content            (`--sidebar-width`)
 *   < 768px    slim top bar + 4-tab bottom bar    (safe-area aware)
 *   768-1023   sidebar, narrower content gutters
 *
 * When `window.streamForgeDesktop` is present the custom Windows titlebar is
 * rendered above everything and the content area starts below it.
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { LogOut, Server, ShieldCheck } from 'lucide-react';

import { cn } from '@/lib/utils';
import { isDesktop } from '@/lib/desktopBridge';
import { useAuthStore } from '@/stores/authStore';
import { useUiStore } from '@/stores/uiStore';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Overlay';

import { DesktopTitlebar } from './DesktopTitlebar';
import { MobileTabBar, MobileTopBar, mobileOverflowItems } from './MobileNav';
import { Sidebar } from './Sidebar';
import { ServerDrawer } from './ServerDrawer';
import { NAV_ITEMS } from './navItems';

export interface AppShellProps {
  children: ReactNode;
}

/** Resolve the page title for the mobile top bar from the current route. */
function usePageTitle(): string {
  const location = useLocation();
  return useMemo(() => {
    const match = NAV_ITEMS.find((item) =>
      item.to === '/' ? location.pathname === '/' : location.pathname.startsWith(item.to),
    );
    return match?.label ?? 'StreamForge';
  }, [location.pathname]);
}

export function AppShell({ children }: AppShellProps): React.JSX.Element {
  const navigate = useNavigate();
  const desktop = isDesktop();
  const title = usePageTitle();

  const user = useAuthStore((state) => state.user);
  const isAdmin = useAuthStore((state) => state.isAdmin());
  const logout = useAuthStore((state) => state.logout);

  const setServerDrawerOpen = useUiStore((state) => state.setServerDrawerOpen);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // A route change must never leave the mobile sheet or drawer open.
  const location = useLocation();
  useEffect(() => {
    setMobileMenuOpen(false);
    setServerDrawerOpen(false);
  }, [location.pathname, setServerDrawerOpen]);

  const handleLogout = async (): Promise<void> => {
    await logout();
    navigate('/login', { replace: true });
  };

  const openServers = (): void => setServerDrawerOpen(true);

  return (
    <div className="flex h-full flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {desktop ? <DesktopTitlebar onOpenServerDrawer={openServers} /> : null}

      <div className="flex min-h-0 flex-1">
        {/* Desktop sidebar -------------------------------------------- */}
        <div className="hidden md:block">
          <Sidebar onOpenServers={openServers} onLogout={() => void handleLogout()} />
        </div>

        {/* Content column -------------------------------------------- */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Mobile top bar */}
          <div className="md:hidden">
            <MobileTopBar title={title} onOpenMenu={() => setMobileMenuOpen(true)} />
          </div>

          <main
            id="main-content"
            className={cn(
              'min-h-0 flex-1 overflow-y-auto overflow-x-hidden',
              // Bottom padding clears the fixed mobile tab bar.
              'pb-[calc(var(--mobile-tabbar-height)+env(safe-area-inset-bottom))] md:pb-0',
            )}
          >
            {children}
          </main>
        </div>
      </div>

      {/* Mobile bottom tabs ----------------------------------------- */}
      <MobileTabBar isAdmin={isAdmin} />

      {/* Mobile overflow sheet -------------------------------------- */}
      <Drawer
        open={mobileMenuOpen}
        onClose={() => setMobileMenuOpen(false)}
        side="right"
        width={300}
        title="更多"
        description={user?.username ?? undefined}
      >
        <div className="flex flex-col gap-4">
          {mobileOverflowItems(isAdmin).length > 0 ? (
            <div>
              <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
                管理
              </p>
              <ul className="flex flex-col gap-1">
                {mobileOverflowItems(isAdmin).map((item) => {
                  const Icon = item.icon;
                  return (
                    <li key={item.to}>
                      <button
                        type="button"
                        onClick={() => {
                          navigate(item.to);
                          setMobileMenuOpen(false);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-2 text-left text-[13px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--status-neutral-soft)] hover:text-[var(--text-primary)]"
                      >
                        <Icon size={15} />
                        <span className="flex-1">{item.label}</span>
                        <ShieldCheck size={12} className="text-[var(--text-muted)]" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          <div>
            <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
              账户
            </p>
            <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
              <p className="text-[12px] font-medium text-[var(--text-primary)]">{user?.username ?? '未登录'}</p>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                {isAdmin ? '管理员' : (user?.groupName ?? '普通用户')}
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Button
              variant="secondary"
              block
              icon={<Server size={13} />}
              onClick={() => {
                setMobileMenuOpen(false);
                openServers();
              }}
            >
              服务器与设置
            </Button>
            <Button
              variant="ghost"
              block
              icon={<LogOut size={13} />}
              onClick={() => void handleLogout()}
              className="text-[var(--status-recording)] hover:bg-[var(--status-recording-soft)]"
            >
              退出登录
            </Button>
          </div>
        </div>
      </Drawer>

      <ServerDrawer />
    </div>
  );
}
