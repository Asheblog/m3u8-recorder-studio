/**
 * `AdminStorageTab` — global file library + temp segment dirs + maintenance.
 *
 * Two sub-views behind a segmented toggle:
 *   - 全站录制文件: every user's finished media, deletable by an admin.
 *   - 临时分片目录: in-progress recording temp dirs, with an "active" guard.
 * Plus a one-click maintenance cleanup for orphaned temp dirs.
 */

import { useState } from 'react';
import { Eraser, RefreshCw, Search, Trash2 } from 'lucide-react';

import {
  useAdminDeleteFile,
  useAdminDeleteTempDir,
  useAdminFiles,
  useAdminMaintenanceCleanup,
  useAdminTempDirs,
} from '@/hooks/queries';
import { cn, formatBytes, formatDateTime, truncateMiddle } from '@/lib/utils';
import { Badge } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Input, Select } from '@/components/ui/Form';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { toast } from '@/stores/uiStore';

type SubTab = 'files' | 'temp';

const EXTENSION_OPTIONS = [
  { value: '', label: '全部格式' },
  { value: 'mp4', label: 'MP4' },
  { value: 'mkv', label: 'MKV' },
  { value: 'ts', label: 'TS' },
];

const SORT_OPTIONS = [
  { value: 'newest', label: '最新创建' },
  { value: 'largest', label: '体积最大' },
  { value: 'name', label: '名称 A→Z' },
];
const PAGE_SIZE = 50;

export function AdminStorageTab(): React.JSX.Element {
  const [sub, setSub] = useState<SubTab>('files');
  const cleanup = useAdminMaintenanceCleanup();

  const [confirmCleanup, setConfirmCleanup] = useState(false);

  const runCleanup = (): void => {
    void cleanup
      .mutateAsync()
      .then((result) =>
        toast.success(
          '维护清理完成',
          `释放 ${formatBytes(result.freedBytes)} · 清理 ${result.removedDirs} 个目录 · 审计 ${result.prunedAuditRows} 行`,
        ),
      )
      .catch((error: unknown) => toast.error('清理失败', error instanceof Error ? error.message : undefined))
      .finally(() => setConfirmCleanup(false));
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="inline-flex items-center rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
          <button
            type="button"
            onClick={() => setSub('files')}
            className={cn(
              'rounded-[var(--radius-xs)] px-2.5 py-1 text-[12px] transition-colors',
              sub === 'files' ? 'bg-[var(--accent-primary-soft)] font-medium text-[var(--accent-primary)]' : 'text-[var(--text-secondary)]',
            )}
          >
            全站录制文件
          </button>
          <button
            type="button"
            onClick={() => setSub('temp')}
            className={cn(
              'rounded-[var(--radius-xs)] px-2.5 py-1 text-[12px] transition-colors',
              sub === 'temp' ? 'bg-[var(--accent-primary-soft)] font-medium text-[var(--accent-primary)]' : 'text-[var(--text-secondary)]',
            )}
          >
            临时分片目录
          </button>
        </div>
        <Button
          size="sm"
          variant="secondary"
          icon={<Eraser size={12} />}
          className="ml-auto"
          loading={cleanup.isPending}
          onClick={() => setConfirmCleanup(true)}
        >
          一键维护清理
        </Button>
      </div>

      {sub === 'files' ? <AdminFilesView /> : <AdminTempDirsView />}

      <ConfirmDialog
        open={confirmCleanup}
        title="一键维护清理"
        message="将清理所有不再被进行中任务引用的临时分片目录，并修剪过期的审计日志与下载票据。正在录制的任务不会受影响。"
        confirmLabel="立即清理"
        loading={cleanup.isPending}
        onConfirm={runCleanup}
        onCancel={() => setConfirmCleanup(false)}
      />
    </div>
  );
}

