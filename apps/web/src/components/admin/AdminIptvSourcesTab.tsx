/**
 * `AdminIptvSourcesTab` — manage global IPTV subscription sources.
 *
 * Lets an administrator enable IPTV on the whole instance, create / edit /
 * delete sources, toggle them, and trigger a channel sync. Lives inside the
 * admin console as the "IPTV 订阅源" tab.
 */

import { useState } from 'react';
import { AlertTriangle, DownloadCloud, Pencil, Plus, RefreshCw, RotateCcw, ShieldCheck, Trash2 } from 'lucide-react';
import type { IptvSource } from '@m3u8-studio/shared';

import {
  useAdminIptvSources,
  useDeleteIptvSource,
  useIptvHealthCheckStatus,
  useRefreshIptvSource,
  useRestoreIptvSourceChannels,
  useSeedDefaultIptvSources,
  useStartIptvHealthCheck,
  useSystemSettings,
  useUpdateIptvSource,
  useUpdateSystemSettings,
} from '@/hooks/queries';
import { cn, formatDateTime } from '@/lib/utils';
import { Badge } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Switch } from '@/components/ui/Form';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { IptvSourceDialog } from '@/components/iptv/IptvSourceDialog';
import { toast } from '@/stores/uiStore';

const SYNC_META: Record<string, { label: string; tone: 'neutral' | 'warning' | 'success' | 'recording' }> = {
  idle: { label: '未同步', tone: 'neutral' },
  syncing: { label: '同步中', tone: 'warning' },
  success: { label: '已同步', tone: 'success' },
  failed: { label: '同步失败', tone: 'recording' },
};
const SYNC_DEFAULT = { label: '未同步', tone: 'neutral' } as const;

