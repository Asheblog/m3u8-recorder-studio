/**
 * `MobileNav` — the `< 768px` shell: a slim top bar plus a fixed 4-tab bottom
 * bar with safe-area padding for iOS/Android.
 *
 * The top bar keeps only what matters on a phone: brand, current page title,
 * the theme toggle and a "more" button that opens the same drawer/dialogs the
 * desktop sidebar reaches (server settings, admin, logout).
 */

import { NavLink } from 'react-router-dom';
import { MoreHorizontal } from 'lucide-react';

import { cn } from '@/lib/utils';
import { mobileNavItemsFor, navItemsFor } from './navItems';
import { ThemeToggle } from '@/components/ThemeToggle';

export interface MobileTopBarProps {
  title: string;
  onOpenMenu: () => void;
}

export function MobileTopBar({ title, onOpenMenu }: MobileTopBarProps): React.JSX.Element {
  return (
    <header
      className={cn(
        'flex h-[var(--mobile-topbar-height)] shrink-0 items-center gap-2 px-3',
        'border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]',
      )}
      style={{ paddingTop: 'env(safe-area-inset-top)', zIndex: 'var(--z-sticky)' }}
    >
      <span
        className="grid h-7 w-7 shrink-0 place-items-center rounded-[9px]"
        style={{ background: 'var(--accent-gradient)' }}
        aria-hidden
      >
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 text-white" fill="none">
          <path d="M12 3.5 21 20H3L12 3.5Z" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
          <circle cx="12" cy="15" r="2.1" fill="currentColor" />
        </svg>
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold leading-tight text-[var(--text-primary)]">
          {title}
        </p>
      </div>
      <ThemeToggle variant="icon" />
      <button
        type="button"
        onClick={onOpenMenu}
        aria-label="更多选项"
        className="grid h-8 w-8 shrink-0 place-items-center rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
      >
        <MoreHorizontal size={16} />
      </button>
    </header>
  );
}

export interface MobileTabBarProps {
  isAdmin: boolean;
}

export function MobileTabBar({ isAdmin }: MobileTabBarProps): React.JSX.Element {
  const items = mobileNavItemsFor(isAdmin);

  return (
    <nav
      aria-label="主导航"
      className={cn(
        'fixed inset-x-0 bottom-0 flex items-stretch border-t border-[var(--border-subtle)]',
        'bg-[var(--bg-surface)]/95 backdrop-blur-md md:hidden',
      )}
      style={{
        height: 'calc(var(--mobile-tabbar-height) + env(safe-area-inset-bottom))',
        paddingBottom: 'env(safe-area-inset-bottom)',
        zIndex: 'var(--z-sticky)',
      }}
    >
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.to === '/'}
            className={({ isActive }) =>
              cn(
                'relative flex flex-1 flex-col items-center justify-center gap-[3px] transition-colors',
                isActive ? 'text-[var(--accent-primary)]' : 'text-[var(--text-muted)] active:text-[var(--text-secondary)]',
              )
            }
          >
            {({ isActive }) => (
              <>
                {isActive ? (
                  <span
                    className="absolute top-0 h-[2px] w-8 rounded-full bg-[var(--accent-primary)]"
                    aria-hidden
                  />
                ) : null}
                <Icon size={19} aria-hidden />
                <span className="text-[10px] font-medium leading-none">{item.shortLabel}</span>
              </>
            )}
          </NavLink>
        );
      })}
    </nav>
  );
}

/** Admin entry that does not fit in the 4-tab bar; lives in the mobile menu. */
export function mobileOverflowItems(isAdmin: boolean) {
  return navItemsFor(isAdmin).filter((item) => item.mobile !== true);
}
