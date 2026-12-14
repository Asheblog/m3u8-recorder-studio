/**
 * `ChannelBrowser` — the main IPTV channel workspace.
 *
 * Structure (top → bottom, everything inside one full-height surface card):
 *
 *   ┌ active source strip   name · type · sync badge · count · per-source actions
 *   ├ health-check banner    only while a sweep exists
 *   ├ toolbar               search · category · grid/list toggle
 *   ├ selection strip       全选本页 · 已选 N · 加入录制队列 · page counter
 *   ├ channel viewport      auto-fill grid or dense list, independently scrollable
 *   └ pagination footer     上一页 · totals · 下一页
 *
 * Design intent: the channel name always wins the horizontal argument. The old
 * card reserved permanent width for a hover-only record button, truncating both
 * the name and the category. Here the record action floats above the card on
 * hover/focus/touch and reserves no space at rest, and the grid never collapses
 * below 224px per card regardless of whether the preview panel is open.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  CirclePlay,
  LayoutGrid,
  LayoutList,
  Loader2,
  Pencil,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { IptvChannel, IptvHealthCheckJob, IptvSource } from '@m3u8-studio/shared';

import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Checkbox, Input, Select } from '@/components/ui/Form';
import { IptvHealthCheckBanner } from '@/components/iptv/IptvHealthCheckBanner';
import { ChannelLogo, formatBitrateKbps, latencyTone } from '@/components/iptv/ChannelLogo';

/* -------------------------------------------------------------------------- */
/* Types                                                                     */
/* -------------------------------------------------------------------------- */

export type ChannelViewMode = 'grid' | 'list';

export interface SelectOptionLike {
  value: string;
  label: string;
}

export interface ChannelBrowserProps {
  /** `null` = "全部频道"; otherwise the source the list is scoped to. */
  scopedSource: IptvSource | null;
  canManageScopedSource: boolean;
  isAdmin: boolean;
  activeJob: IptvHealthCheckJob | null;
  /** A sweep or restore is running. */
  busy: boolean;
  refreshingId: string | null;

  searchInput: string;
  onSearchChange: (value: string) => void;
  onSearchClear: () => void;
  groupTitle: string;
  onGroupChange: (value: string) => void;
  groupOptions: readonly SelectOptionLike[];

  channels: IptvChannel[];
  channelsPending: boolean;
  channelsFetching: boolean;
  channelsError: boolean;
  onRetryChannels: () => void;

  totalChannels: number;
  page: number;
  totalPages: number;
  onPageChange: (nextPage: number) => void;

  selectedChannelId: string | null;
  onSelectChannel: (channel: IptvChannel) => void;

  checked: ReadonlySet<string>;
  onToggleChecked: (id: string) => void;
  onToggleAllVisible: (checked: boolean) => void;
  onClearChecked: () => void;
  onRecordChannels: (ids: string[]) => void;
  recordingPending: boolean;

  onVerifySource: (source: IptvSource) => void;
  onRefreshSource: (id: string) => void;
  onRestoreSource: (source: IptvSource) => void;
  onEditSource: (source: IptvSource) => void;
  onDeleteSource: (source: IptvSource) => void;

  /** Whether the preview panel is currently docked. */
  previewOpen: boolean;

  className?: string;
}

/* -------------------------------------------------------------------------- */
/* View-mode persistence                                                     */
/* -------------------------------------------------------------------------- */

const VIEW_MODE_KEY = 'streamforge.iptv.viewMode';

