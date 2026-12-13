/**
 * `SchedulesPage` — 定时录制 (scheduled recordings).
 *
 * The list answers three questions per row, in this order: *what* will be recorded,
 * *when* it will run next, and *how the last run went*. Anything the scheduler owns
 * (next run time, last status) is shown read-only; the actions are enable/pause,
 * run-now, edit and delete.
 */

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  CalendarClock,
  CirclePlay,
  Clock,
  Pencil,
  Plus,
  TerminalSquare,
  Trash2,
} from 'lucide-react';
import type { ScheduleType, ScheduledRecording } from '@m3u8-studio/shared';

import {
  useDeleteSchedule,
  useRunScheduleNow,
  useSchedules,
  useUpdateSchedule,
} from '@/hooks/queries';
import { cn, formatDateTime, truncateMiddle } from '@/lib/utils';
import { toast } from '@/stores/uiStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { Badge } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Switch } from '@/components/ui/Form';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { ScheduleDialog } from '@/components/schedules/ScheduleDialog';

const WEEKDAY_SHORT = ['日', '一', '二', '三', '四', '五', '六'] as const;

const TYPE_LABEL: Record<ScheduleType, string> = {
  once: '单次',
  daily: '每天',
  weekly: '每周',
  cron: 'Cron',
};

const LAST_STATUS_META: Record<
  string,
  { label: string; tone: 'neutral' | 'success' | 'warning' | 'recording' | 'info' }
> = {
  queued: { label: '已触发', tone: 'info' },
  success: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'recording' },
  skipped: { label: '已跳过', tone: 'warning' },
};

/** `3600` -> `1 小时`, `5400` -> `1 小时 30 分钟`. */
function formatDurationLabel(seconds: number): string {
  return [
    [Math.floor(seconds / 3600), '小时'],
    [Math.floor((seconds % 3600) / 60), '分钟'],
    [seconds % 60, '秒'],
  ].filter(([value]) => value !== 0).map(([value, unit]) => `${value} ${unit}`).join(' ');
}

/** Human summary of the recurrence rule. */
export function describeSchedule(schedule: Pick<
  ScheduledRecording,
  'scheduleType' | 'runAt' | 'timeOfDay' | 'daysOfWeek' | 'cronExpr' | 'durationSeconds' | 'timezone'
>): string {
  const details = `${schedule.timezone} · 录制 ${formatDurationLabel(schedule.durationSeconds)}`;
  switch (schedule.scheduleType) {
    case 'once':
      return schedule.runAt
        ? `单次 · ${formatDateTime(schedule.runAt, schedule.timezone)} · ${details}`
        : `单次 · 未设置时间 · ${details}`;
    case 'daily':
      return `每天 ${schedule.timeOfDay ?? '--:--'} · ${details}`;
    case 'weekly': {
      const days = (schedule.daysOfWeek ?? [])
        .slice()
        .sort((a, b) => a - b)
        .map((day) => WEEKDAY_SHORT[day] ?? '?')
        .join('、');
      return `每周 ${days || '未选择'} ${schedule.timeOfDay ?? '--:--'} · ${details}`;
    }
    case 'cron':
    default:
      return `Cron「${schedule.cronExpr ?? '—'}」· ${details}`;
  }
}

function nextRunLabel(schedule: ScheduledRecording): string {
  if (!schedule.enabled) return '已暂停';
  if (schedule.nextRunAt === null || schedule.nextRunAt === undefined) return '未排期';
  return formatDateTime(schedule.nextRunAt, schedule.timezone);
}

