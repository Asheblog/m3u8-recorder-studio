/**
 * `FilesPage` — media library (`/files`).
 *
 * Sections:
 *   1. Storage header: two-segment bar (finished + temp segments) plus a
 *      "清理孤立临时分片" action wired to `POST /api/files/clean-temp`.
 *   2. Filter row: search, extension, sort.
 *   3. File list — desktop table / mobile cards.
 *   4. Per-file actions: 预览 (inline=1), 下载 (ticket), and — desktop only —
 *      同步到本地 + 调用本地播放器打开 + 在文件夹中显示.
 *
 * Security note: the app never mints a URL that embeds the JWT. Downloads go
 * through `POST /api/files/:id/ticket`, and the returned URL is absolute and
 * self-authorising for ~5 minutes. `window.open` on that URL is safe because the
 * ticket is single-use and short-lived.
 */

import { useMemo, useState } from 'react';
import {
  Download,
  Eye,
  FileVideo,
  FolderOpen,
  HardDrive,
  MonitorPlay,
  Play,
  RefreshCw,
  Search,
  Trash2,
  Trash,
  UploadCloud,
} from 'lucide-react';
import type { MediaFile } from '@m3u8-studio/shared';

import { cn, formatDateTime, formatBytes, truncateMiddle } from '@/lib/utils';
import { badgeToneForExtension } from '@/lib/fileKinds';
import { Badge, StorageBar, StorageLegend } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input, Select } from '@/components/ui/Form';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { ThemeToggle } from '@/components/ThemeToggle';
import { filesApi } from '@/lib/api';
import { useCleanTemp, useDeleteFile, useFiles, useStorageUsage } from '@/hooks/queries';
import { desktopFiles, isDesktop } from '@/lib/desktopBridge';
import { toast } from '@/stores/uiStore';

const EXTENSION_OPTIONS = [
  { value: '', label: '全部格式' },
  { value: 'mp4', label: 'MP4' },
  { value: 'mkv', label: 'MKV' },
  { value: 'ts', label: 'TS' },
];

const SORT_OPTIONS = [
  { value: 'newest', label: '最新创建' },
  { value: 'oldest', label: '最早创建' },
  { value: 'largest', label: '体积最大' },
  { value: 'smallest', label: '体积最小' },
  { value: 'name', label: '名称 A→Z' },
];

