/**
 * `TerminalDock` — the collapsible, multi-tab terminal at the bottom of the
 * tasks page.
 *
 * Behaviour:
 *   - each task a user opens becomes a tab; closing a tab releases its WS
 *     subscription through the store (no leaked handlers);
 *   - the active tab owns exactly one `subscribeTaskId` WS subscription, wired
 *     here so page code never touches the socket;
 *   - the dock remembers `collapsed` in `terminalStore`, so switching pages and
 *     coming back keeps the layout the user left.
 */

import { useEffect, useMemo, useRef } from 'react';
import { ChevronDown, ChevronUp, Terminal, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { getWsClient } from '@/lib/wsClient';
import { tasksApi } from '@/lib/api';
import { useTerminalStore, replaceTaskLog } from '@/stores/terminalStore';
import { IconButton } from '@/components/ui/Button';

import { TaskTerminal } from './TaskTerminal';

export interface TerminalDockProps {
  /** Resolve a task id to a human title for the tab label. */
  getTaskTitle?: (taskId: string) => string;
  className?: string;
}

export function TerminalDock({ getTaskTitle, className }: TerminalDockProps) {
  const openTabs = useTerminalStore((state) => state.openTabs);
  const activeTaskId = useTerminalStore((state) => state.activeTaskId);
  const collapsed = useTerminalStore((state) => state.collapsed);
  const setActiveTab = useTerminalStore((state) => state.setActiveTab);
  const closeTab = useTerminalStore((state) => state.closeTab);
  const toggleCollapsed = useTerminalStore((state) => state.toggleCollapsed);
  const buffers = useTerminalStore((state) => state.buffers);

  /**
   * WS subscription for the visible tab.
   *
   * `subscribeTask` is ref-counted inside the client, and the returned release
   * function is called on cleanup — so switching tabs or unmounting the dock
   * leaves no handler behind.
   */
  useEffect(() => {
    if (activeTaskId === null) return undefined;
    const client = getWsClient();
    const release = client.subscribeTask(activeTaskId);
    return release;
  }, [activeTaskId]);

  /**
   * HTTP fallback: if the socket is not open yet (or the ring is still empty),
   * pull the backlog once so the terminal is never blank while connecting.
   */
  useEffect(() => {
    if (activeTaskId === null) return;
    const meta = useTerminalStore.getState().buffers[activeTaskId];
    if (meta !== undefined && meta.size > 0) return;

    let cancelled = false;
    void tasksApi
      .logs(activeTaskId, 1000)
      .then((response) => {
        if (cancelled) return;
        // A WS snapshot that already landed wins: it is newer.
        const current = useTerminalStore.getState().buffers[activeTaskId];
        if (current !== undefined && current.hasSnapshot) return;
        replaceTaskLog(activeTaskId, response.lines);
        useTerminalStore.getState().markDirty(activeTaskId);
      })
      .catch(() => {
        /* the WS snapshot will populate it */
      });

    return () => {
      cancelled = true;
    };
  }, [activeTaskId]);

  const titleFor = useMemo(
    () => (taskId: string) => (getTaskTitle === undefined ? taskId : getTaskTitle(taskId)),
    [getTaskTitle],
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);

  if (openTabs.length === 0) return null;

  return (
    <section
      className={cn(
        'shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]',
        className,
      )}
      aria-label="实时日志终端"
    >
      {/* Tab strip ---------------------------------------------------- */}
      <div className="flex h-8 items-stretch">
        <div className="flex shrink-0 items-center gap-1 border-r border-[var(--border-subtle)] px-2">
          <Terminal size={12} className="text-[var(--accent-primary)]" aria-hidden />
          <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
            终端
          </span>
        </div>

        <div ref={scrollRef} className="sf-scroll-thin flex min-w-0 flex-1 items-stretch overflow-x-auto">
          {openTabs.map((taskId) => {
            const meta = buffers[taskId];
            const isActive = taskId === activeTaskId;
            return (
              <div
                key={taskId}
                className={cn(
                  'group flex shrink-0 items-center gap-1 border-r border-[var(--border-subtle)] pl-2.5 pr-1',
                  'text-[11px] transition-colors',
                  isActive
                    ? 'bg-[var(--bg-terminal)] text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--status-neutral-soft)] hover:text-[var(--text-secondary)]',
                )}
              >
                <button
                  type="button"
                  onClick={() => setActiveTab(taskId)}
                  className="flex max-w-[160px] items-center gap-1.5 truncate py-1.5"
                  title={titleFor(taskId)}
                >
                  {isActive ? (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: 'var(--status-recording)' }}
                      aria-hidden
                    />
                  ) : null}
                  <span className="truncate">{titleFor(taskId)}</span>
                  {meta !== undefined && meta.size > 0 ? (
                    <span className="shrink-0 text-[9px] tabular-nums opacity-60">{meta.size}</span>
                  ) : null}
                </button>
                <button
                  type="button"
                  onClick={() => closeTab(taskId)}
                  aria-label={`关闭 ${titleFor(taskId)} 的日志`}
                  className="rounded p-0.5 opacity-0 transition-opacity hover:text-[var(--status-recording)] group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-0.5 px-1">
          <IconButton
            label={collapsed ? '展开终端' : '收起终端'}
            size="sm"
            onClick={toggleCollapsed}
          >
            {collapsed ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </IconButton>
        </div>
      </div>

      {/* Body --------------------------------------------------------- */}
      {collapsed ? null : (
        <div className="px-2 pb-2">
          <TaskTerminal
            taskId={activeTaskId}
            height={260}
            taskTitle={activeTaskId === null ? undefined : titleFor(activeTaskId)}
          />
        </div>
      )}
    </section>
  );
}