export function SchedulesPage(): React.JSX.Element {
  const navigate = useNavigate();
  const schedules = useSchedules();
  const updateSchedule = useUpdateSchedule();
  const deleteSchedule = useDeleteSchedule();
  const runNow = useRunScheduleNow();
  const openTab = useTerminalStore((state) => state.openTab);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<ScheduledRecording | null>(null);
  const [deleting, setDeleting] = useState<ScheduledRecording | null>(null);

  const list = schedules.data ?? [];

  const viewLogs = (taskId: string): void => {
    openTab(taskId);
    void navigate('/');
  };

  const openCreate = (): void => {
    setEditing(null);
    setDialogOpen(true);
  };

  const openEdit = (schedule: ScheduledRecording): void => {
    setEditing(schedule);
    setDialogOpen(true);
  };

  const toggleEnabled = (schedule: ScheduledRecording): void => {
    void updateSchedule
      .mutateAsync({ id: schedule.id, patch: { enabled: !schedule.enabled } })
      .then(() => toast.success(schedule.enabled ? '已暂停定时任务' : '已启用定时任务', schedule.name))
      .catch((error: unknown) =>
        toast.error('操作失败', error instanceof Error ? error.message : undefined),
      );
  };

  const triggerNow = (schedule: ScheduledRecording): void => {
    void runNow
      .mutateAsync({ id: schedule.id })
      .then((result) => {
        toast.success('已提交录制任务', schedule.name);
        if (result.task !== null) viewLogs(result.task.id);
      })
      .catch((error: unknown) =>
        toast.error('启动失败', error instanceof Error ? error.message : undefined),
      );
  };

  const remove = (): void => {
    const target = deleting;
    if (target === null) return;
    void deleteSchedule
      .mutateAsync(target.id)
      .then(() => {
        toast.success('定时任务已删除', target.name);
        setDeleting(null);
      })
      .catch((error: unknown) => {
        toast.error('删除失败', error instanceof Error ? error.message : undefined);
        setDeleting(null);
      });
  };

  return (
    <div className="flex flex-col gap-3 px-3 py-3 md:px-5 md:py-4">
      <header className="flex flex-wrap items-center gap-2">
        <div className="min-w-0">
          <h1 className="flex items-center gap-1.5 text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            <CalendarClock size={15} className="text-[var(--accent-primary)]" />
            定时录制
          </h1>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            按时间表自动录制直播频道，到点开始、到时长自动停止并保存
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            icon={<Clock size={12} />}
            onClick={() => void schedules.refetch()}
          >
            刷新
          </Button>
          <Button size="sm" variant="primary" icon={<Plus size={12} />} onClick={openCreate}>
            新建定时任务
          </Button>
        </div>
      </header>

      {schedules.isPending ? (
        <div className="flex flex-col gap-1.5">
          {Array.from({ length: 3 }, (_, index) => (
            <div
              key={index}
              className="h-16 animate-pulse rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
            />
          ))}
        </div>
      ) : schedules.isError ? (
        <Card className="items-center py-8 text-center">
          <p role="alert" className="text-[12px] text-[var(--status-recording)]">
            加载定时任务失败，请刷新重试。
          </p>
          <Button size="sm" variant="secondary" className="mt-3" onClick={() => void schedules.refetch()}>
            重新加载
          </Button>
        </Card>
      ) : list.length === 0 ? (
        <Card className="items-center py-12 text-center">
          <span className="grid h-11 w-11 place-items-center rounded-full bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]">
            <CalendarClock size={19} />
          </span>
          <p className="mt-2 text-[13px] font-medium text-[var(--text-primary)]">还没有定时任务</p>
          <p className="mx-auto mt-1 max-w-[380px] text-[11px] leading-relaxed text-[var(--text-muted)]">
            新建一个定时任务，让 StreamForge 在你指定的时间自动开始录制——适合每天固定的新闻、
            体育赛事或每周的固定节目。
          </p>
          <div className="mt-3 flex items-center gap-1.5">
            <Button size="sm" variant="primary" icon={<Plus size={12} />} onClick={openCreate}>
              新建定时任务
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void navigate('/iptv')}>
              从直播频道创建
            </Button>
          </div>
        </Card>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {list.map((schedule) => {
            const lastMeta =
              schedule.lastStatus === null || schedule.lastStatus === undefined
                ? null
                : LAST_STATUS_META[schedule.lastStatus] ?? null;
            return (
              <li
                key={schedule.id}
                className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
              >
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="min-w-0 truncate text-[13px] font-medium text-[var(--text-primary)]">
                        {schedule.name}
                      </p>
                      <Badge tone={schedule.enabled ? 'success' : 'neutral'}>
                        {schedule.enabled ? '已启用' : '已暂停'}
                      </Badge>
                      <Badge tone="neutral">{TYPE_LABEL[schedule.scheduleType]}</Badge>
                      {lastMeta !== null ? (
                        <Badge tone={lastMeta.tone}>上次 {lastMeta.label}</Badge>
                      ) : null}
                    </div>
                    <p className="mt-1 truncate text-[11px] text-[var(--text-secondary)]">
                      {describeSchedule(schedule)}
                    </p>
                    <p
                      className="mt-0.5 truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]"
                      title={schedule.url}
                    >
                      {truncateMiddle(schedule.url, 72)}
                    </p>
                    {schedule.lastError !== null && schedule.lastError !== undefined ? (
                      <p className="mt-1 line-clamp-2 rounded-[var(--radius-xs)] bg-[var(--status-recording-soft)] px-1.5 py-1 text-[10px] leading-snug text-[var(--status-recording)]">
                        {schedule.lastError}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <span className="text-[11px] tabular-nums text-[var(--text-secondary)]">
                      下次 {nextRunLabel(schedule)}
                    </span>
                    {schedule.lastRunAt !== null && schedule.lastRunAt !== undefined ? (
                      <span className="text-[10px] tabular-nums text-[var(--text-muted)]">
                        上次 {formatDateTime(schedule.lastRunAt, schedule.timezone)}
                      </span>
                    ) : null}
                    <div className="flex items-center gap-0.5">
                      <Switch
                        checked={schedule.enabled}
                        onChange={() => toggleEnabled(schedule)}
                        ariaLabel={schedule.enabled ? `暂停 ${schedule.name}` : `启用 ${schedule.name}`}
                        disabled={updateSchedule.isPending}
                      />
                      <IconButton
                        label="立即执行一次"
                        size="sm"
                        disabled={runNow.isPending}
                        onClick={() => triggerNow(schedule)}
                      >
                        <CirclePlay size={13} />
                      </IconButton>
                      {schedule.lastTaskId !== null && schedule.lastTaskId !== undefined ? (
                        <IconButton
                          label="查看上次录制的日志"
                          size="sm"
                          onClick={() => viewLogs(schedule.lastTaskId as string)}
                        >
                          <TerminalSquare size={13} />
                        </IconButton>
                      ) : null}
                      <IconButton label="编辑" size="sm" onClick={() => openEdit(schedule)}>
                        <Pencil size={13} />
                      </IconButton>
                      <IconButton
                        label="删除"
                        size="sm"
                        className={cn('hover:text-[var(--status-recording)]')}
                        onClick={() => setDeleting(schedule)}
                      >
                        <Trash2 size={13} />
                      </IconButton>
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <ScheduleDialog
        open={dialogOpen}
        onClose={() => {
          setDialogOpen(false);
          setEditing(null);
        }}
        editing={editing}
      />

      <ConfirmDialog
        open={deleting !== null}
        title="删除定时任务"
        tone="danger"
        confirmLabel="删除"
        loading={deleteSchedule.isPending}
        message={
          <>
            将删除定时任务 <strong>{deleting?.name}</strong>。已经录制并保存的文件不会被删除。
          </>
        }
        onConfirm={remove}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