function readViewMode(): ChannelViewMode {
  try {
    return window.localStorage.getItem(VIEW_MODE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

function persistViewMode(mode: ChannelViewMode): void {
  try {
    window.localStorage.setItem(VIEW_MODE_KEY, mode);
  } catch {
    /* private mode / quota: the toggle still works for this session */
  }
}

/* -------------------------------------------------------------------------- */
/* Small pieces                                                              */
/* -------------------------------------------------------------------------- */

const SOURCE_TYPE_LABEL: Record<IptvSource['type'], string> = {
  m3u: 'M3U',
  txt: 'TXT',
  xtream: 'XTREAM',
};

/**
 * Inline health tail for the grid metadata line.
 *
 * Two facts can live here — the probe's round-trip time and the stream's average
 * bitrate — and neither is guaranteed to exist. The component therefore owns its
 * own `·` separator so an unknown value leaves no dangling punctuation behind,
 * and an offline channel never shows a stale bitrate from a previous life.
 */
function HealthInline({ channel }: { channel: IptvChannel }): React.JSX.Element | null {
  if (channel.healthStatus === 'offline') {
    return (
      <>
        <span className="shrink-0" aria-hidden>
          ·
        </span>
        <span className="shrink-0 text-[var(--status-recording)]" title="最近一次验证不可用">
          不可用
        </span>
      </>
    );
  }

  const latency =
    channel.healthStatus === 'online' && channel.latencyMs != null ? channel.latencyMs : null;
  const bitrate = formatBitrateKbps(channel.bitrateKbps, true);

  // An unverified channel with no bitrate simply has no tail: repeating "未验源"
  // on every card of a freshly synced source is noise, not information.
  if (latency === null && bitrate === null) return null;

  return (
    <>
      {latency !== null ? (
        <>
          <span className="shrink-0" aria-hidden>
            ·
          </span>
          <span
            className={cn('shrink-0 tabular-nums', latencyTone(latency))}
            title="最近一次可用性验证的往返延迟"
          >
            {latency}ms
          </span>
        </>
      ) : null}
      {bitrate !== null ? (
        <>
          <span className="shrink-0" aria-hidden>
            ·
          </span>
          <span
            className="shrink-0 tabular-nums text-[var(--text-secondary)]"
            title={`平均码率 ${Math.round(channel.bitrateKbps ?? 0)} kbps`}
          >
            {bitrate}
          </span>
        </>
      ) : null}
    </>
  );
}

function ViewModeToggle({
  value,
  onChange,
}: {
  value: ChannelViewMode;
  onChange: (mode: ChannelViewMode) => void;
}): React.JSX.Element {
  const segments: ReadonlyArray<{ mode: ChannelViewMode; label: string; icon: React.JSX.Element }> = [
    { mode: 'grid', label: '网格视图', icon: <LayoutGrid size={13} /> },
    { mode: 'list', label: '列表视图', icon: <LayoutList size={13} /> },
  ];
  return (
    <div
      role="group"
      aria-label="频道视图切换"
      className="flex shrink-0 items-center rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5"
    >
      {segments.map((segment) => {
        const active = value === segment.mode;
        return (
          <button
            key={segment.mode}
            type="button"
            aria-label={segment.label}
            aria-pressed={active}
            title={segment.label}
            onClick={() => onChange(segment.mode)}
            className={cn(
              'grid h-6 w-7 place-items-center rounded-[var(--radius-xs)] transition-colors',
              active
                ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
            )}
          >
            {segment.icon}
          </button>
        );
      })}
    </div>
  );
}

/** Floating per-card record affordance: zero width at rest, visible on demand. */
const FLOAT_ACTION =
  'absolute right-1.5 top-1/2 z-10 -translate-y-1/2 border border-[var(--border-strong)] ' +
  'bg-[var(--bg-elevated)] shadow-[var(--shadow-sm)] opacity-0 group-hover:opacity-100 ' +
  'group-focus-within:opacity-100 pointer-coarse:opacity-100';

/* -------------------------------------------------------------------------- */
/* Channel grid / list                                                       */
/* -------------------------------------------------------------------------- */

interface ChannelCollectionProps {
  channels: IptvChannel[];
  viewMode: ChannelViewMode;
  checked: ReadonlySet<string>;
  selectedChannelId: string | null;
  recordingPending: boolean;
  onToggleChecked: (id: string) => void;
  onSelectChannel: (channel: IptvChannel) => void;
  onRecordChannels: (ids: string[]) => void;
}

function ChannelGrid({
  channels,
  checked,
  selectedChannelId,
  recordingPending,
  onToggleChecked,
  onSelectChannel,
  onRecordChannels,
}: Omit<ChannelCollectionProps, 'viewMode'>): React.JSX.Element {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(224px,1fr))] gap-2">
      {channels.map((channel) => {
        const isSelected = selectedChannelId === channel.id;
        const isChecked = checked.has(channel.id);
        return (
          <div
            key={channel.id}
            data-channel-row={channel.id}
            className={cn(
              'group relative flex items-center gap-2.5 rounded-[var(--radius-md)] border px-2.5 py-2 transition-colors',
              isSelected
                ? 'border-[var(--accent-primary)]/60 bg-[var(--accent-primary-soft)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]',
            )}
          >
            <Checkbox
              checked={isChecked}
              onChange={() => onToggleChecked(channel.id)}
              aria-label={`选择 ${channel.name}`}
            />

            <button
              type="button"
              onClick={() => onSelectChannel(channel)}
              title={channel.name}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
            >
              <ChannelLogo channel={channel} size={30} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium leading-tight text-[var(--text-primary)]">
                  {channel.name}
                </span>
                <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[10.5px] leading-tight text-[var(--text-muted)]">
                  <span className="min-w-0 truncate">{channel.groupTitle ?? channel.category ?? '未分类'}</span>
                  <HealthInline channel={channel} />
                </span>
              </span>
            </button>

            <IconButton
              label={`录制 ${channel.name}`}
              size="sm"
              disabled={recordingPending}
              onClick={() => onRecordChannels([channel.id])}
              className={FLOAT_ACTION}
            >
              <CirclePlay size={13} />
            </IconButton>
          </div>
        );
      })}
    </div>
  );
}

