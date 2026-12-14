/**
 * `PreviewPanel` — the on-demand live preview stage.
 *
 * The old page always reserved 340–410px for an empty black 16:9 box, which is
 * what pushed the channel area into horizontal overflow on a 1280px Windows
 * window. Now the stage only exists while a channel is actually being previewed,
 * and it adapts to the space it is given:
 *
 *   < 1024px   "theater" strip above the channel list
 *   ≥ 1024px   docked inspector beside the list (player stacked above details)
 *
 * Only ONE `<HlsPlayer>` is ever mounted here, so resizing the desktop window
 * across the breakpoint never tears down or duplicates a live HLS session.
 */

import { useEffect, useRef, useState } from 'react';
import {
  CalendarClock,
  Check,
  CircleAlert,
  CirclePlay,
  Copy,
  MonitorPlay,
  RotateCw,
  X,
} from 'lucide-react';
import type { IptvChannel } from '@m3u8-studio/shared';

import { cn, truncateMiddle } from '@/lib/utils';
import { Badge } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { HlsPlayer } from '@/components/iptv/HlsPlayer';
import { formatBitrateKbps, latencyTone } from '@/components/iptv/ChannelLogo';
import { desktopFiles, isDesktop } from '@/lib/desktopBridge';
import { toast } from '@/stores/uiStore';

export interface PreviewPanelProps {
  channel: IptvChannel;
  /** Same-origin relay URL for `HlsPlayer`; `null` while the ticket loads. */
  streamUrl: string | null;
  preparing: boolean;
  /** The stream ticket request itself failed (not an HLS playback error). */
  streamError: boolean;
  onRetryStream: () => void;
  onClose: () => void;
  onRecord: (channel: IptvChannel) => void;
  recordingPending: boolean;
  onSchedule: (channel: IptvChannel) => void;
  /**
   * A bitrate the player measured from segments it already downloaded.
   *
   * Optional on purpose: the panel stays usable (and testable) without a
   * persistence layer, and the callback is only ever *telemetry* — playback never
   * waits for it.
   */
  onBitrateMeasured?: (channelId: string, bitrateKbps: number) => void;
  className?: string;
}

