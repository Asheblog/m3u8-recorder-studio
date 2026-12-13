import { useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import type { IptvHealthCheckJob, IptvHealthCheckStatus } from '@m3u8-studio/shared';

import { useCancelIptvHealthCheck } from '@/hooks/queries';
import { cn } from '@/lib/utils';
import { toast } from '@/stores/uiStore';
import { ProgressBar } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';

const TITLES: Record<IptvHealthCheckStatus, string> = {
  running: '正在验证频道可用性',
  completed: '验证完成',
  cancelled: '验证已停止',
  failed: '验证失败',
};

export function IptvHealthCheckBanner({ job, className }: { job: IptvHealthCheckJob; className?: string }) {
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null);
  const cancel = useCancelIptvHealthCheck();
  const checking = job.status === 'running';
  if (!checking && dismissedJobId === job.id) return null;

  return (
    <div className={cn(
      'rounded-[var(--radius-md)] border px-2.5 py-2',
      checking
        ? 'border-[var(--accent-primary)]/40 bg-[var(--accent-primary-soft)]'
        : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]',
      className,
    )}>
      <div className="flex items-start gap-1.5">
        <ShieldCheck size={13} aria-hidden className="mt-1 shrink-0 text-[var(--accent-primary)]" />
        <p role="status" className="min-w-0 flex-1 break-words text-[12px] text-[var(--text-secondary)]">
          <strong className="font-medium text-[var(--text-primary)]">{TITLES[job.status]}</strong>
          {' · '}{job.sourceName ?? '全部订阅源'}
        </p>
        {checking ? (
          <Button size="sm" variant="ghost" loading={cancel.isPending} onClick={() => {
            void cancel.mutateAsync(job.id).catch((error: Error) => toast.error('停止失败', error.message));
          }}>
            停止验证
          </Button>
        ) : (
          <IconButton label="收起验证结果" size="sm" onClick={() => setDismissedJobId(job.id)}>
            <X size={12} />
          </IconButton>
        )}
      </div>
      {checking && job.total > 0 ? (
        <ProgressBar className="my-1" value={(job.checked / job.total) * 100} size={4} />
      ) : null}
      <p className="mt-1 text-[11px] tabular-nums text-[var(--text-secondary)]">
        已验证 {job.checked} / {job.total} · 可用 {job.online} · 不可用 {job.offline}
        {job.excluded > 0 ? <> · 已排除 {job.excluded}</> : null}
      </p>
      {job.error !== null ? (
        <p role="alert" className="mt-1 break-words text-xs text-[var(--status-recording)]">{job.error}</p>
      ) : null}
    </div>
  );
}
