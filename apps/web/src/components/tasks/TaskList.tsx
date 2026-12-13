/**
 * `TaskList` — one logical list, two presentations.
 *
 *   ≥ 768px   a dense table (name, status, progress, speed, size, actions)
 *   < 768px   stacked cards with a big tap target and the same actions in an
 *             overflow menu
 *
 * Both share the row model produced by {@link buildTaskRowModel} so the two
 * views can never disagree about what "remaining time" or "speed" means.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  CircleStop,
  Copy,
  Download,
  Eye,
  FileVideo,
  MoreHorizontal,
  RotateCcw,
  TerminalSquare,
  Trash2,
} from 'lucide-react';
import type { TaskRecord, TaskStatus } from '@m3u8-studio/shared';

import { cn, formatBytes, formatDateTime, formatSpeed, taskDisplayTitle, clampPercent, truncateMiddle, maskUrl } from '@/lib/utils';
import { Badge, ProgressBar, TaskStatusPill } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { toast } from '@/stores/uiStore';
import { useDeleteTask, useRetryTask, useStopTask } from '@/hooks/queries';
import { getFileSizeLabel, onFileSizeUpdate } from '@/lib/wsBridge';
import { isDesktop, desktopFiles } from '@/lib/desktopBridge';
import { filesApi } from '@/lib/api';

export type TaskSortKey = 'createdAt' | 'status' | 'progress' | 'title';

export interface TaskRowModel {
  task: TaskRecord;
  title: string;
  maskedUrl: string;
  /** Live size from `file_size_update`, else the persisted `downloadedBytes`. */
  sizeLabel: string;
  progress: number;
  /** Estimated remaining seconds from progress + elapsed, `null` when unknown. */
  etaSeconds: number | null;
  isActive: boolean;
  canRetry: boolean;
  canStop: boolean;
  canDelete: boolean;
}

/**
 * What the row is actually doing, from the user's point of view.
 *
 * The recorder emits no reliable percentage for a live stream, so the old UI
 * showed either a fake `100%` or a bar stuck at 0. Four explicit phases replace
 * that guesswork:
 *
 * - `live-open`  unlimited live capture — elapsed time + growing file size;
 * - `live-limited` capped live capture — real percentage from the cap;
 * - `muxing`     FFmpeg is finalising the container;
 * - `vod`        ordinary playlist download with a known total.
 */
export type TaskPhase = 'live-open' | 'live-limited' | 'muxing' | 'vod';

export function taskPhase(task: TaskRecord): TaskPhase {
  if (task.status === 'muxing') return 'muxing';
  const limit = task.options.liveRecordLimit;
  const hasLimit = limit !== undefined && limit !== null && limit !== '';
  // `liveRealTimeMerge` must be *explicitly* true: an ordinary VOD task leaves it
  // undefined, and treating "not false" as live would hide its real percentage.
  const live = task.options.liveRealTimeMerge === true || hasLimit;
  if (!live) return 'vod';
  if (!hasLimit) {
    return task.status === 'running' ? 'live-open' : 'vod';
  }
  return 'live-limited';
}

/** Parse `HH:MM:SS` or plain seconds into seconds; `null` when unbounded. */
export function parseLimitSeconds(limit: string | undefined): number | null {
  if (limit === undefined || limit.trim().length === 0) return null;
  const trimmed = limit.trim();
  if (/^\d{1,6}$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? seconds : null;
  }
  const match = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (match === null) return null;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return seconds > 0 ? seconds : null;
}

/** `75` -> `01:15`, `3725` -> `1:02:05`. */
export function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

/**
 * One short line that explains the row's phase in plain language.
 *
 * This is the part users actually read: "已录 02:31 · 实时合并，停止即保存" answers
 * "is anything happening?" far better than a percentage ever could for a live
 * stream with no known end.
 */
