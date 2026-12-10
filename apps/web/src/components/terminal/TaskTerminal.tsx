/**
 * `TaskTerminal` — the virtualised ANSI view for one task.
 *
 * Why virtualise: the ring buffer holds up to 1000 lines per task, each line up
 * to 4000 chars. Mounting all of them would cost tens of thousands of DOM nodes
 * and make the whole console janky. `@tanstack/react-virtual` keeps only the
 * visible window mounted (plus overscan), so scrolling 1000 lines of coloured
 * ffmpeg output stays at 60fps.
 *
 * Scroll behaviour: stick to the bottom while the user is at the bottom (live
 * follow), release when they scroll up, and offer a "jump to latest" button so
 * they can return without hunting for the end.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDownToLine, Copy, Download, Eraser, Pause, Play, Search } from 'lucide-react';

import { cn } from '@/lib/utils';
import { IconButton } from '@/components/ui/Button';
import { Input } from '@/components/ui/Form';
import { subscribeTaskLog, getTaskLogLine, getTaskLogLines, getTaskLogMeta, clearTaskLog } from '@/stores/terminalStore';
import { toast } from '@/stores/uiStore';

import { LogLine } from './LogLine';

const ROW_HEIGHT = 18;
const OVERSCAN = 12;

export interface TaskTerminalProps {
  taskId: string | null;
  /** Height of the viewport area in px. */
  height?: number;
  /** Shown in the toolbar. */
  taskTitle?: string;
  className?: string;
}