// The preview and source rail change the list's width without changing the viewport.
const CHANNEL_LIST_COLUMNS =
  'grid grid-cols-[16px_minmax(0,1fr)_auto_auto_60px] items-center gap-x-1.5 px-2.5 @min-[34rem]:grid-cols-[16px_minmax(0,1fr)_132px_84px_64px_60px] @min-[34rem]:gap-x-3';

function ChannelList({
  channels,
  checked,
  selectedChannelId,
  recordingPending,
  onToggleChecked,
  onSelectChannel,
  onRecordChannels,
}: Omit<ChannelCollectionProps, 'viewMode'>): React.JSX.Element {
  return (
    <div className="@container overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)]">
      <div className={cn(
        CHANNEL_LIST_COLUMNS,
        'border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 py-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]',
      )}>
        <span className="col-[2/span_3] @min-[34rem]:col-start-2 @min-[34rem]:col-end-3">频道</span>
        <span className="col-start-3 hidden @min-[34rem]:block">分类</span>
        <span className="col-start-4 hidden text-right @min-[34rem]:block">码率</span>
        <span className="col-start-5 hidden text-right @min-[34rem]:block">可用性</span>
        <span className="col-start-5 text-right @min-[34rem]:col-start-6">操作</span>
      </div>
      <div className="divide-y divide-[var(--border-subtle)]">
        {channels.map((channel) => {
          const isSelected = selectedChannelId === channel.id;
          const isChecked = checked.has(channel.id);
          // An offline channel keeps its last known rate in the DB for reference,
          // but the row must not present it as current.
          const bitrate = channel.healthStatus === 'offline' ? null : formatBitrateKbps(channel.bitrateKbps);
          return (
            <div
              key={channel.id}
              data-channel-row={channel.id}
              className={cn(
                CHANNEL_LIST_COLUMNS,
                'gap-y-0.5 py-1.5 transition-colors',
                isSelected ? 'bg-[var(--accent-primary-soft)]' : 'hover:bg-[var(--status-neutral-soft)]',
              )}
            >
              <span className="row-span-2 @min-[34rem]:row-span-1">
                <Checkbox
                  checked={isChecked}
                  onChange={() => onToggleChecked(channel.id)}
                  aria-label={`选择 ${channel.name}`}
                />
              </span>

              <button
                type="button"
                onClick={() => onSelectChannel(channel)}
                title={channel.name}
                className="col-span-3 flex min-w-0 items-center gap-2 text-left @min-[34rem]:col-span-1 @min-[34rem]:gap-2.5"
              >
                <ChannelLogo channel={channel} size={26} />
                <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                  {channel.name}
                </span>
                {isSelected ? (
                  <span className="hidden @min-[34rem]:inline-flex">
                    <Badge tone="accent">预览中</Badge>
                  </span>
                ) : null}
              </button>

              <span className="col-start-2 row-start-2 min-w-0 @min-[34rem]:col-start-3 @min-[34rem]:row-start-1">
                <span className="block truncate text-[11px] text-[var(--text-muted)]">
                  {channel.groupTitle ?? channel.category ?? '未分类'}
                </span>
              </span>

              <span className="col-start-3 row-start-2 whitespace-nowrap text-right leading-tight @min-[34rem]:col-start-4 @min-[34rem]:row-start-1">
                {bitrate !== null ? (
                  <span
                    className="tabular-nums text-[11px] text-[var(--text-secondary)]"
                    title={`平均码率 ${Math.round(channel.bitrateKbps ?? 0)} kbps`}
                  >
                    {bitrate}
                  </span>
                ) : (
                  <span className="text-[11px] text-[var(--text-muted)]" title="尚未获取码率">
                    —
                  </span>
                )}
              </span>

              <span className="col-start-4 row-start-2 whitespace-nowrap text-right text-[11px] leading-tight @min-[34rem]:col-start-5 @min-[34rem]:row-start-1">
                {channel.healthStatus === 'online' && channel.latencyMs != null ? (
                  <span className={cn('tabular-nums', latencyTone(channel.latencyMs))} title="往返延迟">
                    {channel.latencyMs}ms
                  </span>
                ) : channel.healthStatus === 'offline' ? (
                  <span className="text-[var(--status-recording)]" title="最近一次验证不可用">
                    不可用
                  </span>
                ) : (
                  <span className="text-[var(--text-muted)]" title="尚未验证">
                    —
                  </span>
                )}
              </span>

              <span className="col-start-5 row-span-2 row-start-1 flex items-center justify-end gap-0.5 @min-[34rem]:col-start-6 @min-[34rem]:row-span-1">
                <IconButton
                  label={`预览 ${channel.name}`}
                  size="sm"
                  onClick={() => onSelectChannel(channel)}
                  active={isSelected}
                >
                  <Radio size={12} />
                </IconButton>
                <IconButton
                  label={`录制 ${channel.name}`}
                  size="sm"
                  disabled={recordingPending}
                  onClick={() => onRecordChannels([channel.id])}
                >
                  <CirclePlay size={12} />
                </IconButton>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Browser                                                                   */
/* -------------------------------------------------------------------------- */

export function ChannelBrowser({
  scopedSource,
  canManageScopedSource,
  isAdmin,
  activeJob,
  busy,
  refreshingId,
  searchInput,
  onSearchChange,
  onSearchClear,
  groupTitle,
  onGroupChange,
  groupOptions,
  channels,
  channelsPending,
  channelsFetching,
  channelsError,
  onRetryChannels,
  totalChannels,
  page,
  totalPages,
  onPageChange,
  selectedChannelId,
  onSelectChannel,
  checked,
  onToggleChecked,
  onToggleAllVisible,
  onClearChecked,
  onRecordChannels,
  recordingPending,
  onVerifySource,
  onRefreshSource,
  onRestoreSource,
  onEditSource,
  onDeleteSource,
  previewOpen,
  className,
}: ChannelBrowserProps): React.JSX.Element {
  const [viewMode, setViewMode] = useState<ChannelViewMode>(readViewMode);
  useEffect(() => persistViewMode(viewMode), [viewMode]);

  const changeViewMode = useCallback((mode: ChannelViewMode) => setViewMode(mode), []);

  const totalChecked = checked.size;
  const allVisibleChecked = channels.length > 0 && channels.every((channel) => checked.has(channel.id));
  const selecting = totalChecked > 0;

  const excluded = scopedSource?.disabledChannelCount ?? 0;
  const syncStatus = scopedSource?.syncStatus;
  const syncing = scopedSource !== null && (refreshingId === scopedSource.id || syncStatus === 'syncing');

  const recordSelected = useCallback(() => {
    onRecordChannels(Array.from(checked));
  }, [checked, onRecordChannels]);

  const groupSelectOptions = useMemo(
    () => groupOptions.map((option) => ({ value: option.value, label: option.label })),
    [groupOptions],
  );

  const viewportState = channelsError
    ? 'error'
    : channelsPending
      ? 'pending'
      : channels.length === 0
        ? 'empty'
        : 'ready';

  return (
    <section
      aria-label="频道列表"
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
        'rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]',
        className,
      )}
    >
      {/* Active source strip ---------------------------------------------- */}
      {scopedSource !== null ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-[var(--border-subtle)] px-3 py-2">
          <span className="min-w-0 max-w-[240px] truncate text-[13px] font-semibold text-[var(--text-primary)]" title={scopedSource.name}>
            {scopedSource.name}
          </span>
          <Badge tone="neutral">{SOURCE_TYPE_LABEL[scopedSource.type]}</Badge>

          {!scopedSource.isEnabled ? (
            <Badge tone="neutral" dot>
              已停用
            </Badge>
          ) : syncing ? (
            <Badge tone="warning" dot>
              同步中
            </Badge>
          ) : syncStatus === 'failed' ? (
            <Badge tone="recording" dot>
              同步失败
            </Badge>
          ) : (
            <Badge tone="success" dot>
              已同步
            </Badge>
          )}

          <span className="text-[11px] tabular-nums text-[var(--text-muted)]">
            {scopedSource.channelCount ?? 0} 频道
            {excluded > 0 ? ` · 已排除 ${excluded}` : ''}
          </span>

          {canManageScopedSource ? (
            <div className="ml-auto flex flex-wrap items-center gap-0.5">
              <Button
                size="sm"
                variant="secondary"
                icon={<ShieldCheck size={12} />}
                disabled={!scopedSource.isEnabled || busy}
                onClick={() => onVerifySource(scopedSource)}
              >
                验源
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon={
                  <RefreshCw
                    size={12}
                    className={syncing ? 'animate-[sf-spin_0.8s_linear_infinite]' : undefined}
                  />
                }
                disabled={!scopedSource.isEnabled || refreshingId !== null || busy}
                onClick={() => onRefreshSource(scopedSource.id)}
              >
                同步
              </Button>
              {excluded > 0 ? (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<RotateCcw size={12} />}
                  disabled={!scopedSource.isEnabled || busy}
                  onClick={() => onRestoreSource(scopedSource)}
                >
                  恢复 {excluded}
                </Button>
              ) : null}
              {isAdmin ? (
                <>
                  <IconButton label="编辑当前订阅源" size="sm" onClick={() => onEditSource(scopedSource)}>
                    <Pencil size={12} />
                  </IconButton>
                  <IconButton
                    label="删除当前订阅源"
                    size="sm"
                    onClick={() => onDeleteSource(scopedSource)}
                    className="hover:text-[var(--status-recording)]"
                  >
                    <Trash2 size={12} />
                  </IconButton>
                </>
              ) : null}
            </div>
          ) : null}

          {scopedSource.lastSyncError != null && scopedSource.lastSyncError !== '' ? (
            <p
              className="w-full truncate text-[10.5px] leading-snug text-[var(--status-warning)]"
              title={scopedSource.lastSyncError}
            >
              上次同步失败：{scopedSource.lastSyncError}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Health-check banner ---------------------------------------------- */}
      {activeJob !== null ? (
        <div className="px-3 pt-2.5">
          <IptvHealthCheckBanner job={activeJob} />
        </div>
      ) : null}

      {/* Toolbar ----------------------------------------------------------- */}
      <div className="flex flex-col gap-2 px-3 pb-2.5 pt-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="min-w-[160px] flex-1">
            <Input
              value={searchInput}
              onChange={(event) => onSearchChange(event.target.value)}
              placeholder="搜索频道名称 / 分类"
              leading={<Search size={13} />}
              className="!h-8 !text-[12px]"
              aria-label="搜索频道"
              trailing={
                searchInput !== '' ? (
                  <button
                    type="button"
                    onClick={onSearchClear}
                    aria-label="清除搜索"
                    className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X size={12} />
                  </button>
                ) : undefined
              }
            />
          </div>
          <Select
            value={groupTitle}
            onChange={(event) => onGroupChange(event.target.value)}
            options={groupSelectOptions}
            className="!h-8 !w-[148px] shrink-0 !text-[12px]"
            aria-label="按分类筛选"
          />
          <ViewModeToggle value={viewMode} onChange={changeViewMode} />
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <Checkbox
            checked={allVisibleChecked}
            onChange={onToggleAllVisible}
            label={`全选本页（${channels.length}）`}
            aria-label="全选本页频道"
          />

          {selecting ? (
            <>
              <span className="h-3.5 w-px bg-[var(--border-subtle)]" aria-hidden />
              <span className="text-[11px] tabular-nums text-[var(--text-secondary)]">已选 {totalChecked}</span>
              <Button
                size="sm"
                variant="primary"
                icon={<CirclePlay size={12} />}
                loading={recordingPending}
                onClick={recordSelected}
              >
                加入录制队列
              </Button>
              <Button size="sm" variant="ghost" onClick={onClearChecked}>
                清空
              </Button>
            </>
          ) : null}

          <span className="ml-auto flex items-center gap-1.5 text-[10.5px] tabular-nums text-[var(--text-muted)] lg:hidden">
            {channelsFetching ? (
              <Loader2 size={11} className="animate-[sf-spin_0.8s_linear_infinite]" aria-hidden />
            ) : null}
            共 {totalChannels} 个频道 · 第 {page + 1} / {totalPages} 页
          </span>
        </div>

        {!previewOpen && channels.length > 0 ? (
          <p className="text-[10.5px] text-[var(--text-muted)]">点击任意频道即可在预览面板中播放</p>
        ) : null}
      </div>

      {/* Viewport ---------------------------------------------------------- */}
      <div className="min-h-0 flex-1 overflow-y-auto sf-scroll-thin px-3 pb-3">
        {viewportState === 'pending' ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(224px,1fr))] gap-2">
            {Array.from({ length: 9 }, (_, index) => (
              <div
                key={index}
                className="h-[54px] animate-pulse rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
              />
            ))}
          </div>
        ) : viewportState === 'error' ? (
          <div className="flex flex-col items-center gap-2 py-8">
            <p role="alert" className="text-[12px] text-[var(--status-recording)]">
              加载频道或分类失败
            </p>
            <Button size="sm" onClick={onRetryChannels}>
              重试
            </Button>
          </div>
        ) : viewportState === 'empty' ? (
          <div className="flex flex-col items-center justify-center gap-1 py-12 text-center">
            <Radio size={20} className="text-[var(--text-muted)]" />
            <p className="text-[12px] text-[var(--text-secondary)]">
              {searchInput !== '' ? '没有匹配的频道' : scopedSource !== null ? '该订阅源还没有频道' : '还没有任何频道'}
            </p>
            <p className="max-w-[320px] text-[11px] leading-relaxed text-[var(--text-muted)]">
              {searchInput !== ''
                ? '试试更短的关键词，或切换分类'
                : scopedSource !== null
                  ? '点击上方「同步」拉取频道，或检查订阅地址是否有效'
                  : '先在左侧订阅源菜单中同步一个订阅源'}
            </p>
          </div>
        ) : viewMode === 'grid' ? (
          <ChannelGrid
            channels={channels}
            checked={checked}
            selectedChannelId={selectedChannelId}
            recordingPending={recordingPending}
            onToggleChecked={onToggleChecked}
            onSelectChannel={onSelectChannel}
            onRecordChannels={onRecordChannels}
          />
        ) : (
          <ChannelList
            channels={channels}
            checked={checked}
            selectedChannelId={selectedChannelId}
            recordingPending={recordingPending}
            onToggleChecked={onToggleChecked}
            onSelectChannel={onSelectChannel}
            onRecordChannels={onRecordChannels}
          />
        )}
      </div>

      {/* Pagination -------------------------------------------------------- */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-3 py-2">
        <Button
          size="sm"
          variant="ghost"
          icon={<ChevronLeft size={12} />}
          disabled={page === 0 || channelsFetching}
          onClick={() => onPageChange(Math.max(0, page - 1))}
        >
          上一页
        </Button>
        <span className="truncate text-[10px] text-[var(--text-muted)]">
          {channelsFetching ? '加载中…' : `共 ${totalChannels} 个频道 · 第 ${page + 1} / ${totalPages} 页`}
        </span>
        <Button
          size="sm"
          variant="ghost"
          trailingIcon={<ChevronRight size={12} />}
          disabled={page + 1 >= totalPages || channelsFetching}
          onClick={() => onPageChange(page + 1)}
        >
          下一页
        </Button>
      </div>
    </section>
  );
}