export function phaseHint(task: TaskRecord, model: TaskRowModel, nowMs: number): string {
  const phase = taskPhase(task);
  if (phase === 'muxing') {
    return 'FFmpeg 封装中，请稍候';
  }
  if (phase === 'live-open') {
    const elapsed = formatElapsed((nowMs - Date.parse(task.startedAt ?? task.createdAt)) / 1000);
    return `已录 ${elapsed} · 实时合并，停止即保存`;
  }
  if (phase === 'live-limited') {
    const limit = parseLimitSeconds(task.options.liveRecordLimit);
    const elapsed = Math.max(0, (nowMs - Date.parse(task.startedAt ?? task.createdAt)) / 1000);
    if (limit === null) return `已录 ${formatElapsed(elapsed)}`;
    const remaining = Math.max(0, limit - elapsed);
    return `已录 ${formatElapsed(elapsed)} / ${formatElapsed(limit)} · 剩 ${formatElapsed(remaining)}`;
  }
  if (model.isActive) return `剩余 ${formatEta(model.etaSeconds)}`;
  return formatDateTime(task.finishedAt ?? task.createdAt);
}

function estimateEta(task: TaskRecord): number | null {
  if (task.status !== 'running' || task.speedBytesPerSecond === null || task.speedBytesPerSecond === undefined) {
    return null;
  }
  if (task.totalBytes === null || task.totalBytes === undefined || task.totalBytes <= 0) return null;
  const remaining = Math.max(0, task.totalBytes - task.downloadedBytes);
  if (task.speedBytesPerSecond <= 0) return null;
  return Math.round(remaining / task.speedBytesPerSecond);
}

export function buildTaskRowModel(task: TaskRecord, liveSize?: string): TaskRowModel {
  const live = liveSize ?? getFileSizeLabel(task.id);
  return {
    task,
    title: taskDisplayTitle(task.title, task.url),
    maskedUrl: truncateMiddle(maskUrl(task.url), 56),
    sizeLabel:
      live ??
      (task.totalBytes !== null && task.totalBytes !== undefined
        ? `${formatBytes(task.downloadedBytes)} / ${formatBytes(task.totalBytes)}`
        : formatBytes(task.downloadedBytes)),
    progress: clampPercent(task.progress),
    etaSeconds: estimateEta(task),
    isActive: task.status === 'running' || task.status === 'muxing',
    canRetry: task.status === 'failed' || task.status === 'cancelled',
    canStop: task.status === 'running' || task.status === 'queued' || task.status === 'muxing',
    canDelete: task.status !== 'running' && task.status !== 'muxing',
  };
}