export function TaskTerminal({ taskId, height = 260, taskTitle, className }: TaskTerminalProps) {
  const parentRef = useRef<HTMLDivElement | null>(null);

  const [version, setVersion] = useState(0);
  const [follow, setFollow] = useState(true);
  const [paused, setPaused] = useState(false);
  const [query, setQuery] = useState('');
  const [showSearch, setShowSearch] = useState(false);

  // Re-read metadata whenever the ring is mutated for *this* task.
  useEffect(() => {
    if (taskId === null) return undefined;
    return subscribeTaskLog((changedId) => {
      if (changedId !== taskId) return;
      if (paused) return;
      setVersion((previous) => previous + 1);
    });
  }, [taskId, paused]);

  const meta = useMemo(() => {
    if (taskId === null) return null;
    // `version` is the invalidation signal for the memo below.
    void version;
    return getTaskLogMeta(taskId);
  }, [taskId, version]);

  const lineCount = meta?.size ?? 0;
  const startIndex = meta?.startIndex ?? 0;

  /**
   * Filtered index map. When a search query is active we virtualise the *matches*
   * instead of the whole buffer, which keeps the row count honest.
   */
  const visibleIndices = useMemo(() => {
    if (taskId === null) return [] as number[];
    void version;
    const trimmed = query.trim().toLowerCase();
    const indices: number[] = [];
    for (let offset = 0; offset < lineCount; offset += 1) {
      if (trimmed === '') {
        indices.push(offset);
        continue;
      }
      const line = getTaskLogLine(taskId, startIndex + offset);
      if (line !== undefined && line.toLowerCase().includes(trimmed)) indices.push(offset);
    }
    return indices;
  }, [taskId, version, lineCount, startIndex, query]);

  const virtualizer = useVirtualizer({
    count: visibleIndices.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
    getItemKey: (index) => visibleIndices[index] ?? index,
  });

  // Follow the tail while the user has not scrolled away.
  const scrollToBottom = useCallback(() => {
    if (visibleIndices.length === 0) return;
    virtualizer.scrollToIndex(visibleIndices.length - 1, { align: 'end' });
  }, [virtualizer, visibleIndices.length]);

  useLayoutEffect(() => {
    if (!follow || paused) return;
    scrollToBottom();
  }, [follow, paused, scrollToBottom, lineCount]);

  // Detect "user scrolled up" to release the follow lock.
  const onScroll = useCallback(() => {
    const element = parentRef.current;
    if (element === null) return;
    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    const atBottom = distanceFromBottom < ROW_HEIGHT * 2;
    setFollow((previous) => (previous === atBottom ? previous : atBottom));
  }, []);

  const copyAll = async (): Promise<void> => {
    if (taskId === null) return;
    const lines = getTaskLogLines(taskId);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      toast.success('已复制全部日志', `${lines.length} 行`);
    } catch {
      toast.error('复制失败', '浏览器拒绝了剪贴板访问');
    }
  };

  const downloadLog = (): void => {
    if (taskId === null) return;
    const lines = getTaskLogLines(taskId);
    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${taskTitle ?? taskId}.log`;
    anchor.click();
    // Revoke on the next tick so the click has been dispatched.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (taskId === null) {
    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center gap-1 rounded-[var(--radius-md)]',
          'border border-[var(--border-subtle)] bg-[var(--bg-terminal)] text-[var(--text-muted)]',
          className,
        )}
        style={{ height }}
      >
        <p className="text-[12px]">选择一个任务以查看实时日志</p>
        <p className="text-[10px]">日志通过 WebSocket 增量推送，保留最近 1000 行</p>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex flex-col overflow-hidden rounded-[var(--radius-md)]',
        'border border-[var(--border-subtle)] bg-[var(--bg-terminal)]',
        className,
      )}
      style={{ height }}
    >
      {/* Toolbar ------------------------------------------------------ */}
      <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] px-1.5 py-1">
        <span className="truncate px-1 text-[11px] font-medium text-[var(--text-secondary)]">
          {taskTitle ?? taskId}
        </span>
        <span className="shrink-0 rounded-[var(--radius-pill)] bg-[var(--status-neutral-soft)] px-1.5 text-[10px] tabular-nums text-[var(--text-muted)]">
          {lineCount}
        </span>

        {showSearch ? (
          <Input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setQuery('');
                setShowSearch(false);
              }
            }}
            placeholder="筛选日志…"
            className="ml-1 !h-6 !text-[11px]"
            trailing={
              query !== '' ? (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  清除
                </button>
              ) : undefined
            }
          />
        ) : null}

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {query !== '' ? (
            <span className="mr-1 text-[10px] tabular-nums text-[var(--accent-primary)]">
              {visibleIndices.length} 条匹配
            </span>
          ) : null}

          <IconButton
            label={showSearch ? '关闭搜索' : '搜索日志'}
            size="sm"
            active={showSearch}
            onClick={() => {
              setShowSearch((open) => !open);
              if (showSearch) setQuery('');
            }}
          >
            <Search size={12} />
          </IconButton>

          <IconButton
            label={paused ? '继续自动刷新' : '暂停自动刷新'}
            size="sm"
            active={paused}
            onClick={() => setPaused((value) => !value)}
          >
            {paused ? <Play size={12} /> : <Pause size={12} />}
          </IconButton>

          <IconButton label="自动跟随最新" size="sm" active={follow} onClick={() => setFollow(true)}>
            <ArrowDownToLine size={12} />
          </IconButton>

          <IconButton label="复制全部日志" size="sm" onClick={() => void copyAll()}>
            <Copy size={12} />
          </IconButton>

          <IconButton label="下载日志文件" size="sm" onClick={downloadLog}>
            <Download size={12} />
          </IconButton>

          <IconButton
            label="清空当前视图"
            size="sm"
            onClick={() => {
              clearTaskLog(taskId);
              setVersion((previous) => previous + 1);
              toast.info('已清空本地日志缓存', '服务器仍保留完整日志');
            }}
          >
            <Eraser size={12} />
          </IconButton>
        </div>
      </div>

      {/* Viewport ----------------------------------------------------- */}
      <div
        ref={parentRef}
        onScroll={onScroll}
        className="sf-scroll-thin min-h-0 flex-1 overflow-auto py-1"
        role="log"
        aria-live={paused ? 'off' : 'polite'}
        aria-label="任务实时日志"
      >
        {visibleIndices.length === 0 ? (
          <div className="flex h-full items-center justify-center text-[11px] text-[var(--text-muted)]">
            {query !== '' ? '没有匹配的日志行' : '等待日志输出…'}
          </div>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const offset = visibleIndices[virtualRow.index];
              if (offset === undefined) return null;
              const absolute = startIndex + offset;
              const line = getTaskLogLine(taskId, absolute) ?? '';
              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <LogLine line={line} lineNumber={absolute + 1} />
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* "Jump to latest" affordance ---------------------------------- */}
      {!follow && (paused === false || lineCount > 0) ? (
        <div className="pointer-events-none relative">
          <button
            type="button"
            onClick={() => setFollow(true)}
            className="pointer-events-auto absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-[var(--radius-pill)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[10px] font-medium text-[var(--text-secondary)] shadow-[var(--shadow-md)] transition-colors hover:text-[var(--text-primary)]"
          >
            <ArrowDownToLine size={11} />
            跳到最新
          </button>
        </div>
      ) : null}
    </div>
  );
}
