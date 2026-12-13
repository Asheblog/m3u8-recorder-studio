/**
 * `Badge` / `StatusPill` / `ProgressBar` — status vocabulary.
 *
 * Every task state, health level and audit result in the UI is expressed with
 * one of these, so "what does green mean" is answered in exactly one file.
 */

import type { ReactNode } from 'react';
import type { TaskStatus } from '@m3u8-studio/shared';

import { cn, clampPercent } from '@/lib/utils';

export type BadgeTone = 'neutral' | 'recording' | 'success' | 'warning' | 'info' | 'accent';

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'bg-[var(--status-neutral-soft)] text-[var(--text-secondary)] border-transparent',
  recording:
    'bg-[var(--status-recording-soft)] text-[var(--status-recording)] border-[var(--status-recording)]/25',
  success: 'bg-[var(--status-success-soft)] text-[var(--status-success)] border-[var(--status-success)]/25',
  warning: 'bg-[var(--status-warning-soft)] text-[var(--status-warning)] border-[var(--status-warning)]/25',
  info: 'bg-[var(--status-info-soft)] text-[var(--status-info)] border-[var(--status-info)]/25',
  accent: 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border-[var(--accent-primary)]/25',
};

export interface BadgeProps {
  tone?: BadgeTone;
  children: ReactNode;
  icon?: ReactNode;
  /** Renders the tone dot before the label. */
  dot?: boolean;
  className?: string;
  title?: string;
}

export function Badge({ tone = 'neutral', children, icon, dot = false, className, title }: BadgeProps) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex items-center gap-1 rounded-[var(--radius-pill)] border px-2 py-[2px]',
        'text-[11px] font-medium leading-[16px] whitespace-nowrap',
        TONE_CLASSES[tone],
        className,
      )}
    >
      {dot ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden /> : null}
      {icon}
      {children}
    </span>
  );
}

/* -------------------------------------------------------------------------- */
/* Task status                                                               */
/* -------------------------------------------------------------------------- */

const TASK_STATUS_META: Record<
  TaskStatus,
  { label: string; tone: BadgeTone; animate: boolean }
> = {
  queued: { label: '排队中', tone: 'info', animate: false },
  running: { label: '录制中', tone: 'recording', animate: true },
  muxing: { label: '合并中', tone: 'warning', animate: true },
  completed: { label: '已完成', tone: 'success', animate: false },
  failed: { label: '失败', tone: 'recording', animate: false },
  cancelled: { label: '已取消', tone: 'neutral', animate: false },
};

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  queued: TASK_STATUS_META.queued.label,
  running: TASK_STATUS_META.running.label,
  muxing: TASK_STATUS_META.muxing.label,
  completed: TASK_STATUS_META.completed.label,
  failed: TASK_STATUS_META.failed.label,
  cancelled: TASK_STATUS_META.cancelled.label,
};

/**
 * Phase-specific label so `running` does not read as a generic "录制中".
 *
 * Users care about *what* is happening: capturing a live stream with no known end
 * ("直播录制"), a capped window ("定时录制"), FFmpeg finalising ("封装中") or a plain
 * playlist download ("下载中").
 */
export type TaskPhaseLabel = 'live-open' | 'live-limited' | 'muxing' | 'vod';

const TASK_PHASE_META: Record<TaskPhaseLabel, { label: string; tone: BadgeTone }> = {
  'live-open': { label: '直播录制', tone: 'recording' },
  'live-limited': { label: '定时录制', tone: 'recording' },
  muxing: { label: '封装中', tone: 'warning' },
  vod: { label: '下载中', tone: 'info' },
};

/** Status chip for a recording task; `running`/`muxing` pulse. */
export function TaskStatusPill({
  status,
  phase,
  className,
}: {
  status: TaskStatus;
  /** Only applied while the task is actually active. */
  phase?: TaskPhaseLabel;
  className?: string;
}) {
  const active = status === 'running' || status === 'muxing';
  const phaseMeta = phase !== undefined && active ? TASK_PHASE_META[phase] : null;
  const meta = TASK_STATUS_META[status];
  return (
    <Badge tone={phaseMeta?.tone ?? meta.tone} className={className}>
      <span
        className={cn('h-1.5 w-1.5 rounded-full bg-current', meta.animate && 'sf-recording-dot')}
        aria-hidden
      />
      {phaseMeta?.label ?? meta.label}
    </Badge>
  );
}

/* -------------------------------------------------------------------------- */
/* Progress                                                                  */
/* -------------------------------------------------------------------------- */