function formatEta(seconds: number | null): string {
  if (seconds === null || seconds <= 0) return '—';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/* -------------------------------------------------------------------------- */
/* Row actions                                                               */
/* -------------------------------------------------------------------------- */

interface RowActionsProps {
  model: TaskRowModel;
  onOpenLogs: (taskId: string) => void;
  compact?: boolean;
}

function RowActions({ model, onOpenLogs, compact = false }: RowActionsProps) {
  const stopTask = useStopTask();
  const retryTask = useRetryTask();
  const deleteTask = useDeleteTask();
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  /** `true` = also delete the produced file + temp segments from disk. */
  const [deleteFiles, setDeleteFiles] = useState(true);
  const { task } = model;

  const stop = async (): Promise<void> => {
    try {
      await stopTask.mutateAsync(task.id);
      toast.info('已请求停止', model.title);
    } catch (error) {
      toast.error('停止失败', error instanceof Error ? error.message : undefined);
    }
  };

  const retry = async (): Promise<void> => {
    try {
      await retryTask.mutateAsync(task.id);
      toast.success('已重新排队', model.title);
    } catch (error) {
      toast.error('重试失败', error instanceof Error ? error.message : undefined);
    }
  };

  const remove = async (): Promise<void> => {
    try {
      await deleteTask.mutateAsync({ id: task.id, deleteFiles });
      toast.success(
        deleteFiles ? '任务与录制文件已删除' : '任务已删除（文件保留）',
        model.title,
      );
      setConfirmOpen(false);
    } catch (error) {
      toast.error('删除失败', error instanceof Error ? error.message : undefined);
    }
  };

  /** Ask the OS where to save, then stream the ticketed file there. */
  const downloadLocal = async (): Promise<void> => {
    if (task.fileName === null || task.fileName === undefined) {
      toast.warning('暂无可下载文件', '任务尚未产出文件');
      return;
    }
    try {
      const fileList = await filesApi.list({ q: task.fileName });
      const match = fileList.find((file) => file.taskId === task.id);
      if (match === undefined) {
        toast.warning('未找到对应文件', task.fileName);
        return;
      }
      // Native "Save as…" first: the user picks the folder *and* the name.
      const picked = await desktopFiles.chooseSaveFile(match.name);
      if (picked === null) return;
      const ticket = await filesApi.ticket(match.id);
      const result = await desktopFiles.downloadToLocal({
        url: filesApi.absoluteDownloadUrl(ticket.url),
        fileName: picked.fileName,
        ticket: ticket.ticket,
        saveDir: picked.saveDir,
      });
      if (result !== null) toast.success('已保存到本地', result.savedPath);
    } catch (error) {
      toast.error('下载失败', error instanceof Error ? error.message : undefined);
    }
  };

  const copyUrl = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(task.url);
      toast.success('已复制源地址');
    } catch {
      toast.error('复制失败');
    }
  };

  /**
   * Preview (inline) or download the finished file.
   *
   * In the desktop client a plain download must use the native save dialog instead
   * of `window.location.assign`, which used to bounce the file to an external
   * browser with no way to choose where it landed.
   */
  const openFile = async (inline: boolean): Promise<void> => {
    if (task.fileName === null || task.fileName === undefined) {
      toast.warning('暂无可播放文件', '任务尚未产出文件');
      return;
    }
    if (!inline && isDesktop()) {
      await downloadLocal();
      return;
    }
    const preview = inline ? window.open('about:blank', '_blank') : null;
    if (inline && preview === null) {
      toast.warning('浏览器拦截了预览窗口', '请允许弹出窗口后重试');
      return;
    }
    if (preview !== null) preview.opener = null;
    try {
      const fileList = await filesApi.list({ q: task.fileName });
      const match = fileList.find((file) => file.taskId === task.id);
      if (match === undefined) {
        preview?.close();
        toast.warning('未找到对应文件', task.fileName);
        return;
      }
      const ticket = await filesApi.ticket(match.id);
      const url = filesApi.absoluteDownloadUrl(ticket.url, inline);
      if (preview !== null) preview.location.replace(url);
      else window.location.assign(url);
    } catch (error) {
      preview?.close();
      toast.error('获取下载凭证失败', error instanceof Error ? error.message : undefined);
    }
  };

  const deleteDialog = (
    <ConfirmDialog
      open={confirmOpen}
      title="删除任务"
      tone="danger"
      confirmLabel={deleteFiles ? '删除任务与文件' : '仅删除任务'}
      loading={deleteTask.isPending}
      message={
        <div className="flex flex-col gap-2">
          <p>
            将从任务列表移除「{model.title}」。
          </p>
          <label className="flex cursor-pointer items-start gap-2 rounded-[var(--radius-sm)] bg-[var(--status-neutral-soft)] p-2 text-[12px] text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={deleteFiles}
              onChange={(event) => setDeleteFiles(event.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 accent-[var(--status-recording)]"
            />
            <span>
              同时物理删除对应录制文件与临时分片
              <span className="mt-0.5 block text-[11px] text-[var(--text-muted)]">
                勾选后会从磁盘永久删除，且无法恢复；取消勾选仅移除任务记录。
              </span>
            </span>
          </label>
        </div>
      }
      onConfirm={() => void remove()}
      onCancel={() => setConfirmOpen(false)}
    />
  );

  if (compact) {
    // Mobile: a single overflow menu, plus the primary "logs" action.
    return (
      <div className="flex items-center gap-1">
        <Button size="sm" variant="secondary" icon={<TerminalSquare size={12} />} onClick={() => onOpenLogs(task.id)}>
          日志
        </Button>
        {model.isActive ? (
          <Button size="sm" variant="danger" loading={stopTask.isPending} onClick={() => void stop()}>
            停止
          </Button>
        ) : null}
        <div className="relative">
          <IconButton label="更多操作" size="sm" onClick={() => setMenuOpen((open) => !open)}>
            <MoreHorizontal size={14} />
          </IconButton>
          {menuOpen ? (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} aria-hidden />
              <div
                className="absolute right-0 top-[calc(100%+4px)] z-50 w-[168px] overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 shadow-[var(--shadow-lg)]"
                role="menu"
              >
                {[
                  { label: '复制源地址', icon: <Copy size={12} />, action: copyUrl, hidden: false },
                  { label: '预览', icon: <Eye size={12} />, action: () => openFile(true), hidden: task.status !== 'completed' },
                  { label: '下载', icon: <Download size={12} />, action: () => openFile(false), hidden: task.status !== 'completed' },
                  { label: '下载到本地', icon: <FileVideo size={12} />, action: downloadLocal, hidden: !isDesktop() },
                  { label: '重新排队', icon: <RotateCcw size={12} />, action: retry, hidden: !model.canRetry },
                  { label: '删除任务', icon: <Trash2 size={12} />, action: () => setConfirmOpen(true), hidden: !model.canDelete, danger: true },
                ]
                  .filter((item) => !item.hidden)
                  .map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        void item.action();
                      }}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-[12px]',
                        item.danger === true
                          ? 'text-[var(--status-recording)] hover:bg-[var(--status-recording-soft)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--status-neutral-soft)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {item.icon}
                      {item.label}
                    </button>
                  ))}
              </div>
            </>
          ) : null}
        </div>
        {deleteDialog}
      </div>
    );
  }

  return (
    <div className="flex items-center justify-end gap-0.5">
      <IconButton label="查看实时日志" size="sm" onClick={() => onOpenLogs(task.id)}>
        <TerminalSquare size={13} />
      </IconButton>
      {task.status === 'completed' ? (
        <>
          <IconButton label="预览成品" size="sm" onClick={() => void openFile(true)}>
            <Eye size={13} />
          </IconButton>
          <IconButton label="下载成品" size="sm" onClick={() => void openFile(false)}>
            <Download size={13} />
          </IconButton>
        </>
      ) : null}
      {model.canStop ? (
        <IconButton
          label="停止录制"
          size="sm"
          disabled={stopTask.isPending}
          onClick={() => void stop()}
          className="hover:text-[var(--status-recording)]"
        >
          <CircleStop size={13} />
        </IconButton>
      ) : null}
      {model.canRetry ? (
        <IconButton label="重新排队" size="sm" disabled={retryTask.isPending} onClick={() => void retry()}>
          <RotateCcw size={13} />
        </IconButton>
      ) : null}
      <IconButton label="复制源地址" size="sm" onClick={() => void copyUrl()}>
        <Copy size={13} />
      </IconButton>
      {model.canDelete ? (
        <IconButton
          label="删除任务"
          size="sm"
          disabled={deleteTask.isPending}
          onClick={() => setConfirmOpen(true)}
          className="hover:text-[var(--status-recording)]"
        >
          <Trash2 size={13} />
        </IconButton>
      ) : null}
      {deleteDialog}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* List                                                                      */
/* -------------------------------------------------------------------------- */

export interface TaskListProps {
  tasks: TaskRecord[];
  loading?: boolean;
  onOpenLogs: (taskId: string) => void;
  /** Empty-state call to action. */
  onFocusComposer?: () => void;
}

type SortState = { key: TaskSortKey; dir: 'asc' | 'desc' };

function sortTasks(tasks: TaskRecord[], sort: SortState): TaskRecord[] {
  const statusOrder: Record<TaskStatus, number> = {
    running: 0,
    muxing: 1,
    queued: 2,
    failed: 3,
    completed: 4,
    cancelled: 5,
  };

  const sorted = tasks.slice().sort((a, b) => {
    switch (sort.key) {
      case 'status':
        return statusOrder[a.status] - statusOrder[b.status];
      case 'progress':
        return a.progress - b.progress;
      case 'title':
        return taskDisplayTitle(a.title, a.url).localeCompare(taskDisplayTitle(b.title, b.url), 'zh-CN');
      case 'createdAt':
      default:
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    }
  });

  return sort.dir === 'asc' ? sorted : sorted.reverse();
}

export function TaskList({ tasks, loading = false, onOpenLogs, onFocusComposer }: TaskListProps) {
  const [sort, setSort] = useState<SortState>({ key: 'createdAt', dir: 'desc' });
  const [liveSizes, setLiveSizes] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Live output size pushed over the socket (`file_size_update`).
  useEffect(() => onFileSizeUpdate((taskId, formattedSize) => {
    setLiveSizes((current) => (current[taskId] === formattedSize ? current : { ...current, [taskId]: formattedSize }));
  }), []);

  const hasActive = useMemo(
    () => tasks.some((task) => task.status === 'running' || task.status === 'muxing'),
    [tasks],
  );

  // One tick per second is enough for an `MM:SS` elapsed readout and costs nothing
  // when no recording is running.
  useEffect(() => {
    if (!hasActive) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActive]);

  const rows = useMemo(
    () => sortTasks(tasks, sort).map((task) => buildTaskRowModel(task, liveSizes[task.id])),
    [tasks, sort, liveSizes],
  );

  const toggleSort = (key: TaskSortKey): void => {
    setSort((current) =>
      current.key === key
        ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'title' ? 'asc' : 'desc' },
    );
  };

  const SortHeader = ({ label, sortKey, className }: { label: string; sortKey: TaskSortKey; className?: string }) => (
    <th className={cn('px-2 py-1.5 text-left font-medium', className)} scope="col">
      <button
        type="button"
        onClick={() => toggleSort(sortKey)}
        className="inline-flex items-center gap-1 text-[10px] uppercase tracking-[0.08em] text-[var(--text-muted)] transition-colors hover:text-[var(--text-secondary)]"
      >
        {label}
        {sort.key === sortKey ? (
          sort.dir === 'asc' ? (
            <ChevronUp size={10} />
          ) : (
            <ChevronDown size={10} />
          )
        ) : null}
      </button>
    </th>
  );

  if (loading && tasks.length === 0) {
    return (
      <div className="flex flex-col gap-1.5">
        {Array.from({ length: 3 }, (_, index) => (
          <div
            key={index}
            className="h-12 animate-pulse rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
          />
        ))}
      </div>
    );
  }

  if (tasks.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-[var(--radius-lg)] border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)] px-4 py-12 text-center">
        <span className="grid h-11 w-11 place-items-center rounded-full bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]">
          <FileVideo size={19} />
        </span>
        <p className="text-[13px] font-medium text-[var(--text-primary)]">还没有录制任务</p>
        <p className="max-w-[320px] text-[11px] leading-relaxed text-[var(--text-muted)]">
          在上方粘贴 m3u8 地址即可开始录制，或从直播频道批量加入队列。
        </p>
        {onFocusComposer !== undefined ? (
          <Button size="sm" variant="secondary" onClick={onFocusComposer} className="mt-1">
            开始第一个任务
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <>
      {/* Desktop table ---------------------------------------------- */}
      <div className="hidden overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] md:block">
        <table className="w-full table-fixed border-collapse">
          <colgroup>
            <col />
            <col className="w-[104px]" />
            <col className="w-[152px]" />
            <col className="w-[92px]" />
            <col className="w-[132px]" />
            <col className="w-[132px]" />
          </colgroup>
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              <SortHeader label="任务" sortKey="title" />
              <SortHeader label="状态" sortKey="status" />
              <SortHeader label="进度" sortKey="progress" />
              <th className="px-2 py-1.5 text-left text-[10px] font-medium uppercase tracking-[0.08em] text-[var(--text-muted)]">
                速率
              </th>
              <th className="px-2 py-1.5 text-left text-[10px] font-medium uppercase tracking-[0.08em] text-[var(--text-muted)]">
                大小 / 剩余
              </th>
              <th className="px-2 py-1.5 text-right text-[10px] font-medium uppercase tracking-[0.08em] text-[var(--text-muted)]">
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((model) => {
              const { task } = model;
              return (
                <tr
                  key={task.id}
                  className="group border-b border-[var(--border-subtle)] transition-colors last:border-b-0 hover:bg-[var(--bg-canvas)]"
                >
                  <td className="px-2 py-2 align-middle">
                    <button
                      type="button"
                      onClick={() => onOpenLogs(task.id)}
                      className="block w-full min-w-0 text-left"
                      title={task.url}
                    >
                      <span className="block truncate text-[12px] font-medium text-[var(--text-primary)] group-hover:text-[var(--accent-primary)]">
                        {model.title}
                      </span>
                      <span className="mt-0.5 block truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]">
                        {model.maskedUrl}
                      </span>
                    </button>
                  </td>
                  <td className="px-2 py-2 align-middle">
                    <TaskStatusPill status={task.status} phase={taskPhase(task)} />
                  </td>
                  <td className="px-2 py-2 align-middle">
                    <div className="flex items-center gap-1.5">
                      <ProgressBar
                        value={model.progress}
                        size={5}
                        indeterminate={taskPhase(task) === 'live-open' || taskPhase(task) === 'muxing'}
                        tone={
                          task.status === 'failed'
                            ? 'recording'
                            : task.status === 'completed'
                              ? 'success'
                              : task.status === 'muxing'
                                ? 'warning'
                                : taskPhase(task) === 'live-open' || taskPhase(task) === 'live-limited'
                                  ? 'recording'
                                  : 'accent'
                        }
                        animated={model.isActive}
                        className="flex-1"
                      />
                      <span className="w-[46px] shrink-0 text-right text-[10px] tabular-nums text-[var(--text-muted)]">
                        {taskPhase(task) === 'live-open'
                          ? formatElapsed((nowMs - Date.parse(task.startedAt ?? task.createdAt)) / 1000)
                          : taskPhase(task) === 'muxing'
                            ? '封装'
                            : `${Math.round(model.progress)}%`}
                      </span>
                    </div>
                  </td>
                  <td className="px-2 py-2 align-middle">
                    <span className="text-[11px] tabular-nums text-[var(--text-secondary)]">
                      {formatSpeed(task.speedBytesPerSecond)}
                    </span>
                  </td>
                  <td className="px-2 py-2 align-middle">
                    <span className="block text-[11px] tabular-nums text-[var(--text-secondary)]">
                      {model.sizeLabel}
                    </span>
                    <span className="block text-[10px] tabular-nums text-[var(--text-muted)]">
                      {phaseHint(task, model, nowMs)}
                    </span>
                  </td>
                  <td className="px-2 py-2 align-middle">
                    <RowActions model={model} onOpenLogs={onOpenLogs} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Mobile cards ------------------------------------------------ */}
      <ul className="flex flex-col gap-1.5 md:hidden">
        {rows.map((model) => {
          const { task } = model;
          return (
            <li
              key={task.id}
              className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => onOpenLogs(task.id)}
                  className="min-w-0 flex-1 text-left"
                >
                  <span className="block truncate text-[13px] font-medium text-[var(--text-primary)]">
                    {model.title}
                  </span>
                  <span className="mt-0.5 block truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]">
                    {model.maskedUrl}
                  </span>
                </button>
                <TaskStatusPill status={task.status} phase={taskPhase(task)} />
              </div>

              <div className="mt-2 flex items-center gap-2">
                <ProgressBar
                  value={model.progress}
                  size={5}
                  indeterminate={taskPhase(task) === 'live-open' || taskPhase(task) === 'muxing'}
                  tone={
                    task.status === 'failed'
                      ? 'recording'
                      : task.status === 'completed'
                        ? 'success'
                        : task.status === 'muxing'
                          ? 'warning'
                          : taskPhase(task) === 'live-open' || taskPhase(task) === 'live-limited'
                            ? 'recording'
                            : 'accent'
                  }
                  animated={model.isActive}
                  className="flex-1"
                />
                <span className="w-[46px] shrink-0 text-right text-[10px] tabular-nums text-[var(--text-muted)]">
                  {taskPhase(task) === 'live-open'
                    ? formatElapsed((nowMs - Date.parse(task.startedAt ?? task.createdAt)) / 1000)
                    : taskPhase(task) === 'muxing'
                      ? '封装'
                      : `${Math.round(model.progress)}%`}
                </span>
              </div>

              <div className="mt-1.5 flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                  <span className="tabular-nums">{model.sizeLabel}</span>
                  <span aria-hidden>·</span>
                  <span className="tabular-nums">{formatSpeed(task.speedBytesPerSecond)}</span>
                  <span aria-hidden>·</span>
                  <span className="tabular-nums">{phaseHint(task, model, nowMs)}</span>
                </div>
                <RowActions model={model} onOpenLogs={onOpenLogs} compact />
              </div>

              {task.status === 'failed' && task.errorMessage !== null && task.errorMessage !== undefined ? (
                <p className="mt-1.5 line-clamp-2 rounded-[var(--radius-xs)] bg-[var(--status-recording-soft)] px-1.5 py-1 text-[10px] leading-snug text-[var(--status-recording)]">
                  {task.errorMessage}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** Small helper the page uses to show "N 个任务仍在录制" above the list. */
export function TaskCountSummary({ tasks }: { tasks: TaskRecord[] }) {
  const active = tasks.filter((task) => task.status === 'running' || task.status === 'muxing').length;
  const failed = tasks.filter((task) => task.status === 'failed').length;
  return (
    <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
      <span>共 {tasks.length} 个任务</span>
      {active > 0 ? <Badge tone="recording">{active} 个进行中</Badge> : null}
      {failed > 0 ? <Badge tone="warning">{failed} 个失败</Badge> : null}
    </div>
  );
}
