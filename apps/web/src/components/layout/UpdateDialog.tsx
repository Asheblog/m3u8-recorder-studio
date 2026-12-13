/**
 * `UpdateDialog` — the desktop client's "a newer version is available" prompt.
 *
 * It is the user-facing half of the self-updater: the main process discovers and
 * downloads the release, this dialog asks the user to upgrade and then launches
 * the verified installer. It opens by itself (see `connectDesktopUpdater`) the
 * first time a newer version appears, so an update is never silently ignored.
 */

import { ArrowRight, Download, ExternalLink, FolderOpen, RefreshCw, ShieldCheck } from 'lucide-react';

import { cn, formatBytes, formatDateTime } from '@/lib/utils';
import { desktopFiles } from '@/lib/desktopBridge';
import { useUpdateStore } from '@/stores/updateStore';
import type { DesktopUpdateState } from '@/types/desktop';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Overlay';

const STATUS_TITLE: Record<DesktopUpdateState['status'], string> = {
  idle: '检查更新',
  checking: '正在检查更新…',
  'up-to-date': '已是最新版本',
  available: '发现新版本',
  downloading: '正在下载更新',
  downloaded: '新版本已就绪',
  error: '更新未完成',
};

export function UpdateDialog(): React.JSX.Element {
  const state = useUpdateStore((s) => s.state);
  const open = useUpdateStore((s) => s.dialogOpen);
  const busy = useUpdateStore((s) => s.busy);
  const close = useUpdateStore((s) => s.closeDialog);
  const skip = useUpdateStore((s) => s.skipVersion);
  const checkNow = useUpdateStore((s) => s.checkNow);
  const startDownload = useUpdateStore((s) => s.startDownload);
  const cancelDownload = useUpdateStore((s) => s.cancelDownload);
  const installNow = useUpdateStore((s) => s.installNow);

  if (state === null) return <></>;

  const status = state.status;
  const latest = state.latestVersion;
  const percent = state.percent;
  const downloaded = state.downloadedBytes;
  const total = state.totalBytes;
  const releaseUrl = state.releaseUrl;
  const portable = state.installKind === 'portable';

  const footer =
    status === 'downloading' ? (
      <>
        <Button variant="ghost" onClick={close}>
          后台下载
        </Button>
        <Button variant="secondary" onClick={() => void cancelDownload()}>
          取消下载
        </Button>
      </>
    ) : status === 'downloaded' ? (
      <>
        <Button variant="ghost" onClick={close}>
          稍后升级
        </Button>
        <Button
          variant="primary"
          icon={portable ? <FolderOpen size={13} /> : <ShieldCheck size={13} />}
          loading={busy}
          onClick={() => void installNow()}
        >
          {portable ? '打开所在文件夹' : '立即安装并重启'}
        </Button>
      </>
    ) : status === 'error' ? (
      <>
        {releaseUrl !== null ? (
          <Button
            variant="ghost"
            icon={<ExternalLink size={12} />}
            onClick={() => void desktopFiles.openExternal(releaseUrl)}
          >
            前往发布页
          </Button>
        ) : null}
        <Button variant="ghost" onClick={close}>
          关闭
        </Button>
        <Button
          variant="primary"
          icon={<RefreshCw size={12} />}
          loading={busy}
          onClick={() => void (state.assetName === null ? checkNow({ manual: true }) : startDownload())}
        >
          {state.assetName === null ? '重新检查' : '重试下载'}
        </Button>
      </>
    ) : status === 'available' ? (
      <>
        {latest !== null ? (
          <Button variant="ghost" onClick={() => skip(latest)}>
            忽略此版本
          </Button>
        ) : null}
        <Button variant="ghost" onClick={close}>
          稍后提醒
        </Button>
        {releaseUrl !== null ? (
          <Button
            variant="secondary"
            icon={<ExternalLink size={12} />}
            onClick={() => void desktopFiles.openExternal(releaseUrl)}
          >
            前往发布页
          </Button>
        ) : null}
        <Button
          variant="primary"
          icon={<Download size={13} />}
          loading={busy}
          onClick={() => void startDownload()}
        >
          立即在线升级
        </Button>
      </>
    ) : (
      <>
        <Button variant="ghost" onClick={close}>
          关闭
        </Button>
        {status === 'idle' || status === 'checking' ? (
          <Button variant="primary" loading={busy || status === 'checking'} onClick={() => void checkNow({ manual: true })}>
            检查更新
          </Button>
        ) : null}
      </>
    );

  return (
    <Modal
      open={open}
      onClose={close}
      title={STATUS_TITLE[status]}
      description={
        latest === null
          ? `当前版本 v${state.currentVersion}`
          : `当前版本 v${state.currentVersion} → 最新版本 v${latest}`
      }
      size="md"
      footer={<div className="flex min-w-0 flex-wrap justify-end gap-2">{footer}</div>}
    >
      <div className="flex flex-col gap-3">
        {/* Version strip ------------------------------------------------ */}
        <div className="flex flex-wrap items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2">
          <span className="font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-secondary)]">
            v{state.currentVersion}
          </span>
          <ArrowRight size={12} className="text-[var(--text-muted)]" aria-hidden />
          <span className="font-[family-name:var(--font-mono)] text-[11px] font-semibold text-[var(--accent-primary)]">
            {latest === null ? '—' : `v${latest}`}
          </span>
          <span className="ml-auto flex items-center gap-1">
            <Badge tone="neutral">{portable ? '便携版' : '安装版'}</Badge>
            {state.publishedAt !== null ? (
              <span className="text-[10px] text-[var(--text-muted)]">{formatDateTime(state.publishedAt)}</span>
            ) : null}
          </span>
        </div>

        {/* Progress ----------------------------------------------------- */}
        {status === 'downloading' || status === 'downloaded' ? (
          <div>
            <div className="h-1.5 overflow-hidden rounded-full bg-[var(--status-neutral-soft)]">
              <div
                className={cn(
                  'h-full rounded-full transition-[width] duration-300',
                  status === 'downloaded' ? 'bg-[var(--status-success)]' : 'bg-[var(--accent-primary)]',
                )}
                style={{ width: `${percent ?? (status === 'downloaded' ? 100 : 0)}%` }}
              />
            </div>
            <p className="mt-1 flex items-center justify-between text-[10px] tabular-nums text-[var(--text-muted)]">
              <span>
                {total === null
                  ? formatBytes(downloaded)
                  : `${formatBytes(downloaded)} / ${formatBytes(total)}`}
              </span>
              <span>{percent === null ? '' : `${percent}%`}</span>
            </p>
          </div>
        ) : null}

        {/* Error -------------------------------------------------------- */}
        {state.error !== null ? (
          <p
            role="alert"
            className="rounded-[var(--radius-sm)] border border-[var(--status-recording)]/40 bg-[var(--status-recording-soft)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--status-recording)]"
          >
            {state.error}
          </p>
        ) : null}

        {/* Release notes ------------------------------------------------ */}
        {state.releaseNotes !== null && state.releaseNotes.trim().length > 0 ? (
          <div>
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
              更新内容
            </p>
            <pre className="max-h-[220px] overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {state.releaseNotes}
            </pre>
          </div>
        ) : null}

        {/* Footnote ----------------------------------------------------- */}
        <p className="text-[10px] leading-relaxed text-[var(--text-muted)]">
          {portable
            ? '便携版下载到当前程序旁边。打开所在文件夹后，从系统托盘选择「退出程序」，再双击新文件启动。'
            : '安装程序会下载到本机并校验 SHA-256；点击「立即安装并重启」后客户端会退出并完成升级。'}
          {' '}录制任务在服务器上继续运行，不受客户端升级影响。
        </p>
      </div>
    </Modal>
  );
}