function AdminFilesView(): React.JSX.Element {
  const [searchInput, setSearchInput] = useState('');
  const [q, setQ] = useState('');
  const [extension, setExtension] = useState('');
  const [sort, setSort] = useState<'newest' | 'largest' | 'name'>('newest');
  const [page, setPage] = useState(0);
  const [target, setTarget] = useState<{ id: string; name: string } | null>(null);

  const files = useAdminFiles({ q, extension, sort, offset: page * PAGE_SIZE, limit: PAGE_SIZE + 1 });
  const deleteFile = useAdminDeleteFile();
  const list = files.data?.slice(0, PAGE_SIZE) ?? [];
  const search = (): void => {
    setQ(searchInput.trim());
    setPage(0);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          value={searchInput}
          onChange={(event) => setSearchInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') search();
          }}
          onBlur={() => { if (q !== searchInput.trim()) search(); }}
          placeholder="搜索文件名…（回车确认）"
          leading={<Search size={13} />}
          className="!h-8 !w-full !text-[12px] sm:!w-[220px]"
        />
        <Select value={extension} onChange={(event) => { setExtension(event.target.value); setPage(0); }} options={EXTENSION_OPTIONS} aria-label="文件格式" className="!h-8 !w-[112px] !text-[12px]" />
        <Select value={sort} onChange={(event) => { setSort(event.target.value as typeof sort); setPage(0); }} options={SORT_OPTIONS} aria-label="文件排序" className="!h-8 !w-[126px] !text-[12px]" />
        <Button size="sm" variant="ghost" icon={<RefreshCw size={12} />} className="ml-auto" loading={files.isFetching} onClick={() => void files.refetch()}>
          刷新
        </Button>
        <span className="text-[10px] tabular-nums text-[var(--text-muted)]">本页 {list.length} 个文件</span>
      </div>

      <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <table className="w-full min-w-[680px] border-collapse">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {['文件', '归属用户', '格式', '大小', '创建时间', '操作'].map((label) => (
                <th key={label} scope="col" className={cn('px-2 py-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-[var(--text-muted)]', label === '操作' ? 'text-right' : 'text-left')}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {list.map((file) => (
              <tr key={file.id} className="border-b border-[var(--border-subtle)] last:border-b-0 hover:bg-[var(--bg-canvas)]">
                <td className="px-2 py-2">
                  <p className="max-w-[260px] truncate text-[12px] font-medium text-[var(--text-primary)]" title={file.name}>{file.name}</p>
                  <p className="max-w-[260px] truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]">{truncateMiddle(file.relativePath, 48)}</p>
                </td>
                <td className="px-2 py-2 text-[11px] text-[var(--text-secondary)]">{file.username ?? file.userId.slice(0, 8)}</td>
                <td className="px-2 py-2"><Badge tone="neutral">{(file.extension ?? 'bin').toUpperCase()}</Badge></td>
                <td className="px-2 py-2 text-[11px] tabular-nums text-[var(--text-secondary)]">{file.formattedSize ?? formatBytes(file.sizeBytes)}</td>
                <td className="px-2 py-2 text-[11px] text-[var(--text-muted)]">{formatDateTime(file.createdAt)}</td>
                <td className="px-2 py-2 text-right">
                  <IconButton label="删除文件" size="sm" className="hover:text-[var(--status-recording)]" onClick={() => setTarget({ id: file.id, name: file.name })}>
                    <Trash2 size={12} />
                  </IconButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {files.isError ? (
          <p role="alert" className="px-3 py-6 text-center text-[11px] text-[var(--status-recording)]">加载失败：{files.error.message}</p>
        ) : files.isPending ? (
          <p className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">正在加载文件…</p>
        ) : list.length === 0 ? (
          <p className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">没有文件</p>
        ) : null}
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={page === 0 || files.isPlaceholderData} onClick={() => setPage(page - 1)}>上一页</Button>
        <span className="text-[11px] text-[var(--text-muted)]">第 {page + 1} 页</span>
        <Button size="sm" variant="ghost" disabled={(files.data?.length ?? 0) <= PAGE_SIZE || files.isPlaceholderData} onClick={() => setPage(page + 1)}>下一页</Button>
      </div>

      <ConfirmDialog
        open={target !== null}
        title="删除文件"
        tone="danger"
        message={<>将永久删除 <strong>{target?.name}</strong>。此操作无法撤销。</>}
        confirmLabel="删除"
        loading={deleteFile.isPending}
        onConfirm={() => {
          const t = target;
          if (t === null) return;
          void deleteFile.mutateAsync(t.id)
            .then(() => { if (page > 0 && list.length === 1) setPage(page - 1); })
            .catch((error: unknown) => toast.error('删除失败', error instanceof Error ? error.message : undefined))
            .finally(() => setTarget(null));
        }}
        onCancel={() => setTarget(null)}
      />
    </div>
  );
}

function AdminTempDirsView(): React.JSX.Element {
  const dirs = useAdminTempDirs();
  const del = useAdminDeleteTempDir();
  const [target, setTarget] = useState<{ userId: string; taskId: string; label: string } | null>(null);
  const list = dirs.data ?? [];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <p className="text-[11px] text-[var(--text-muted)]">进行中任务的临时分片不会被删除</p>
        <Button size="sm" variant="ghost" icon={<RefreshCw size={12} />} className="ml-auto" loading={dirs.isFetching} onClick={() => void dirs.refetch()}>
          刷新
        </Button>
        <span className="text-[10px] tabular-nums text-[var(--text-muted)]">{list.length} 个目录</span>
      </div>

      <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <table className="w-full min-w-[640px] border-collapse">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {['用户 / 任务', '状态', '大小', '更新时间', '操作'].map((label) => (
                <th key={label} scope="col" className={cn('px-2 py-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-[var(--text-muted)]', label === '操作' ? 'text-right' : 'text-left')}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {list.map((dir) => (
              <tr key={dir.relativePath} className="border-b border-[var(--border-subtle)] last:border-b-0 hover:bg-[var(--bg-canvas)]">
                <td className="px-2 py-2">
                  <p className="truncate text-[12px] text-[var(--text-primary)]">{dir.username ?? dir.userId.slice(0, 8)} · {dir.taskTitle ?? dir.taskId.slice(0, 8)}</p>
                  <p className="truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]">{dir.relativePath}</p>
                </td>
                <td className="px-2 py-2">
                  <Badge tone={dir.active ? 'recording' : 'neutral'}>{dir.active ? '进行中' : (dir.taskStatus ?? '已停止')}</Badge>
                </td>
                <td className="px-2 py-2 text-[11px] tabular-nums text-[var(--text-secondary)]">{formatBytes(dir.sizeBytes)}</td>
                <td className="px-2 py-2 text-[11px] text-[var(--text-muted)]">{formatDateTime(dir.updatedAt)}</td>
                <td className="px-2 py-2 text-right">
                  <IconButton
                    label="删除临时目录"
                    size="sm"
                    disabled={dir.active}
                    className="hover:text-[var(--status-recording)]"
                    onClick={() => setTarget({ userId: dir.userId, taskId: dir.taskId, label: dir.relativePath })}
                  >
                    <Trash2 size={12} />
                  </IconButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {dirs.isError ? (
          <p role="alert" className="px-3 py-6 text-center text-[11px] text-[var(--status-recording)]">加载失败：{dirs.error.message}</p>
        ) : dirs.isPending ? (
          <p className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">正在加载…</p>
        ) : list.length === 0 ? (
          <p className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">没有临时分片目录</p>
        ) : null}
      </div>

      <ConfirmDialog
        open={target !== null}
        title="删除临时分片目录"
        tone="danger"
        message={<>将删除 <strong>{target?.label}</strong> 下的所有临时分片。此操作无法撤销。</>}
        confirmLabel="删除"
        loading={del.isPending}
        onConfirm={() => {
          const t = target;
          if (t === null) return;
          void del
            .mutateAsync({ userId: t.userId, taskId: t.taskId })
            .then((r) => {
              if (r.removed) toast.success('已删除', `释放 ${formatBytes(r.freedBytes)}`);
              else toast.info('该目录已不存在');
            })
            .catch((error: unknown) => toast.error('删除失败', error instanceof Error ? error.message : undefined))
            .finally(() => setTarget(null));
        }}
        onCancel={() => setTarget(null)}
      />
    </div>
  );
}
