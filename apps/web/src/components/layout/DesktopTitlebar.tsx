/**
 * `DesktopTitlebar` — the frameless Windows titlebar rendered only inside the
 * Electron shell.
 *
 * Layout (Figma "StreamForge Desktop / Titlebar"):
 *   [logo + name] [server capsule ● 服务器名 · 12ms] …………… [theme] [– □ ✕]
 *
 * The whole bar is a drag region except the interactive controls, which opt out
 * with `.sf-app-no-drag`. Window state (maximized / fullscreen) is pushed from
 * the main process — never polled — so the maximise glyph is always correct.
 */

import { useEffect, useState } from 'react';
import { ArrowUpCircle, Download, Maximize2, Minimize2, Minus, Server, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { desktopWindow, isDesktop } from '@/lib/desktopBridge';
import { getRuntimeServer, onRuntimeServerChange, type RuntimeServer } from '@/lib/runtimeConfig';
import { useWsConnection } from '@/hooks/useWsConnection';
import { useUpdateStore } from '@/stores/updateStore';

import { ThemeToggle } from '@/components/ThemeToggle';

function ConnectionDot({ status }: { status: 'online' | 'degraded' | 'offline' }) {
  const tone =
    status === 'online'
      ? 'var(--status-success)'
      : status === 'degraded'
        ? 'var(--status-warning)'
        : 'var(--status-recording)';
  return (
    <span
      className={cn('h-1.5 w-1.5 rounded-full', status !== 'offline' && 'sf-recording-dot')}
      style={{ backgroundColor: tone }}
      aria-hidden
    />
  );
}

export interface DesktopTitlebarProps {
  /** Opens the server drawer. */
  onOpenServerDrawer: () => void;
}

export function DesktopTitlebar({ onOpenServerDrawer }: DesktopTitlebarProps): React.JSX.Element | null {
  const desktop = isDesktop();
  const [isMaximized, setIsMaximized] = useState(false);
  const [server, setServer] = useState<RuntimeServer>(() => getRuntimeServer());
  const { status, latencyMs } = useWsConnection();
  const updateState = useUpdateStore((s) => s.state);
  const openUpdateDialog = useUpdateStore((s) => s.openDialog);

  useEffect(() => {
    if (!desktop) return undefined;
    const unsubscribeWindow = desktopWindow.onStateChange((state) => {
      setIsMaximized(state.isMaximized);
    });
    const unsubscribeServer = onRuntimeServerChange(setServer);
    return () => {
      unsubscribeWindow();
      unsubscribeServer();
    };
  }, [desktop]);

  if (!desktop) return null;

  const connection =
    status === 'open' ? 'online' : status === 'connecting' || status === 'reconnecting' ? 'degraded' : 'offline';

  return (
    <header
      className={cn(
        'sf-app-drag relative flex h-[var(--titlebar-height)] shrink-0 items-center gap-2',
        'border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-2.5 pr-1',
        'select-none',
      )}
      style={{ zIndex: 'var(--z-titlebar)' }}
    >
      {/* Brand -------------------------------------------------------- */}
      <div className="flex items-center gap-2">
        <span
          className="grid h-[19px] w-[19px] place-items-center rounded-[6px]"
          style={{ background: 'var(--accent-gradient)' }}
          aria-hidden
        >
          <svg viewBox="0 0 24 24" className="h-3 w-3 text-white" fill="none">
            <path d="M12 3.5 21 20H3L12 3.5Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
            <circle cx="12" cy="15" r="2" fill="currentColor" />
          </svg>
        </span>
        <span className="text-[12px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
          StreamForge Studio
        </span>
      </div>

      {/* Server capsule ---------------------------------------------- */}
      <button
        type="button"
        onClick={onOpenServerDrawer}
        title={`当前服务器：${server.name}（${server.baseUrl === '' ? '同源' : server.baseUrl}）— 点击管理服务器`}
        className={cn(
          'sf-app-no-drag ml-2 inline-flex h-[22px] max-w-[280px] items-center gap-1.5 rounded-[var(--radius-pill)]',
          'border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2',
          'text-[11px] text-[var(--text-secondary)] transition-colors',
          'hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
        )}
      >
        <ConnectionDot status={connection} />
        <span className="truncate font-medium">{server.name}</span>
        <span className="text-[var(--text-muted)]">·</span>
        <span className="shrink-0 tabular-nums text-[var(--text-muted)]">
          {latencyMs === null ? '—' : `${latencyMs}ms`}
        </span>
        <Server size={10} className="shrink-0 opacity-60" aria-hidden />
      </button>

      {/* Right cluster ------------------------------------------------ */}
      <div className="ml-auto flex items-center gap-1.5">
        {updateState !== null &&
        (updateState.status === 'available' ||
          updateState.status === 'downloading' ||
          updateState.status === 'downloaded') ? (
          <button
            type="button"
            onClick={openUpdateDialog}
            title="点击查看更新详情并在线升级"
            className={cn(
              'sf-app-no-drag inline-flex h-[22px] items-center gap-1 rounded-[var(--radius-pill)] border px-2 text-[10px] font-medium transition-colors',
              updateState.status === 'downloaded'
                ? 'border-[var(--status-success)]/40 bg-[var(--status-success-soft)] text-[var(--status-success)]'
                : 'border-[var(--accent-primary)]/40 bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]',
            )}
          >
            {updateState.status === 'downloading' ? (
              <Download size={10} className="shrink-0" aria-hidden />
            ) : (
              <ArrowUpCircle size={10} className="shrink-0" aria-hidden />
            )}
            <span className="truncate tabular-nums">
              {updateState.status === 'downloading'
                ? `下载更新 ${updateState.percent ?? 0}%`
                : updateState.status === 'downloaded'
                  ? `新版本已就绪 v${updateState.latestVersion ?? ''}`
                  : `发现新版本 v${updateState.latestVersion ?? ''}`}
            </span>
          </button>
        ) : null}

        <div className="sf-app-no-drag">
          <ThemeToggle variant="icon" />
        </div>

        <div className="sf-app-no-drag ml-0.5 flex items-center">
          <button
            type="button"
            onClick={() => desktopWindow.minimize()}
            aria-label="最小化"
            title="最小化"
            className="grid h-[26px] w-[36px] place-items-center rounded-[4px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--status-neutral-soft)] hover:text-[var(--text-primary)]"
          >
            <Minus size={13} />
          </button>
          <button
            type="button"
            onClick={() => desktopWindow.toggleMaximize()}
            aria-label={isMaximized ? '还原' : '最大化'}
            title={isMaximized ? '还原' : '最大化'}
            className="grid h-[26px] w-[36px] place-items-center rounded-[4px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--status-neutral-soft)] hover:text-[var(--text-primary)]"
          >
            {isMaximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
          <button
            type="button"
            onClick={() => desktopWindow.close()}
            aria-label="关闭"
            title="关闭"
            className="grid h-[26px] w-[36px] place-items-center rounded-[4px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--status-recording)] hover:text-white"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* A hairline gradient under the bar ties it to the accent. */}
      <span
        className="pointer-events-none absolute inset-x-0 bottom-0 h-px opacity-40"
        style={{ background: 'var(--accent-gradient)' }}
        aria-hidden
      />
    </header>
  );
}