export function PreviewPanel({
  channel,
  streamUrl,
  preparing,
  streamError,
  onRetryStream,
  onClose,
  onRecord,
  recordingPending,
  onSchedule,
  onBitrateMeasured,
  className,
}: PreviewPanelProps): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  /** Bitrate observed during *this* preview session, kbps. */
  const [liveBitrateKbps, setLiveBitrateKbps] = useState<number | null>(null);

  // A stale checkmark (or a timer firing after the panel unmounted) would claim
  // the wrong channel was copied, so both are reset when the channel changes.
  useEffect(() => {
    setCopied(false);
    // The previous channel's measured rate must not be attributed to this one.
    setLiveBitrateKbps(null);
    if (copyTimer.current !== null) {
      window.clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
    return () => {
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
        copyTimer.current = null;
      }
    };
  }, [channel.id]);

  const verified = channel.healthStatus === 'online' && channel.latencyMs != null;
  // Prefer what is playing right now; fall back to the last stored figure. An
  // offline channel's stored rate is historical, so it is not presented at all.
  const displayBitrateKbps =
    liveBitrateKbps ?? (channel.healthStatus === 'offline' ? null : channel.bitrateKbps ?? null);
  const bitrateLabel = formatBitrateKbps(displayBitrateKbps);

  const copyUrl = (): void => {
    const write = navigator.clipboard?.writeText(channel.url);
    if (write === undefined) {
      toast.warning('无法访问剪贴板', '请手动复制频道地址');
      return;
    }
    void write
      .then(() => {
        setCopied(true);
        if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          copyTimer.current = null;
          setCopied(false);
        }, 1600);
      })
      .catch(() => toast.warning('复制失败', '请手动复制频道地址'));
  };

  const openInPlayer = (): void => {
    void desktopFiles.openWithPlayer({ path: channel.url }).catch((error: unknown) => {
      toast.error('无法打开本地播放器', error instanceof Error ? error.message : undefined);
    });
  };

  return (
    <section
      aria-label="直播预览"
      className={cn(
        'flex shrink-0 flex-col overflow-hidden',
        'rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]',
        // Theater strip below lg; docked inspector from lg up. The lg width is
        // deliberately narrow: beside the 224px rail it has to leave the channel
        // list enough room for at least one readable card column at 1024px.
        'lg:h-full lg:w-[216px] lg:overflow-y-auto xl:w-[344px] 2xl:w-[392px] sf-scroll-thin',
        className,
      )}
    >
      {/* Header ----------------------------------------------------------- */}
      <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-recording)]" aria-hidden />
          <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">预览</span>
        </span>
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--text-primary)]" title={channel.name}>
          {channel.name}
        </span>
        <IconButton label="关闭预览" size="sm" onClick={onClose}>
          <X size={12} />
        </IconButton>
      </div>

      <div className="flex shrink-0 flex-col gap-2.5 p-2.5 sm:flex-row sm:items-start lg:flex-col">
        {/* Stage --------------------------------------------------------- */}
        <div className="min-w-0 flex-1 sm:max-w-[340px] lg:w-full lg:max-w-none">
          <HlsPlayer
            key={channel.id}
            src={streamUrl}
            title={channel.name}
            preparing={preparing}
            sourceError={streamError ? '无法获取播放凭据，请重试' : undefined}
            onLiveBitrateChange={setLiveBitrateKbps}
            onChannelBitrateDetected={(bitrateKbps) => onBitrateMeasured?.(channel.id, bitrateKbps)}
            placeholder={<span>正在准备播放…</span>}
            overlay={
              channel.groupTitle !== null && channel.groupTitle !== undefined ? (
                <Badge className="!bg-black/50 !text-white/70 backdrop-blur">{channel.groupTitle}</Badge>
              ) : undefined
            }
          />
        </div>

        {/* Details ------------------------------------------------------- */}
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {channel.groupTitle !== null && channel.groupTitle !== undefined ? (
              <Badge tone="neutral">{channel.groupTitle}</Badge>
            ) : null}
            {verified ? (
              <Badge tone="success" dot>
                <span className={cn('tabular-nums', latencyTone(channel.latencyMs ?? 0))}>{channel.latencyMs}ms</span>
              </Badge>
            ) : channel.healthStatus === 'offline' ? (
              <Badge tone="recording" dot>
                最近验证不可用
              </Badge>
            ) : (
              <Badge tone="neutral">尚未验源</Badge>
            )}
            {bitrateLabel !== null ? (
              <Badge
                tone="neutral"
                title={liveBitrateKbps !== null ? '当前播放实测平均码率' : '最近记录的平均码率'}
              >
                <span className="tabular-nums">{bitrateLabel}</span>
              </Badge>
            ) : null}
          </div>

          {/* Relay URL ------------------------------------------------- */}
          <div className="flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1">
            <span
              className="min-w-0 flex-1 truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]"
              title={channel.url}
            >
              {truncateMiddle(channel.url, 48)}
            </span>
            <IconButton label="复制频道地址" size="sm" onClick={copyUrl}>
              {copied ? <Check size={12} className="text-[var(--status-success)]" /> : <Copy size={12} />}
            </IconButton>
          </div>

          {/* Actions --------------------------------------------------- */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="primary"
              icon={<CirclePlay size={12} />}
              loading={recordingPending}
              onClick={() => onRecord(channel)}
            >
              录制此频道
            </Button>
            <Button size="sm" variant="secondary" icon={<CalendarClock size={12} />} onClick={() => onSchedule(channel)}>
              定时录制
            </Button>
            {isDesktop() ? (
              <Button size="sm" variant="secondary" icon={<MonitorPlay size={12} />} onClick={openInPlayer}>
                本地播放器
              </Button>
            ) : null}
            {streamError ? (
              <Button size="sm" variant="secondary" icon={<RotateCw size={12} />} onClick={onRetryStream}>
                重试预览
              </Button>
            ) : null}
          </div>

          {channel.healthStatus === 'offline' && channel.lastCheckError != null && channel.lastCheckError !== '' ? (
            <p className="flex items-start gap-1.5 text-[10.5px] leading-snug text-[var(--text-muted)]">
              <CircleAlert size={11} className="mt-[2px] shrink-0 text-[var(--status-warning)]" aria-hidden />
              <span className="min-w-0 break-words">{channel.lastCheckError}</span>
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
