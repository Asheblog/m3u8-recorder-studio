/**
 * `ThemeToggle` — the 3-state theme pill.
 *
 * Left click flips dark ⇄ light (the common case, one click). Right click — or
 * the settings popover reached from the caret / a long press — exposes the
 * third state, **跟随系统** (`system`), plus a live readout of what the OS
 * currently prefers.
 *
 * Rendering is purely token-driven, so the pill itself is themed by the theme it
 * switches.
 */

import { useEffect, useRef, useState } from 'react';
import { Check, Monitor, Moon, Sun } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useThemeStore, type ThemeMode } from '@/stores/themeStore';

const MODE_LABEL: Record<ThemeMode, string> = {
  light: '浅色',
  dark: '深色',
  system: '跟随系统',
};

const MODE_OPTIONS: ReadonlyArray<{ mode: ThemeMode; label: string; icon: React.JSX.Element }> = [
  { mode: 'light', label: MODE_LABEL.light, icon: <Sun size={13} /> },
  { mode: 'dark', label: MODE_LABEL.dark, icon: <Moon size={13} /> },
  { mode: 'system', label: MODE_LABEL.system, icon: <Monitor size={13} /> },
];

export interface ThemeToggleProps {
  /** `pill` is `☀ 浅色 | ☾ 深色`; `icon` is a compact circular button. */
  variant?: 'pill' | 'icon';
  className?: string;
}

export function ThemeToggle({ variant = 'pill', className }: ThemeToggleProps) {
  const mode = useThemeStore((state) => state.mode);
  const resolved = useThemeStore((state) => state.resolved);
  const systemPrefersDark = useThemeStore((state) => state.systemPrefersDark);
  const setMode = useThemeStore((state) => state.setMode);
  const toggle = useThemeStore((state) => state.toggle);

  const [menuOpen, setMenuOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // Close the popover on outside click / Escape.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      if (containerRef.current !== null && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const openMenu = (event: React.MouseEvent): void => {
    event.preventDefault();
    setMenuOpen((open) => !open);
  };

  const themeDescription =
    mode === 'system'
      ? `跟随系统（当前${systemPrefersDark ? '深色' : '浅色'}）`
      : `${MODE_LABEL[mode]}主题`;

  return (
    <div ref={containerRef} className={cn('relative shrink-0', className)}>
      {variant === 'pill' ? (
        <div
          role="group"
          aria-label="主题切换"
          onContextMenu={openMenu}
          className={cn(
            'inline-flex items-center rounded-[var(--radius-pill)] border p-[2px]',
            'border-[var(--border-subtle)] bg-[var(--bg-canvas)]',
          )}
        >
          <button
            type="button"
            onClick={() => setMode('light')}
            aria-pressed={resolved === 'light'}
            title={`浅色主题 · 右键选择「跟随系统」`}
            className={cn(
              'inline-flex h-[24px] items-center gap-1 rounded-[var(--radius-pill)] px-2 text-[11px] font-medium',
              'transition-colors duration-[var(--duration-fast)]',
              resolved === 'light'
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-sm)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
            )}
          >
            <Sun size={12} aria-hidden />
            浅色
          </button>

          <button
            type="button"
            onClick={() => setMode('dark')}
            aria-pressed={resolved === 'dark'}
            title={`深色主题 · 右键选择「跟随系统」`}
            className={cn(
              'inline-flex h-[24px] items-center gap-1 rounded-[var(--radius-pill)] px-2 text-[11px] font-medium',
              'transition-colors duration-[var(--duration-fast)]',
              resolved === 'dark'
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-sm)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
            )}
          >
            <Moon size={12} aria-hidden />
            深色
          </button>

          <button
            type="button"
            onClick={openMenu}
            onContextMenu={openMenu}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={`主题设置：${themeDescription}`}
            title={themeDescription}
            className={cn(
              'ml-0.5 inline-flex h-[24px] w-[22px] items-center justify-center rounded-[var(--radius-pill)]',
              'transition-colors duration-[var(--duration-fast)]',
              mode === 'system'
                ? 'text-[var(--accent-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
            )}
          >
            <Monitor size={12} aria-hidden />
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={toggle}
          onContextMenu={openMenu}
          aria-label={`切换主题（当前${MODE_LABEL[mode]}）`}
          title={themeDescription}
          className={cn(
            'inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)]',
            'border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]',
            'transition-colors duration-[var(--duration-fast)]',
            'hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
          )}
        >
          {resolved === 'dark' ? <Moon size={15} /> : <Sun size={15} />}
        </button>
      )}

      {menuOpen ? (
        <div
          role="menu"
          aria-label="主题模式"
          className={cn(
            'sf-animate-in absolute right-0 top-[calc(100%+6px)] w-[186px] overflow-hidden',
            'rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]',
            'p-1 shadow-[var(--shadow-lg)]',
          )}
          style={{ zIndex: 'var(--z-dropdown)' }}
        >
          <p className="px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
            外观
          </p>
          {MODE_OPTIONS.map((option) => {
            const active = mode === option.mode;
            return (
              <button
                key={option.mode}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                onClick={() => {
                  setMode(option.mode);
                  setMenuOpen(false);
                }}
                className={cn(
                  'flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-[12px]',
                  'transition-colors duration-[var(--duration-fast)]',
                  active
                    ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--status-neutral-soft)] hover:text-[var(--text-primary)]',
                )}
              >
                <span className="shrink-0">{option.icon}</span>
                <span className="flex-1">{option.label}</span>
                {active ? <Check size={12} className="shrink-0" aria-hidden /> : null}
              </button>
            );
          })}
          <p className="mt-1 border-t border-[var(--border-subtle)] px-2 py-1.5 text-[10px] leading-snug text-[var(--text-muted)]">
            系统当前偏好：{systemPrefersDark ? '深色' : '浅色'}
          </p>
        </div>
      ) : null}
    </div>
  );
}