export interface ProgressBarProps {
  /** 0-100. */
  value: number | null | undefined;
  /** Height in px. */
  size?: number;
  /** Fill colour override (defaults to the accent gradient). */
  tone?: 'accent' | 'success' | 'recording' | 'warning';
  label?: ReactNode;
  /** Shows `NN%` on the right when `label` is omitted. */
  showValue?: boolean;
  className?: string;
  animated?: boolean;
  /**
   * Unknown duration. Renders a sweeping highlight instead of a fill width —
   * correct for an unlimited live recording and for the FFmpeg muxing phase.
   */
  indeterminate?: boolean;
}

const FILL_CLASSES: Record<NonNullable<ProgressBarProps['tone']>, string> = {
  accent: 'bg-[var(--accent-primary)]',
  success: 'bg-[var(--status-success)]',
  recording: 'bg-[var(--status-recording)]',
  warning: 'bg-[var(--status-warning)]',
};

export function ProgressBar({
  value,
  size = 6,
  tone = 'accent',
  label,
  showValue = false,
  className,
  animated = false,
  indeterminate = false,
}: ProgressBarProps) {
  const percent = clampPercent(value);
  return (
    <div className={cn('w-full', className)}>
      {label !== undefined || showValue ? (
        <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
          <span className="truncate">{label}</span>
          {showValue && !indeterminate ? (
            <span className="tabular-nums">{Math.round(percent)}%</span>
          ) : null}
        </div>
      ) : null}
      <div
        role="progressbar"
        aria-valuenow={indeterminate ? undefined : Math.round(percent)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={indeterminate ? (typeof label === 'string' ? label : '进行中') : undefined}
        className="w-full overflow-hidden rounded-[var(--radius-pill)] bg-[var(--status-neutral-soft)]"
        style={{ height: size }}
      >
        <div
          className={cn(
            'h-full rounded-[var(--radius-pill)] transition-[width] duration-300 ease-[var(--ease-out)]',
            FILL_CLASSES[tone],
            animated && 'sf-shimmer',
            indeterminate && 'sf-progress-indeterminate',
          )}
          style={indeterminate ? undefined : { width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Two-segment storage bar: finished files + temporary segments, against quota.
 *
 * Used on the files page and in the sidebar quota footer. When the quota is
 * unlimited (`quotaBytes === null`) the bar switches to a "used only" scale and
 * `label` explains it.
 */
export function StorageBar({
  usedBytes,
  temporaryBytes = 0,
  quotaBytes,
  usedLabel,
  quotaLabel,
  size = 8,
  className,
}: {
  usedBytes: number;
  temporaryBytes?: number;
  quotaBytes: number | null;
  usedLabel: string;
  quotaLabel: string;
  size?: number;
  className?: string;
}) {
  const total = usedBytes + temporaryBytes;
  const denominator = quotaBytes !== null && quotaBytes > 0 ? quotaBytes : null;
  const finishedPercent = denominator === null ? 0 : clampPercent((usedBytes / denominator) * 100);
  const tempPercent = denominator === null ? 0 : clampPercent((temporaryBytes / denominator) * 100);
  const overflow = denominator !== null && total > denominator;

  return (
    <div className={cn('w-full', className)}>
      <div className="mb-1.5 flex items-baseline justify-between gap-2 text-[11px]">
        <span className="tabular-nums text-[var(--text-secondary)]">{usedLabel}</span>
        <span className="tabular-nums text-[var(--text-muted)]">{quotaLabel}</span>
      </div>
      <div
        role="progressbar"
        aria-valuenow={Math.round(denominator === null ? 0 : (total / denominator) * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
        className="flex w-full overflow-hidden rounded-[var(--radius-pill)] bg-[var(--status-neutral-soft)]"
        style={{ height: size }}
      >
        {denominator === null ? (
          <div className="h-full w-full bg-[var(--accent-primary)]/35" />
        ) : (
          <>
            <div
              className="h-full bg-[var(--accent-primary)] transition-[width] duration-300 ease-[var(--ease-out)]"
              style={{ width: `${finishedPercent}%` }}
            />
            <div
              className="h-full bg-[var(--status-warning)] transition-[width] duration-300 ease-[var(--ease-out)]"
              style={{ width: `${tempPercent}%` }}
            />
          </>
        )}
      </div>
      {overflow ? (
        <p className="mt-1 text-[10px] text-[var(--status-recording)]">已超出配额，新的录制将被拒绝</p>
      ) : null}
    </div>
  );
}

/** Tiny legend row matching `StorageBar` colours. */
export function StorageLegend({
  finishedLabel,
  tempLabel,
  className,
}: {
  finishedLabel: string;
  tempLabel: string;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-wrap items-center gap-3 text-[10px] text-[var(--text-muted)]', className)}>
      <span className="inline-flex items-center gap-1">
        <span className="h-2 w-2 rounded-[2px] bg-[var(--accent-primary)]" aria-hidden />
        {finishedLabel}
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="h-2 w-2 rounded-[2px] bg-[var(--status-warning)]" aria-hidden />
        {tempLabel}
      </span>
    </div>
  );
}