export function AdminIptvSourcesTab(): React.JSX.Element {
  const sources = useAdminIptvSources();
  const settings = useSystemSettings();
  const updateSettings = useUpdateSystemSettings();
  const updateSource = useUpdateIptvSource();
  const deleteSource = useDeleteIptvSource();
  const refreshSource = useRefreshIptvSource();
  const seedDefaults = useSeedDefaultIptvSources();
  const startHealthCheck = useStartIptvHealthCheck();
  const restoreChannels = useRestoreIptvSourceChannels();
  const healthCheck = useIptvHealthCheckStatus({ enabled: settings.data?.iptvEnabled !== false });
  const activeJob = healthCheck.data?.job ?? null;
  const checking = activeJob?.status === 'running';

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<IptvSource | null>(null);
  const [deleting, setDeleting] = useState<IptvSource | null>(null);

  const list = sources.data ?? [];
  const iptvEnabled = settings.data?.iptvEnabled !== false;

  const enableIptv = (): void => {
    void updateSettings
      .mutateAsync({ iptvEnabled: true })
      .then(() => toast.success('IPTV 功能已启用'))
      .catch((error: unknown) => toast.error('启用失败', error instanceof Error ? error.message : undefined));
  };

  const openCreate = (): void => {
    setEditing(null);
    setDialogOpen(true);
  };

  /** Idempotently add the five verified built-in subscriptions. */
  const importDefaults = (): void => {
    void seedDefaults
      .mutateAsync()
      .then((result) => {
        toast.success(
          result.added > 0 ? `已导入 ${result.added} 个默认订阅源` : '默认订阅源已全部存在',
          result.added > 0 ? '同步按钮可立即拉取频道' : undefined,
        );
      })
      .catch((error: unknown) =>
        toast.error('导入失败', error instanceof Error ? error.message : undefined),
      );
  };

  const sync = (source: IptvSource): void => {
    void refreshSource
      .mutateAsync(source.id)
      .then(() => toast.success('频道同步完成', source.name))
      .catch((error: unknown) => toast.error('同步失败', error instanceof Error ? error.message : undefined));
  };

  /** Fast availability sweep; dead channels are disabled as it progresses. */
  const verify = (source: IptvSource | null): void => {
    void startHealthCheck
      .mutateAsync({
        ...(source === null ? {} : { sourceId: source.id }),
        excludeUnavailable: true,
      })
      .then((job) => toast.success('开始验证频道可用性', `${job.total} 个频道`))
      .catch((error: unknown) =>
        toast.error('无法开始验证', error instanceof Error ? error.message : undefined),
      );
  };

  const restore = (source: IptvSource): void => {
    void restoreChannels
      .mutateAsync(source.id)
      .then((result) =>
        toast.success(
          result.restored > 0 ? `已恢复 ${result.restored} 个频道` : '没有需要恢复的频道',
          source.name,
        ),
      )
      .catch((error: unknown) => toast.error('恢复失败', error instanceof Error ? error.message : undefined));
  };

  return (
    <div className="flex flex-col gap-2">
      {!iptvEnabled ? (
        <Card className="flex-row items-center gap-2 border-[var(--status-warning)]/40">
          <AlertTriangle size={16} className="shrink-0 text-[var(--status-warning)]" />
          <p className="min-w-0 flex-1 text-[11px] leading-snug text-[var(--text-secondary)]">
            IPTV 功能当前处于关闭状态，频道页面不可用。启用后即可新增订阅源与同步频道。
          </p>
          <Button
            size="sm"
            variant="primary"
            loading={updateSettings.isPending}
            onClick={enableIptv}
          >
            立即启用 IPTV 功能
          </Button>
        </Card>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        <p className="text-[11px] text-[var(--text-muted)]">全站 IPTV 订阅源（对所有开放权限的用户组可见）</p>
        <Button
          size="sm"
          variant="ghost"
          icon={<RefreshCw size={12} />}
          className="ml-auto"
          loading={sources.isFetching}
          onClick={() => void sources.refetch()}
        >
          刷新
        </Button>
        <Button
          size="sm"
          variant="secondary"
          icon={<ShieldCheck size={12} />}
          loading={startHealthCheck.isPending}
          disabled={!iptvEnabled || list.length === 0 || checking === true}
          onClick={() => verify(null)}
        >
          全部快速验源
        </Button>
        <Button
          size="sm"
          variant="secondary"
          icon={<DownloadCloud size={12} />}
          loading={seedDefaults.isPending}
          onClick={importDefaults}
        >
          导入默认源
        </Button>
        <Button size="sm" variant="primary" icon={<Plus size={12} />} onClick={openCreate}>
          新增订阅源
        </Button>
      </div>

      {checking && activeJob !== null ? (
        <Card className="flex-row items-center gap-2 border-[var(--accent-primary)]/40 bg-[var(--accent-primary-soft)] py-2">
          <ShieldCheck size={14} className="shrink-0 text-[var(--accent-primary)]" />
          <p className="min-w-0 flex-1 truncate text-[11px] text-[var(--text-primary)]">
            正在验证「{activeJob.sourceName ?? '全部订阅源'}」：{activeJob.checked} / {activeJob.total}
            （可用 {activeJob.online}，已排除 {activeJob.excluded}）
          </p>
        </Card>
      ) : null}

      {sources.isPending ? (
        <p className="py-6 text-center text-[11px] text-[var(--text-muted)]">正在加载订阅源…</p>
      ) : sources.isError ? (
        <p role="alert" className="py-6 text-center text-[12px] text-[var(--status-recording)]">加载订阅源失败，请刷新重试。</p>
      ) : list.length === 0 ? (
        <Card className="items-center py-10 text-center">
          <p className="text-[12px] font-medium text-[var(--text-primary)]">还没有 IPTV 订阅源</p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">添加一个 M3U/TXT/Xtream 源以开始</p>
          <div className="mt-3 flex items-center gap-1.5">
            <Button size="sm" variant="primary" icon={<Plus size={12} />} onClick={openCreate}>
              新增订阅源
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon={<DownloadCloud size={12} />}
              loading={seedDefaults.isPending}
              onClick={importDefaults}
            >
              导入默认源
            </Button>
          </div>
        </Card>
      ) : (
        <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <table className="w-full min-w-[640px] border-collapse">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
                {['名称 / 地址', '类型', '频道', '状态', '启用', '操作'].map((label) => (
                  <th
                    key={label}
                    scope="col"
                    className={cn(
                      'px-2 py-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-[var(--text-muted)]',
                      label === '操作' || label === '启用' ? 'text-right' : 'text-left',
                    )}
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {list.map((source) => {
                const syncMeta = SYNC_META[source.syncStatus ?? 'idle'] ?? SYNC_DEFAULT;
                return (
                  <tr key={source.id} className="border-b border-[var(--border-subtle)] last:border-b-0 hover:bg-[var(--bg-canvas)]">
                    <td className="px-2 py-2">
                      <p className="truncate text-[12px] font-medium text-[var(--text-primary)]" title={source.name}>
                        {source.name}
                      </p>
                      <p className="max-w-[260px] truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]" title={source.url ?? ''}>
                        {source.url ?? '（无地址）'}
                      </p>
                    </td>
                    <td className="px-2 py-2">
                      <Badge tone="neutral">{(source.type ?? 'm3u').toUpperCase()}</Badge>
                    </td>
                    <td className="px-2 py-2 text-[11px] tabular-nums text-[var(--text-secondary)]">
                      <div>{source.channelCount ?? 0}</div>
                      {(source.disabledChannelCount ?? 0) > 0 ? (
                        <div className="text-[10px] text-[var(--text-muted)]">
                          已排除 {source.disabledChannelCount}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex flex-col gap-0.5">
                        <Badge tone={syncMeta.tone}>{syncMeta.label}</Badge>
                        <span className="text-[10px] text-[var(--text-muted)]">
                          {source.lastSyncedAt ? formatDateTime(source.lastSyncedAt) : '—'}
                        </span>
                        {source.syncStatus === 'failed' && source.lastSyncError ? (
                          <span className="max-w-[180px] truncate text-[10px] text-[var(--status-recording)]" title={source.lastSyncError}>
                            {source.lastSyncError}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-2 py-2 text-right">
                      <Switch
                        checked={source.isEnabled}
                        disabled={updateSource.isPending}
                        onChange={(checked) =>
                          void updateSource.mutateAsync({ id: source.id, body: { isEnabled: checked } })
                            .catch((error: Error) => toast.error('更新订阅源失败', error.message))
                        }
                        aria-label={`${source.isEnabled ? '停用' : '启用'} ${source.name}`}
                      />
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex items-center justify-end gap-0.5">
                        <IconButton
                          label="快速验证可用性"
                          size="sm"
                          disabled={!iptvEnabled || !source.isEnabled || checking === true}
                          onClick={() => verify(source)}
                        >
                          <ShieldCheck size={12} />
                        </IconButton>
                        {(source.disabledChannelCount ?? 0) > 0 ? (
                          <IconButton
                            label={`恢复已排除的 ${source.disabledChannelCount} 个频道`}
                            size="sm"
                            disabled={!iptvEnabled || checking === true || restoreChannels.isPending}
                            onClick={() => restore(source)}
                          >
                            <RotateCcw size={12} />
                          </IconButton>
                        ) : null}
                        <IconButton label="立即同步" size="sm" disabled={!iptvEnabled || !source.isEnabled || refreshSource.isPending || checking === true} onClick={() => sync(source)}>
                          <RefreshCw size={12} />
                        </IconButton>
                        <IconButton label="编辑订阅源" size="sm" onClick={() => { setEditing(source); setDialogOpen(true); }}>
                          <Pencil size={12} />
                        </IconButton>
                        <IconButton
                          label="删除订阅源"
                          size="sm"
                          className="hover:text-[var(--status-recording)]"
                          onClick={() => setDeleting(source)}
                        >
                          <Trash2 size={12} />
                        </IconButton>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <IptvSourceDialog
        open={dialogOpen}
        onClose={() => {
          setDialogOpen(false);
          setEditing(null);
        }}
        source={editing}
      />

      <ConfirmDialog
        open={deleting !== null}
        title="删除订阅源"
        tone="danger"
        message={
          <>
            将删除订阅源 <strong>{deleting?.name}</strong> 及其全部频道。此操作无法撤销。
          </>
        }
        confirmLabel="删除"
        loading={deleteSource.isPending}
        onConfirm={() => {
          const target = deleting;
          if (target === null) return;
          void deleteSource.mutateAsync(target.id)
            .then(() => setDeleting(null))
            .catch((error: Error) => toast.error('删除订阅源失败', error.message));
        }}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
