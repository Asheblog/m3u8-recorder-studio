/**
 * `TasksPage` — the workbench (`/`).
 *
 * Layout:
 *   header   status capsules · theme toggle · 批量导入
 *   composer `NewTaskBar` (URL + name + preset + advanced drawer)
 *   list     desktop table / mobile cards, filter by status + group
 *   dock     collapsible multi-tab virtual ANSI terminal
 *
 * The page owns no transport logic: everything comes from `hooks/queries` and
 * the WS bridge, so a socket reconnect or a token refresh is invisible here.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Layers, Plus, Upload } from 'lucide-react';
import type { TaskStatus } from '@m3u8-studio/shared';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Form';
import { TASK_STATUS_LABEL } from '@/components/ui/Badge';
import { ThemeToggle } from '@/components/ThemeToggle';
import { TerminalDock } from '@/components/terminal/TerminalDock';
import { StatusCapsules } from '@/components/tasks/StatusCapsules';
import { NewTaskBar } from '@/components/tasks/NewTaskBar';
import { TaskList, TaskCountSummary } from '@/components/tasks/TaskList';
import { BatchImportDialog } from '@/components/tasks/BatchImportDialog';
import { usePresets, useTaskGroups, useTaskStats, useTasks } from '@/hooks/queries';
import { useTerminalStore } from '@/stores/terminalStore';
import { useWsConnection } from '@/hooks/useWsConnection';
import { useUiStore, toast } from '@/stores/uiStore';
import { onTaskUpdate } from '@/lib/wsBridge';

const STATUS_FILTERS: ReadonlyArray<{ value: TaskStatus | 'all'; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'running', label: TASK_STATUS_LABEL.running },
  { value: 'queued', label: TASK_STATUS_LABEL.queued },
  { value: 'muxing', label: TASK_STATUS_LABEL.muxing },
  { value: 'completed', label: TASK_STATUS_LABEL.completed },
  { value: 'failed', label: TASK_STATUS_LABEL.failed },
  { value: 'cancelled', label: TASK_STATUS_LABEL.cancelled },
];

export function TasksPage(): React.JSX.Element {
  const [status, setStatus] = useState<TaskStatus | 'all'>('all');
  const [groupId, setGroupId] = useState('');

  const tasks = useTasks({ status, ...(groupId === '' ? {} : { groupId }) });
  const stats = useTaskStats();
  const presets = usePresets();
  const groups = useTaskGroups();
  const connection = useWsConnection();

  const openTab = useTerminalStore((state) => state.openTab);
  const setBatchDialogOpen = useUiStore((state) => state.setBatchDialogOpen);
  const batchDialogOpen = useUiStore((state) => state.batchDialogOpen);

  const composerRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  const focusComposer = useCallback(() => {
    composerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    // Delay the focus so the smooth scroll has begun before the caret moves.
    window.setTimeout(() => urlInputRef.current?.focus(), 120);
  }, []);

  /** Titles for the terminal tabs, derived from the loaded list. */
  const taskTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const task of tasks.data ?? []) {
      map.set(task.id, task.title ?? task.url);
    }
    return map;
  }, [tasks.data]);

  const getTaskTitle = useCallback(
    (taskId: string) => {
      const known = taskTitles.get(taskId);
      if (known !== undefined) return known;
      // Truncate a raw URL so a tab never blows out the strip.
      return taskId.slice(0, 8);
    },
    [taskTitles],
  );

  const onOpenLogs = useCallback(
    (taskId: string) => {
      openTab(taskId);
    },
    [openTab],
  );

  /**
   * Surface failures once per transition.
   *
   * The WS bridge patches the cache, so this listener only exists to raise a
   * toast — no state, no re-render loop.
   */
  useEffect(() => {
    const seen = new Set<string>();
    return onTaskUpdate((task, previous) => {
      if (task.status !== 'failed') return;
      if (previous?.status === 'failed') return;
      if (seen.has(task.id)) return;
      seen.add(task.id);
      toast.error(
        '录制失败',
        `${task.title ?? task.url}${task.errorMessage === null || task.errorMessage === undefined ? '' : ` — ${task.errorMessage}`}`,
      );
    });
  }, []);

  const groupOptions = useMemo(
    () => [
      { value: '', label: '全部任务组' },
      ...(groups.data ?? []).map((group) => ({
        value: group.id,
        label: group.taskCount === undefined ? group.name : `${group.name}（${group.taskCount}）`,
      })),
    ],
    [groups.data],
  );

  const list = tasks.data ?? [];

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header ------------------------------------------------------ */}
      <header className="flex shrink-0 flex-col gap-2.5 px-3 pb-2 pt-3 md:px-5 md:pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0">
            <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
              工作台
            </h1>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              实时监控录制任务，点击任务名即可查看增量日志
            </p>
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            <div className="hidden lg:block">
              <StatusCapsules stats={stats.data} live={connection.isOnline} />
            </div>
            <div className="hidden sm:block">
              <ThemeToggle />
            </div>
            <Button
              variant="secondary"
              size="md"
              icon={<Upload size={14} />}
              onClick={() => setBatchDialogOpen(true)}
            >
              <span className="hidden sm:inline">批量导入</span>
            </Button>
          </div>
        </div>

        {/* Mobile capsules: full width row */}
        <div className="lg:hidden">
          <StatusCapsules stats={stats.data} live={connection.isOnline} />
        </div>
      </header>

      {/* Scrollable body -------------------------------------------- */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 md:px-5">
        <div ref={composerRef}>
          <NewTaskBar
            presets={presets.data}
            groups={groups.data}
            urlInputRef={urlInputRef}
            onCreated={(taskId) => {
              // Opening the tab doubles as visual confirmation, and gives the
              // user the live log for the task they just started.
              setTimeout(() => onOpenLogs(taskId), 400);
            }}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Select
            value={status}
            onChange={(event) => setStatus(event.target.value as TaskStatus | 'all')}
            options={STATUS_FILTERS.map((filter) => ({ value: filter.value, label: filter.label }))}
            className="!h-8 !w-[132px] !text-[12px]"
            aria-label="按状态筛选"
          />
          <Select
            value={groupId}
            onChange={(event) => setGroupId(event.target.value)}
            options={groupOptions}
            className="!h-8 !w-[152px] !text-[12px]"
            aria-label="按任务组筛选"
          />
          <TaskCountSummary tasks={list} />
          <div className="ml-auto flex items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              icon={<Layers size={12} />}
              onClick={() => {
                setStatus('running');
                setGroupId('');
              }}
            >
              只看进行中
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Plus size={12} />}
              onClick={focusComposer}
            >
              新建
            </Button>
          </div>
        </div>

        <div className={cn('mt-2')}>
          <TaskList
            tasks={list}
            loading={tasks.isPending}
            onOpenLogs={onOpenLogs}
            onFocusComposer={focusComposer}
          />
        </div>

        {tasks.isError ? (
          <p className="mt-2 rounded-[var(--radius-sm)] bg-[var(--status-recording-soft)] px-2.5 py-2 text-[11px] text-[var(--status-recording)]">
            任务列表加载失败：{tasks.error instanceof Error ? tasks.error.message : '未知错误'}
          </p>
        ) : null}
      </div>

      {/* Terminal dock ---------------------------------------------- */}
      <TerminalDock getTaskTitle={getTaskTitle} />

      <BatchImportDialog
        open={batchDialogOpen}
        onClose={() => setBatchDialogOpen(false)}
        onCreated={(taskIds) => {
          const first = taskIds[0];
          if (first !== undefined) setTimeout(() => onOpenLogs(first), 400);
        }}
      />
    </div>
  );
}
