/**
 * `StatusCapsules` — the tasks-page header strip.
 *
 * Three live capsules, right-aligned next to the theme toggle:
 *   ● 并发 2/4      Σ 12.4 MB/s      磁盘剩余 421 GB
 *
 * Data comes from `GET /api/tasks/stats` (5s poll) plus WS-driven invalidation, so
 * the numbers stay honest without hammering the server.
 */

import { Activity, Gauge, HardDrive } from 'lucide-react';

import { cn, formatBytes, formatSpeed } from '@/lib/utils';
import type { TaskStats } from '@/lib/api';

export interface StatusCapsulesProps {
  stats: TaskStats | undefined;
  /** `false` while the socket is reconnecting — renders the numbers dimmed. */
  live?: boolean;
  className?: string;
}

function Capsule({
  icon,
  label,
  value,
  tone = 'neutral',
  title,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  tone?: 'neutral' | 'success' | 'warning' | 'recording' | 'info';
  title?: string;
}) {
  const valueColor =
    tone === 'success'
      ? 'text-[var(--status-success)]'
      : tone === 'warning'
        ? 'text-[var(--status-warning)]'
        : tone === 'recording'
          ? 'text-[var(--status-recording)]'
          : tone === 'info'
            ? 'text-[var(--status-info)]'
            : 'text-[var(--text-primary)]';

  return (
    <div
      title={title}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 py-1',
        'border-[var(--border-subtle)] bg-[var(--bg-canvas)]',
      )}
    >
      <span className="shrink-0 text-[var(--text-muted)]">{icon}</span>
      <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-muted)]">
        {label}
      </span>
      <span className={cn('text-[11px] font-semibold tabular-nums', valueColor)}>{value}</span>
    </div>
  );
}

export function StatusCapsules({ stats, live = true, className }: StatusCapsulesProps) {
  const running = stats?.runningCount ?? 0;
  const queued = stats?.queuedCount ?? 0;
  const limit = stats?.concurrentLimit ?? 0;
  const speed = stats?.totalSpeedBytesPerSecond ?? 0;
  const diskFree = stats?.diskFreeBytes ?? null;
  const diskTotal = stats?.diskTotalBytes ?? null;

  const concurrencyTone =
    limit > 0 && running >= limit ? 'warning' : running > 0 ? 'success' : 'neutral';

  const diskTone =
    diskFree === null
      ? 'neutral'
      : diskFree < 2 * 1024 * 1024 * 1024
        ? 'recording'
        : diskFree < 10 * 1024 * 1024 * 1024
          ? 'warning'
          : 'neutral';

  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', !live && 'opacity-60', className)}>
      <Capsule
        icon={<Activity size={12} />}
        label="并发"
        value={`${running}/${limit || '—'}${queued > 0 ? ` · 排队 ${queued}` : ''}`}
        tone={concurrencyTone}
        title={`正在录制 ${running} 个任务，排队 ${queued} 个，服务器并发上限 ${limit}`}
      />
      <Capsule
        icon={<Gauge size={12} />}
        label="总速率"
        value={formatSpeed(speed)}
        tone={speed > 0 ? 'info' : 'neutral'}
        title="所有运行中任务的下行速率之和"
      />
      <Capsule
        icon={<HardDrive size={12} />}
        label="磁盘剩余"
        value={diskFree === null ? '未知' : formatBytes(diskFree)}
        tone={diskTone}
        title={
          diskTotal === null
            ? '服务器未上报磁盘容量'
            : `总容量 ${formatBytes(diskTotal)}，剩余 ${formatBytes(diskFree ?? 0)}`
        }
      />
    </div>
  );
}