export function FilesPage(): React.JSX.Element {
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [extension, setExtension] = useState('');
  const [sortValue, setSortValue] = useState('newest');
  const [deleteTarget, setDeleteTarget] = useState<MediaFile | null>(null);
  const [confirmClean, setConfirmClean] = useState(false);
  const [busyFileId, setBusyFileId] = useState<string | null>(null);

  const desktop = isDesktop();

  const sort = sortValue as 'newest' | 'oldest' | 'largest' | 'smallest' | 'name';

  const files = useFiles({
    ...(search === '' ? {} : { q: search }),
    ...(extension === '' ? {} : { extension }),
    sort,
  });
  const usage = useStorageUsage();
  const deleteFile = useDeleteFile();
  const cleanTemp = useCleanTemp();

  const list = files.data ?? [];

  const usedBytes = usage.data?.usedBytes ?? 0;
  const temporaryBytes = usage.data?.temporaryBytes ?? 0;
  const quotaBytes = usage.data?.quotaBytes ?? null;
  const unlimited = usage.data?.unlimited === true || quotaBytes === null;

  /**
   * Ticket + open.
   *
   * On the desktop the "download" action must show the native save dialog instead
   * of navigating to the ticketed URL (which just handed the file to an external
   * browser with no control over where it landed).
   */
  const openFile = async (file: MediaFile, inline: boolean): Promise<void> => {
    if (!inline && isDesktop()) {
      await syncToLocal(file);
      return;
    }
    const preview = inline ? window.open('about:blank', '_blank') : null;
    if (inline && preview === null) {
      toast.warning('浏览器拦截了预览窗口', '请允许弹出窗口后重试');
      return;
    }
    if (preview !== null) preview.opener = null;
    setBusyFileId(file.id);
    try {
      const ticket = await filesApi.ticket(file.id);
      const url = filesApi.absoluteDownloadUrl(ticket.url, inline);
      if (preview !== null) preview.location.replace(url);
      else window.location.assign(url);
    } catch (error) {
      preview?.close();
      toast.error('获取下载凭证失败', error instanceof Error ? error.message : undefined);
    } finally {
      setBusyFileId(null);
    }
  };

  /** Desktop-only: stream the file into a location the user picks. */
  const syncToLocal = async (file: MediaFile, play = false): Promise<void> => {
    setBusyFileId(file.id);
    try {
      // Native "Save as…" — the user chooses folder *and* file name.
      const picked = await desktopFiles.chooseSaveFile(file.name);
      if (picked === null) return;
      const ticket = await filesApi.ticket(file.id);
      const result = await desktopFiles.downloadToLocal({
        url: filesApi.absoluteDownloadUrl(ticket.url),
        fileName: picked.fileName,
        ticket: ticket.ticket,
        saveDir: picked.saveDir,
      });
      if (result === null) return;
      toast.success('已保存到本地', result.savedPath);
      if (play) await desktopFiles.openWithPlayer({ path: result.savedPath });
    } catch (error) {
      toast.error(play ? '下载或播放失败' : '下载失败', error instanceof Error ? error.message : undefined);
    } finally {
      setBusyFileId(null);
    }
  };

  const remove = async (): Promise<void> => {
    const target = deleteTarget;
    if (target === null) return;
    try {
      await deleteFile.mutateAsync(target.id);
      toast.success('文件已删除', target.name);
    } catch (error) {
      toast.error('删除失败', error instanceof Error ? error.message : undefined);
    } finally {
      setDeleteTarget(null);
    }
  };

  const runCleanup = async (): Promise<void> => {
    try {
      const result = await cleanTemp.mutateAsync();
      toast.success(
        '临时分片已清理',
        `释放 ${formatBytes(result.freedBytes)} · 清理 ${result.removedDirs} 个目录`,
      );
    } catch (error) {
      toast.error('清理失败', error instanceof Error ? error.message : undefined);
    } finally {
      setConfirmClean(false);
    }
  };

  const totalFileSize = useMemo(
    () => list.reduce((total, file) => total + file.sizeBytes, 0),
    [list],
  );

  return (
    <div className="flex flex-col gap-3 px-3 py-3 md:px-5 md:py-4">
      {/* Header ------------------------------------------------------ */}
      <header className="flex flex-wrap items-center gap-2">
        <div className="min-w-0">
          <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">文件库</h1>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            录制成品与临时分片的存储占用，下载均使用一次性签名票据
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw size={12} />}
            loading={files.isFetching}
            onClick={() => void files.refetch()}
          >
            刷新
          </Button>
          <div className="hidden sm:block">
            <ThemeToggle />
          </div>
        </div>
      </header>

      {/* Storage card ------------------------------------------------ */}
      <Card className="gap-2.5">
        <div className="flex items-center gap-1.5">
          <HardDrive size={13} className="text-[var(--accent-primary)]" />
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
            存储占用
          </h2>
          <span className="ml-auto text-[10px] text-[var(--text-muted)]">
            {usage.data?.fileCount ?? 0} 个文件
          </span>
        </div>

        <StorageBar
          usedBytes={usedBytes}
          temporaryBytes={temporaryBytes}
          quotaBytes={unlimited ? null : quotaBytes}
          usedLabel={`成品 ${formatBytes(usedBytes)} + 临时 ${formatBytes(temporaryBytes)}`}
          quotaLabel={unlimited ? '不限配额' : `共 ${formatBytes(quotaBytes ?? 0)}`}
          size={9}
        />

        <StorageLegend
          finishedLabel={`成品 ${formatBytes(usedBytes)}`}
          tempLabel={`临时分片 ${formatBytes(temporaryBytes)}`}
        />

        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
          <Badge tone={temporaryBytes > 0 ? 'warning' : 'neutral'}>
            {temporaryBytes > 0 ? '存在孤立临时分片' : '无临时分片残留'}
          </Badge>
          <Button
            size="sm"
            variant="secondary"
            icon={<Trash size={12} />}
            disabled={temporaryBytes === 0}
            loading={cleanTemp.isPending}
            onClick={() => setConfirmClean(true)}
          >
            清理孤立临时分片
          </Button>
          {!unlimited && quotaBytes !== null && quotaBytes > 0 ? (
            <span className="text-[10px] text-[var(--text-muted)]">
              剩余可用 {formatBytes(Math.max(0, quotaBytes - usedBytes - temporaryBytes))}
            </span>
          ) : null}
        </div>
      </Card>

      {/* Filters ----------------------------------------------------- */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          value={searchInput}
          onChange={(event) => setSearchInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') setSearch(searchInput.trim());
          }}
          onBlur={() => setSearch(searchInput.trim())}
          placeholder="搜索文件名…（回车确认）"
          leading={<Search size={13} />}
          className="!h-8 !w-full !text-[12px] sm:!w-[240px]"
          aria-label="搜索文件"
        />
        <Select
          value={extension}
          onChange={(event) => setExtension(event.target.value)}
          options={EXTENSION_OPTIONS}
          className="!h-8 !w-[112px] !text-[12px]"
          aria-label="按格式筛选"
        />
        <Select
          value={sortValue}
          onChange={(event) => setSortValue(event.target.value)}
          options={SORT_OPTIONS}
          className="!h-8 !w-[126px] !text-[12px]"
          aria-label="排序方式"
        />
        <span className="ml-auto text-[10px] tabular-nums text-[var(--text-muted)]">
          本页 {list.length} 个 · {formatBytes(totalFileSize)}
        </span>
      </div>

      {/* List -------------------------------------------------------- */}
      {files.isError ? (
        <Card className="items-center py-12 text-center">
          <span className="mx-auto grid h-11 w-11 place-items-center rounded-full bg-[var(--status-recording-soft)] text-[var(--status-recording)]">
            <FileVideo size={19} />
          </span>
          <p className="mt-2 text-[13px] font-medium text-[var(--text-primary)]">文件列表加载失败</p>
          <p className="mx-auto mt-1 max-w-[360px] text-[11px] leading-relaxed text-[var(--text-muted)]">
            {files.error instanceof Error ? files.error.message : '未知错误'}
          </p>
          <Button size="sm" variant="secondary" className="mx-auto mt-3" icon={<RefreshCw size={12} />} onClick={() => void files.refetch()}>
            重试
          </Button>
        </Card>
      ) : files.isPending ? (
        <div className="flex flex-col gap-1.5">
          {Array.from({ length: 4 }, (_, index) => (
            <div
              key={index}
              className="h-14 animate-pulse rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
            />
          ))}
        </div>
      ) : list.length === 0 ? (
        <Card className="items-center py-12 text-center">
          <span className="mx-auto grid h-11 w-11 place-items-center rounded-full bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]">
            <FileVideo size={19} />
          </span>
          <p className="mt-2 text-[13px] font-medium text-[var(--text-primary)]">
            {search !== '' || extension !== '' ? '没有匹配的文件' : '文件库还是空的'}
          </p>
          <p className="mx-auto mt-1 max-w-[340px] text-[11px] leading-relaxed text-[var(--text-muted)]">
            {search !== '' || extension !== ''
              ? '试试调整搜索条件或格式筛选'
              : '完成一次录制后，成品文件会自动出现在这里。'}
          </p>
        </Card>
      ) : (
        <>
          {/* Desktop table */}
          <div className="hidden overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] md:block">
            <table className="w-full table-fixed border-collapse">
              <colgroup>
                <col />
                <col className="w-[86px]" />
                <col className="w-[104px]" />
                <col className="w-[136px]" />
                <col className="w-[152px]" />
              </colgroup>
              <thead>
                <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
                  {['文件', '格式', '大小', '创建时间', '操作'].map((label) => (
                    <th
                      key={label}
                      scope="col"
                      className={cn(
                        'px-2 py-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-[var(--text-muted)]',
                        label === '操作' ? 'text-right' : 'text-left',
                      )}
                    >
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {list.map((file) => (
                  <tr
                    key={file.id}
                    className="group border-b border-[var(--border-subtle)] transition-colors last:border-b-0 hover:bg-[var(--bg-canvas)]"
                  >
                    <td className="px-2 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <FileVideo size={14} className="shrink-0 text-[var(--text-muted)]" />
                        <div className="min-w-0">
                          <p className="truncate text-[12px] font-medium text-[var(--text-primary)]" title={file.name}>
                            {file.name}
                          </p>
                          <p className="truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]">
                            {truncateMiddle(file.relativePath, 52)}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="px-2 py-2">
                      <Badge tone={badgeToneForExtension(file.extension)}>
                        {(file.extension ?? 'bin').toUpperCase()}
                      </Badge>
                    </td>
                    <td className="px-2 py-2 text-[11px] tabular-nums text-[var(--text-secondary)]">
                      {file.formattedSize ?? formatBytes(file.sizeBytes)}
                    </td>
                    <td className="px-2 py-2 text-[11px] text-[var(--text-muted)]">
                      {formatDateTime(file.createdAt)}
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex items-center justify-end gap-0.5">
                        <IconButton
                          label="预览（内联播放）"
                          size="sm"
                          disabled={busyFileId === file.id}
                          onClick={() => void openFile(file, true)}
                        >
                          <Eye size={13} />
                        </IconButton>
                        <IconButton
                          label="下载"
                          size="sm"
                          disabled={busyFileId === file.id}
                          onClick={() => void openFile(file, false)}
                        >
                          <Download size={13} />
                        </IconButton>
                        {desktop ? (
                          <>
                            <IconButton
                              label="同步到本地"
                              size="sm"
                              disabled={busyFileId === file.id}
                              onClick={() => void syncToLocal(file)}
                            >
                              <UploadCloud size={13} />
                            </IconButton>
                            <IconButton
                              label="下载并用本地播放器打开"
                              size="sm"
                              disabled={busyFileId === file.id}
                              onClick={() => void syncToLocal(file, true)}
                            >
                              <MonitorPlay size={13} />
                            </IconButton>
                          </>
                        ) : null}
                        <IconButton
                          label="删除文件"
                          size="sm"
                          className="hover:text-[var(--status-recording)]"
                          onClick={() => setDeleteTarget(file)}
                        >
                          <Trash2 size={13} />
                        </IconButton>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile cards */}
          <ul className="flex flex-col gap-1.5 md:hidden">
            {list.map((file) => (
              <li
                key={file.id}
                className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
              >
                <div className="flex items-start gap-2">
                  <FileVideo size={15} className="mt-0.5 shrink-0 text-[var(--text-muted)]" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12px] font-medium text-[var(--text-primary)]">{file.name}</p>
                    <p className="mt-0.5 flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                      <Badge tone={badgeToneForExtension(file.extension)}>
                        {(file.extension ?? 'bin').toUpperCase()}
                      </Badge>
                      <span className="tabular-nums">{file.formattedSize ?? formatBytes(file.sizeBytes)}</span>
                      <span aria-hidden>·</span>
                      <span>{formatDateTime(file.createdAt)}</span>
                    </p>
                  </div>
                </div>

                <div className="mt-2 flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Play size={12} />}
                    disabled={busyFileId === file.id}
                    onClick={() => void openFile(file, true)}
                  >
                    预览
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<Download size={12} />}
                    disabled={busyFileId === file.id}
                    onClick={() => void openFile(file, false)}
                  >
                    下载
                  </Button>
                  {desktop ? (
                    <Button size="sm" variant="ghost" icon={<UploadCloud size={12} />} onClick={() => void syncToLocal(file)}>
                      同步
                    </Button>
                  ) : null}
                  <IconButton
                    label="删除文件"
                    size="sm"
                    className="ml-auto hover:text-[var(--status-recording)]"
                    onClick={() => setDeleteTarget(file)}
                  >
                    <Trash2 size={13} />
                  </IconButton>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      {/* Confirmations ---------------------------------------------- */}
      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除文件"
        tone="danger"
        message={
          <>
            将永久删除 <strong>{deleteTarget?.name}</strong>
            {deleteTarget !== null ? `（${deleteTarget.formattedSize ?? formatBytes(deleteTarget.sizeBytes)}）` : null}
            。此操作无法撤销，对应的录制任务记录会保留。
          </>
        }
        confirmLabel="删除"
        loading={deleteFile.isPending}
        onConfirm={() => void remove()}
        onCancel={() => setDeleteTarget(null)}
      />

      <ConfirmDialog
        open={confirmClean}
        title="清理孤立临时分片"
        tone="danger"
        message={
          <>
            将删除所有用户临时目录中不再被任何进行中任务引用的分片目录，预计释放{' '}
            <strong>{formatBytes(temporaryBytes)}</strong>。正在录制的任务不会被影响。
          </>
        }
        confirmLabel="立即清理"
        loading={cleanTemp.isPending}
        onConfirm={() => void runCleanup()}
        onCancel={() => setConfirmClean(false)}
      />

      {/* Desktop hint ----------------------------------------------- */}
      {desktop ? (
        <p className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
          <FolderOpen size={11} />
          桌面端支持「同步到本地」与「调用本地播放器打开」，可在左侧服务器抽屉中配置归档目录与播放器。
        </p>
      ) : null}
    </div>
  );
}
