import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ChevronLeft,
  ChevronRight,
  CalendarClock,
  CirclePlay,
  Layers,
  MonitorPlay,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  Signal,
  Square,
  Trash2,
  Tv,
  X,
} from 'lucide-react';
import type { IptvChannel, IptvSource } from '@m3u8-studio/shared';

import { cn, debounce, truncateMiddle } from '@/lib/utils';
import { useAuthStore } from '@/stores/authStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { toast } from '@/stores/uiStore';
import { ApiError } from '@/lib/apiClient';
import { iptvApi } from '@/lib/api';
import {
  useCancelIptvHealthCheck,
  useDeleteIptvSource,
  useIptvAccess,
  useIptvChannelGroups,
  useIptvChannels,
  useIptvHealthCheckStatus,
  useIptvSources,
  useIptvStreamTicket,
  useRecordChannels,
  useRefreshIptvSource,
  useRestoreIptvSourceChannels,
  useStartIptvHealthCheck,
  useUpdateSystemSettings,
} from '@/hooks/queries';
import { getAccessToken } from '@/lib/tokenStore';
import { desktopFiles, isDesktop } from '@/lib/desktopBridge';
import { Badge } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Checkbox, Input, Select } from '@/components/ui/Form';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { ThemeToggle } from '@/components/ThemeToggle';
import { HlsPlayer } from '@/components/iptv/HlsPlayer';
import { IptvSourceDialog } from '@/components/iptv/IptvSourceDialog';
import {
  ScheduleDialog,
  type ScheduleChannelSeed,
} from '@/components/schedules/ScheduleDialog';

const PAGE_SIZE = 60;
const HOVER_ACTION = 'pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:focus-visible:opacity-100';

/* -------------------------------------------------------------------------- */
/* Channel logo (proxied)                                                    */
/* -------------------------------------------------------------------------- */

function ChannelLogo({ channel, size = 32 }: { channel: IptvChannel; size?: number }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const token = getAccessToken();

  // Every channel gets a deterministic fallback tint from its id, so the grid
  // never looks broken while logos load (or when a source ships none).
  const hue = useMemo(() => {
    let hash = 0;
    for (let index = 0; index < channel.id.length; index += 1) {
      hash = (hash * 31 + channel.id.charCodeAt(index)) % 360;
    }
    return hash;
  }, [channel.id]);

  if (channel.logoUrl === null || channel.logoUrl === undefined || failed || !loaded) {
    if (!failed && channel.logoUrl != null) {
      // Render the fallback underneath and swap when the image is ready.
      return (
        <>
          <div
            className="grid shrink-0 place-items-center rounded-[var(--radius-xs)] font-semibold text-white/90"
            style={{
              width: size,
              height: size,
              fontSize: size * 0.4,
              background: `linear-gradient(135deg, hsl(${hue} 62% 42%), hsl(${(hue + 40) % 360} 58% 32%))`,
            }}
            aria-hidden
          >
            {channel.name.slice(0, 1).toUpperCase()}
          </div>
          <img
            src={iptvApi.imageProxyUrl(channel.logoUrl, token)}
            alt=""
            width={size}
            height={size}
            loading="lazy"
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
            className="hidden"
          />
        </>
      );
    }
    return (
      <div
        className="grid shrink-0 place-items-center rounded-[var(--radius-xs)] font-semibold text-white/90"
        style={{
          width: size,
          height: size,
          fontSize: size * 0.4,
          background: `linear-gradient(135deg, hsl(${hue} 62% 42%), hsl(${(hue + 40) % 360} 58% 32%))`,
        }}
        aria-hidden
      >
        {channel.name.slice(0, 1).toUpperCase()}
      </div>
    );
  }

  return (
    <img
      src={iptvApi.imageProxyUrl(channel.logoUrl, token)}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className="shrink-0 rounded-[var(--radius-xs)] bg-[var(--bg-canvas)] object-contain"
      style={{ width: size, height: size }}
    />
  );
}

/* -------------------------------------------------------------------------- */
/* Latency tone                                                              */
/* -------------------------------------------------------------------------- */

/** Colour the measured round-trip so a slow-but-alive channel is obvious. */
function latencyTone(latencyMs: number): string {
  if (latencyMs < 300) return 'text-[var(--status-success)]';
  if (latencyMs < 800) return 'text-[var(--status-warning)]';
  return 'text-[var(--text-muted)]';
}

/* -------------------------------------------------------------------------- */
/* Source list                                                              */
/* -------------------------------------------------------------------------- */

function SourceList({
  sources,
  selectedId,
  onSelect,
  onRefresh,
  refreshingId,
  userId,
  canManage,
  onEdit,
  onDelete,
  onVerify,
  onRestore,
  busy,
}: {
  sources: IptvSource[];
  selectedId: string | null;
  onSelect: (source: IptvSource | null) => void;
  onRefresh: (id: string) => void;
  refreshingId: string | null;
  userId: string | undefined;
  canManage?: boolean;
  onEdit?: (source: IptvSource) => void;
  onDelete?: (source: IptvSource) => void;
  onVerify?: (source: IptvSource) => void;
  onRestore?: (source: IptvSource) => void;
  /** A sweep is running: every per-source action is disabled. */
  busy?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        onClick={() => onSelect(null)}
        className={cn(
          'flex items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-[12px] transition-colors',
          selectedId === null
            ? 'bg-[var(--accent-primary-soft)] font-medium text-[var(--accent-primary)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--status-neutral-soft)]',
        )}
      >
        <Layers size={13} className="shrink-0" />
        <span className="flex-1 truncate">全部频道</span>
      </button>

      {sources.map((source) => {
        const active = source.id === selectedId;
        const manageable = canManage === true || source.userId === userId;
        const excluded = source.disabledChannelCount ?? 0;
        return (
          <div
            key={source.id}
            className={cn(
              'group flex items-center gap-1 rounded-[var(--radius-sm)] px-1 transition-colors',
              active ? 'bg-[var(--accent-primary-soft)]' : 'hover:bg-[var(--status-neutral-soft)]',
            )}
          >
            <button
              type="button"
              onClick={() => onSelect(source)}
              className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-1 text-left"
              title={source.name}
            >
              <Radio
                size={13}
                className={cn('shrink-0', active ? 'text-[var(--accent-primary)]' : 'text-[var(--text-muted)]')}
              />
              <span className="min-w-0 flex-1">
                <span
                  className={cn(
                    'block truncate text-[12px]',
                    active ? 'font-medium text-[var(--accent-primary)]' : 'text-[var(--text-secondary)]',
                  )}
                >
                  {source.name}
                </span>
                <span className="block truncate text-[10px] text-[var(--text-muted)]">
                  {source.channelCount ?? 0} 个频道
                  {excluded > 0 ? ` · 已排除 ${excluded}` : ''}
                  {source.syncStatus === 'syncing'
                    ? ' · 同步中'
                    : source.syncStatus === 'failed'
                      ? ' · 同步失败'
                      : source.lastSyncedAt !== null && source.lastSyncedAt !== undefined
                        ? ' · 已同步'
                        : ''}
                </span>
              </span>
            </button>
            {manageable ? (
              <IconButton
                label={`验证 ${source.name} 的频道可用性`}
                size="sm"
                disabled={!source.isEnabled || busy === true}
                onClick={() => onVerify?.(source)}
                className={HOVER_ACTION}
              >
                <ShieldCheck size={11} />
              </IconButton>
            ) : null}
            {manageable && excluded > 0 ? (
              <IconButton
                label={`恢复 ${source.name} 中已排除的 ${excluded} 个频道`}
                size="sm"
                disabled={!source.isEnabled || busy === true}
                onClick={() => onRestore?.(source)}
                className={HOVER_ACTION}
              >
                <RotateCcw size={11} />
              </IconButton>
            ) : null}
            {manageable ? (
              <IconButton
                label={source.syncStatus === 'syncing' ? '正在同步' : '重新同步订阅源'}
                size="sm"
                disabled={!source.isEnabled || refreshingId !== null || busy === true}
                onClick={() => onRefresh(source.id)}
                className={HOVER_ACTION}
              >
                <RefreshCw
                  size={11}
                  className={refreshingId === source.id ? 'animate-[sf-spin_0.8s_linear_infinite]' : undefined}
                />
              </IconButton>
            ) : null}
            {canManage === true ? (
              <>
                <IconButton
                  label="编辑订阅源"
                  size="sm"
                  onClick={() => onEdit?.(source)}
                  className={HOVER_ACTION}
                >
                  <Pencil size={11} />
                </IconButton>
                <IconButton
                  label="删除订阅源"
                  size="sm"
                  onClick={() => onDelete?.(source)}
                  className={cn(HOVER_ACTION, 'hover:text-[var(--status-recording)]')}
                >
                  <Trash2 size={11} />
                </IconButton>
              </>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Page                                                                     */
/* -------------------------------------------------------------------------- */

export function IptvPage(): React.JSX.Element {
  const user = useAuthStore((state) => state.user);
  const isAdmin = useAuthStore((state) => state.isAdmin());
  const openTab = useTerminalStore((state) => state.openTab);
  const sources = useIptvSources();
  const access = useIptvAccess();
  const refreshSource = useRefreshIptvSource();
  const recordChannels = useRecordChannels();
  const deleteSource = useDeleteIptvSource();
  const updateSettings = useUpdateSystemSettings();
  const startHealthCheck = useStartIptvHealthCheck();
  const cancelHealthCheck = useCancelIptvHealthCheck();
  const restoreChannels = useRestoreIptvSourceChannels();

  const [sourceId, setSourceId] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [groupTitle, setGroupTitle] = useState('');
  const [page, setPage] = useState(0);
  const [selectedChannel, setSelectedChannel] = useState<IptvChannel | null>(null);
  const streamTicket = useIptvStreamTicket(selectedChannel?.id ?? null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [sourceDialogOpen, setSourceDialogOpen] = useState(false);
  const [editingSource, setEditingSource] = useState<IptvSource | null>(null);
  const [deletingSource, setDeletingSource] = useState<IptvSource | null>(null);
  const [scheduleDialogOpen, setScheduleDialogOpen] = useState(false);
  const [scheduleSeed, setScheduleSeed] = useState<ScheduleChannelSeed | null>(null);
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null);

  // A 403 from `/iptv/sources` means the whole IPTV feature is disabled.
  const iptvDisabled =
    sources.isError &&
    sources.error instanceof ApiError &&
    (sources.error.status === 403 || sources.error.code === 'FORBIDDEN');

  // Debounced server-side search: the channel table can hold thousands of rows.
  const debouncedSetSearch = useMemo(
    () => debounce((value: string) => {
      setSearch(value);
      setPage(0);
    }, 300),
    [],
  );

  useEffect(() => () => debouncedSetSearch.cancel(), [debouncedSetSearch]);

  const channels = useIptvChannels(
    {
      ...(sourceId === null ? {} : { sourceId }),
      ...(search === '' ? {} : { q: search }),
      ...(groupTitle === '' ? {} : { groupTitle }),
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    },
    { enabled: !iptvDisabled },
  );

  const channelGroups = useIptvChannelGroups(
    {
      ...(sourceId === null ? {} : { sourceId }),
      ...(search === '' ? {} : { q: search }),
      ...(groupTitle === '' ? {} : { groupTitle }),
    },
    { enabled: !iptvDisabled },
  );

  const healthCheck = useIptvHealthCheckStatus({ enabled: !iptvDisabled });
  const activeJob = healthCheck.data?.job ?? null;
  const checking = activeJob?.status === 'running';

  /* -- Availability sweep ------------------------------------------------- */

  const verifySource = (source: IptvSource | null): void => {
    void startHealthCheck
      .mutateAsync({
        ...(source === null ? {} : { sourceId: source.id }),
        excludeUnavailable: true,
      })
      .then((job) => {
        toast.success('开始验证频道可用性', `${job.total} 个频道，不可用的将自动排除`);
      })
      .catch((error: unknown) => {
        toast.error(
          '无法开始验证',
          error instanceof ApiError || error instanceof Error ? error.message : undefined,
        );
      });
  };

  const restoreExcluded = (source: IptvSource): void => {
    void restoreChannels
      .mutateAsync(source.id)
      .then((result) => {
        toast.success(
          result.restored > 0 ? `已恢复 ${result.restored} 个频道` : '没有需要恢复的频道',
          source.name,
        );
      })
      .catch((error: unknown) => {
        toast.error('恢复失败', error instanceof Error ? error.message : undefined);
      });
  };

  // Excluded channels must leave the grid as soon as they are written, so refresh
  // the list while the sweep makes progress and once more when it ends.
  const excludedCount = activeJob?.excluded ?? 0;
  const jobStatus = activeJob?.status ?? null;
  const refetchChannels = channels.refetch;
  const refetchGroups = channelGroups.refetch;
  const refetchSources = sources.refetch;
  useEffect(() => {
    if (excludedCount === 0 && jobStatus !== 'completed') return;
    void refetchChannels();
    void refetchGroups();
    void refetchSources();
  }, [excludedCount, jobStatus, refetchChannels, refetchGroups, refetchSources]);

  const announcedJobId = useMemo(() => ({ value: null as string | null }), []);
  useEffect(() => {
    if (activeJob === null) return;
    if (activeJob.status !== 'completed' && activeJob.status !== 'cancelled') return;
    if (activeJob.checked === 0) return;
    if (announcedJobId.value === activeJob.id) return;
    announcedJobId.value = activeJob.id;
    toast.success(
      activeJob.status === 'completed' ? '频道验证完成' : '已停止验证',
      `可用 ${activeJob.online} 个 · 不可用 ${activeJob.offline} 个${
        activeJob.excluded > 0 ? ` · 已排除 ${activeJob.excluded} 个` : ''
      }`,
    );
  }, [activeJob, announcedJobId]);

  const channelList = channels.data ?? [];
  const totalChannels = channelGroups.data?.total ?? channelList.length;
  const totalPages = Math.max(1, Math.ceil(totalChannels / PAGE_SIZE));

  /** Distinct source-provided groups across ALL pages (server aggregate). */
  const groupOptions = useMemo(() => {
    const options = [{ value: '', label: '全部分类' }];
    for (const title of channelGroups.data?.groups ?? []) {
      options.push({ value: title, label: title });
    }
    return options;
  }, [channelGroups.data]);

  const enableIptv = (): void => {
    void updateSettings
      .mutateAsync({ iptvEnabled: true })
      .then(() => toast.success('IPTV 功能已启用'))
      .catch((error: unknown) =>
        toast.error('启用失败', error instanceof Error ? error.message : undefined),
      );
  };

  const openCreateSource = (): void => {
    setEditingSource(null);
    setSourceDialogOpen(true);
  };

  const openEditSource = (source: IptvSource): void => {
    setEditingSource(source);
    setSourceDialogOpen(true);
  };

  /** Access control: a non-admin only sees the sources their group may use. */
  const visibleSources = sources.data ?? [];

  const aclDenied = !isAdmin && access.data !== undefined && !access.data.allowAllSources && visibleSources.length === 0;

  const toggleChecked = useCallback((channelId: string) => {
    setChecked((current) => {
      const next = new Set(current);
      if (next.has(channelId)) next.delete(channelId);
      else next.add(channelId);
      return next;
    });
  }, []);

  const toggleAllVisible = useCallback(
    (value: boolean) => {
      setChecked((current) => {
        const next = new Set(current);
        for (const channel of channelList) {
          if (value) next.add(channel.id);
          else next.delete(channel.id);
        }
        return next;
      });
    },
    [channelList],
  );

  const recordSelected = async (channelIds: string[]): Promise<void> => {
    if (channelIds.length === 0) return;
    try {
      const tasks = await recordChannels.mutateAsync(channelIds);
      toast.success(
        '已加入录制队列',
        `${tasks.length} 个频道${user?.username === undefined ? '' : ` · ${user.username}`}`,
      );
      setChecked(new Set());
      const first = tasks[0];
      if (first !== undefined) openTab(first.id);
    } catch (error) {
      toast.error(
        '加入录制队列失败',
        error instanceof ApiError ? error.message : error instanceof Error ? error.message : undefined,
      );
    }
  };

  const totalChecked = checked.size;
  const allVisibleChecked = channelList.length > 0 && channelList.every((channel) => checked.has(channel.id));
  const showJobBanner = activeJob !== null && (checking || activeJob.id !== dismissedJobId);
  const scopedSource = sourceId === null ? null : visibleSources.find((source) => source.id === sourceId) ?? null;

  return (
    <div className="flex flex-col gap-3 px-3 py-3 md:px-5 md:py-4">
      {/* Header ------------------------------------------------------ */}
      <header className="flex flex-wrap items-center gap-2">
        <div className="min-w-0">
          <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">直播 / IPTV</h1>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            订阅源频道实时预览，勾选后一键加入录制队列
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          {isAdmin && !iptvDisabled ? (
            <>
              <Button
                variant="secondary"
                size="md"
                icon={<ShieldCheck size={14} />}
                loading={startHealthCheck.isPending}
                disabled={checking === true}
                onClick={() => verifySource(scopedSource)}
              >
                {sourceId === null ? '一键验源并排除不可用' : '验证当前源'}
              </Button>
              <Button variant="secondary" size="md" icon={<Plus size={14} />} onClick={openCreateSource}>
                新增订阅源
              </Button>
            </>
          ) : null}
          {totalChecked > 0 ? (
            <Button
              variant="primary"
              size="md"
              icon={<CirclePlay size={14} />}
              loading={recordChannels.isPending}
              onClick={() => void recordSelected(Array.from(checked))}
            >
              录制所选 {totalChecked}
            </Button>
          ) : null}
          <div className="hidden sm:block">
            <ThemeToggle />
          </div>
        </div>
      </header>

      {iptvDisabled ? (
        <Card className="items-center py-10 text-center">
          <Signal size={20} className="mx-auto text-[var(--text-muted)]" />
          <p className="mt-2 text-[13px] font-medium text-[var(--text-primary)]">IPTV 功能尚未启用</p>
          <p className="mx-auto mt-1 max-w-[400px] text-[11px] leading-relaxed text-[var(--text-muted)]">
            {isAdmin
              ? 'IPTV / 直播功能当前处于关闭状态。你可以一键启用，然后新增订阅源、预览与录制频道。'
              : 'IPTV / 直播功能当前处于关闭状态，请联系管理员在「系统管理 → 系统设置」中开启。'}
          </p>
          {isAdmin ? (
            <div className="mt-3 flex items-center justify-center gap-2">
              <Button variant="primary" size="md" icon={<Signal size={14} />} loading={updateSettings.isPending} onClick={enableIptv}>
                立即启用 IPTV 功能
              </Button>
              <Link to="/admin?tab=iptv">
                <Button variant="ghost" size="md" icon={<Settings2 size={14} />}>
                  前往系统管理
                </Button>
              </Link>
            </div>
          ) : null}
        </Card>
      ) : sources.isError ? (
        <Card className="items-center gap-2 py-8 text-center">
          <p role="alert" className="text-[12px] text-[var(--status-recording)]">加载 IPTV 订阅源失败</p>
          <Button size="sm" onClick={() => void sources.refetch()}>重试</Button>
        </Card>
      ) : aclDenied ? (
        <Card className="items-center py-10 text-center">
          <Signal size={20} className="mx-auto text-[var(--text-muted)]" />
          <p className="mt-2 text-[13px] font-medium text-[var(--text-primary)]">暂无 IPTV 访问权限</p>
          <p className="mx-auto mt-1 max-w-[360px] text-[11px] leading-relaxed text-[var(--text-muted)]">
            你的用户组未被授权任何订阅源。请联系管理员在「系统管理 → 用户组 → IPTV 权限」中开通。
          </p>
        </Card>
      ) : (
        <div className="grid gap-3 lg:grid-cols-[224px_minmax(0,1fr)] xl:grid-cols-[224px_minmax(0,1fr)_minmax(340px,410px)]">
          {/* Sources -------------------------------------------------- */}
          <Card className="order-2 h-fit lg:order-1">
            <div className="mb-1.5 flex items-center gap-1.5">
              <Tv size={13} className="text-[var(--accent-primary)]" />
              <h2 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
                订阅源
              </h2>
            </div>
            {sources.isPending ? (
              <div className="flex flex-col gap-1">
                {Array.from({ length: 3 }, (_, index) => (
                  <div key={index} className="h-9 animate-pulse rounded-[var(--radius-sm)] bg-[var(--status-neutral-soft)]" />
                ))}
              </div>
            ) : visibleSources.length === 0 ? (
              <div className="py-4 text-center">
                <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                  还没有可用的订阅源。
                  <br />
                  {isAdmin ? '点击下方按钮新增订阅源。' : '请联系管理员开通。'}
                </p>
                {isAdmin ? (
                  <Button size="sm" variant="secondary" className="mt-2" icon={<Plus size={12} />} onClick={openCreateSource}>
                    新增订阅源
                  </Button>
                ) : null}
              </div>
            ) : (
              <>
                <SourceList
                  sources={visibleSources}
                  selectedId={sourceId}
                  onSelect={(source) => {
                    setSourceId(source === null ? null : source.id);
                    setPage(0);
                    setGroupTitle('');
                  }}
                  onRefresh={(id) => {
                    void refreshSource
                      .mutateAsync(id)
                      .then(() => toast.success('频道同步完成'))
                      .catch((error: unknown) =>
                        toast.error('同步失败', error instanceof Error ? error.message : undefined),
                      );
                  }}
                  refreshingId={refreshSource.isPending ? (refreshSource.variables ?? null) : null}
                  userId={user?.id}
                  canManage={isAdmin}
                  onEdit={openEditSource}
                  onDelete={(source) => setDeletingSource(source)}
                  onVerify={verifySource}
                  onRestore={restoreExcluded}
                  busy={checking === true || restoreChannels.isPending}
                />
                {isAdmin ? (
                  <div className="mt-2 flex items-center gap-1 border-t border-[var(--border-subtle)] pt-2">
                    <Button size="sm" variant="ghost" icon={<Plus size={12} />} onClick={openCreateSource}>
                      新增订阅源
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </Card>

          {/* Stage ---------------------------------------------------- */}
          <div className="order-1 lg:order-2 xl:sticky xl:top-0 xl:z-10 xl:h-fit xl:order-3">
            <HlsPlayer
              key={selectedChannel?.id}
              src={streamTicket.data ?? null}
              title={selectedChannel?.name}
              preparing={selectedChannel !== null && streamTicket.isPending}
              sourceError={streamTicket.isError ? '无法获取播放凭据，请重试' : undefined}
              placeholder={
                <span>
                  从下方频道网格选择频道
                  <br />
                  预览会在此处播放
                </span>
              }
              overlay={
                selectedChannel !== null &&
                selectedChannel.groupTitle !== null &&
                selectedChannel.groupTitle !== undefined ? (
                  <Badge className="!bg-black/50 !text-white/70 backdrop-blur">
                    {selectedChannel.groupTitle}
                  </Badge>
                ) : undefined
              }
            />

            {selectedChannel !== null ? (
              <div className="mt-1.5 flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]">
                    {truncateMiddle(selectedChannel.url, 60)}
                  </span>
                  <IconButton label="关闭预览" size="sm" onClick={() => setSelectedChannel(null)}>
                    <X size={12} />
                  </IconButton>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {streamTicket.isError ? (
                    <Button size="sm" variant="secondary" onClick={() => void streamTicket.refetch()}>
                      重试预览
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<CirclePlay size={12} />}
                    loading={recordChannels.isPending}
                    onClick={() => void recordSelected([selectedChannel.id])}
                  >
                    录制此频道
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<CalendarClock size={12} />}
                    onClick={() => {
                      setScheduleSeed({
                        name: selectedChannel.name,
                        url: selectedChannel.url,
                        channelId: selectedChannel.id,
                      });
                      setScheduleDialogOpen(true);
                    }}
                  >
                    定时录制
                  </Button>
                  {isDesktop() ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<MonitorPlay size={12} />}
                      onClick={() => {
                        void desktopFiles
                          .openWithPlayer({ path: selectedChannel.url })
                          .catch((error: unknown) => {
                            toast.error(
                              '无法打开本地播放器',
                              error instanceof Error ? error.message : undefined,
                            );
                          });
                      }}
                    >
                      本地播放器
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {/* Channel browser ---------------------------------------- */}
          <Card className="order-3 flex min-w-0 flex-col lg:order-3 xl:order-2">
            {/* Availability sweep banner ----------------------------- */}
            {showJobBanner && activeJob !== null ? (
              <div
                className={cn(
                  'mb-2 rounded-[var(--radius-md)] border px-2.5 py-2',
                  checking
                    ? 'border-[var(--accent-primary)]/40 bg-[var(--accent-primary-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]',
                )}
                role="status"
              >
                <div className="flex items-center gap-1.5">
                  <ShieldCheck
                    size={12}
                    className={checking ? 'text-[var(--accent-primary)]' : 'text-[var(--text-muted)]'}
                  />
                  <p className="min-w-0 flex-1 truncate text-[11px] font-medium text-[var(--text-primary)]">
                    {checking ? '正在验证频道可用性' : activeJob.status === 'cancelled' ? '验证已停止' : '验证完成'}
                    <span className="ml-1 font-normal text-[var(--text-muted)]">
                      · {activeJob.sourceName ?? '全部订阅源'}
                    </span>
                  </p>
                  {checking ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={cancelHealthCheck.isPending}
                      onClick={() => {
                        void cancelHealthCheck
                          .mutateAsync(activeJob.id)
                          .catch((error: unknown) =>
                            toast.error('停止失败', error instanceof Error ? error.message : undefined),
                          );
                      }}
                    >
                      停止验证
                    </Button>
                  ) : (
                    <IconButton
                      label="收起验证结果"
                      size="sm"
                      onClick={() => setDismissedJobId(activeJob.id)}
                    >
                      <X size={11} />
                    </IconButton>
                  )}
                </div>

                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--status-neutral-soft)]">
                  <div
                    className="h-full rounded-full bg-[var(--accent-primary)] transition-[width] duration-300"
                    style={{
                      width: `${activeJob.total === 0 ? 0 : Math.min(100, Math.round((activeJob.checked / activeJob.total) * 100))}%`,
                    }}
                  />
                </div>

                <p className="mt-1 text-[10px] tabular-nums text-[var(--text-muted)]">
                  {activeJob.checked} / {activeJob.total} · 可用 {activeJob.online}
                  {activeJob.excluded > 0 ? ` · 已排除 ${activeJob.excluded}` : ''}
                  {activeJob.offline > activeJob.excluded ? ` · 不可用 ${activeJob.offline}` : ''}
                  {activeJob.error !== null ? ` · ${activeJob.error}` : ''}
                </p>
              </div>
            ) : null}

            {/* Filters ---------------------------------------------- */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <Input
                  value={searchInput}
                  onChange={(event) => {
                    setSearchInput(event.target.value);
                    debouncedSetSearch(event.target.value);
                  }}
                  placeholder="搜索频道名称 / 分类"
                  leading={<Search size={13} />}
                  className="!h-8 !text-[12px]"
                  aria-label="搜索频道"
                  trailing={
                    searchInput !== '' ? (
                      <button
                        type="button"
                        onClick={() => {
                          debouncedSetSearch.cancel();
                          setSearchInput('');
                          setSearch('');
                          setPage(0);
                        }}
                        aria-label="清除搜索"
                        className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <X size={12} />
                      </button>
                    ) : undefined
                  }
                />
                <Select
                  value={groupTitle}
                  onChange={(event) => {
                    setGroupTitle(event.target.value);
                    setPage(0);
                  }}
                  options={groupOptions}
                  className="!h-8 !w-[126px] !text-[12px]"
                  aria-label="按分类筛选"
                />
              </div>

              <div className="flex items-center gap-2">
                <Checkbox
                  checked={allVisibleChecked}
                  onChange={toggleAllVisible}
                  label={`全选本页（${channelList.length}）`}
                  aria-label="全选本页频道"
                />
                {totalChecked > 0 ? (
                  <button
                    type="button"
                    onClick={() => setChecked(new Set())}
                    className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    清空已选（{totalChecked}）
                  </button>
                ) : null}
                <span className="ml-auto text-[10px] tabular-nums text-[var(--text-muted)]">
                  第 {page + 1} 页
                </span>
              </div>
            </div>

            {/* Grid ------------------------------------------------- */}
            <div className="mt-2 min-h-0 flex-1">
              {channels.isPending ? (
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {Array.from({ length: 9 }, (_, index) => (
                    <div
                      key={index}
                      className="h-[52px] animate-pulse rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                    />
                  ))}
                </div>
              ) : channels.isError || channelGroups.isError ? (
                <div className="flex flex-col items-center gap-2 py-8">
                  <p role="alert" className="text-[12px] text-[var(--status-recording)]">加载频道或分类失败</p>
                  <Button size="sm" onClick={() => void Promise.all([channels.refetch(), channelGroups.refetch()])}>重试</Button>
                </div>
              ) : channelList.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-1 py-12 text-center">
                  <Radio size={20} className="text-[var(--text-muted)]" />
                  <p className="text-[12px] text-[var(--text-secondary)]">
                    {search !== '' ? '没有匹配的频道' : '该订阅源还没有频道'}
                  </p>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {search !== ''
                      ? '试试更短的关键词，或切换分类'
                      : '在系统管理中触发一次同步，或检查订阅地址是否有效'}
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 xl:grid-cols-2 2xl:grid-cols-3">
                  {channelList.map((channel) => {
                    const isSelected = selectedChannel?.id === channel.id;
                    const isChecked = checked.has(channel.id);
                    const verified = channel.healthStatus === 'online' && channel.latencyMs != null;
                    return (
                      <div
                        key={channel.id}
                        className={cn(
                          'group relative flex items-center gap-2 rounded-[var(--radius-md)] border p-1.5 transition-colors',
                          isSelected
                            ? 'border-[var(--accent-primary)]/60 bg-[var(--accent-primary-soft)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]',
                        )}
                      >
                        <Checkbox
                          checked={isChecked}
                          onChange={() => toggleChecked(channel.id)}
                          aria-label={`选择 ${channel.name}`}
                        />
                        <button
                          type="button"
                          onClick={() => setSelectedChannel(channel)}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          title={channel.name}
                        >
                          <span className="hidden shrink-0 sm:block"><ChannelLogo channel={channel} size={30} /></span>
                          <span className="min-w-0 flex-1">
                            <span className="line-clamp-2 break-words text-[12px] font-medium leading-tight text-[var(--text-primary)]">
                              {channel.name}
                            </span>
                            <span className="flex items-center gap-1 truncate text-[10px] leading-tight text-[var(--text-muted)]">
                              <span className="truncate">{channel.groupTitle ?? channel.category ?? '未分类'}</span>
                              {verified ? (
                                <span
                                  className={cn('shrink-0 tabular-nums', latencyTone(channel.latencyMs ?? 0))}
                                  title="最近一次可用性验证的往返延迟"
                                >
                                  · {channel.latencyMs}ms
                                </span>
                              ) : channel.healthStatus === 'offline' ? (
                                <span className="shrink-0 text-[var(--status-recording)]" title="最近一次验证不可用">
                                  · 不可用
                                </span>
                              ) : null}
                            </span>
                          </span>
                        </button>
                        <IconButton
                          label={`录制 ${channel.name}`}
                          size="sm"
                          disabled={recordChannels.isPending}
                          onClick={() => void recordSelected([channel.id])}
                          className={cn(HOVER_ACTION, 'shrink-0 transition-opacity')}
                        >
                          <CirclePlay size={12} />
                        </IconButton>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Pagination ------------------------------------------- */}
            <div className="mt-2 flex items-center justify-between">
              <Button
                size="sm"
                variant="ghost"
                icon={<ChevronLeft size={12} />}
                disabled={page === 0 || channels.isFetching}
                onClick={() => setPage((value) => Math.max(0, value - 1))}
              >
                上一页
              </Button>
              <span className="text-[10px] text-[var(--text-muted)]">
                {channels.isFetching
                  ? '加载中…'
                  : `共 ${totalChannels} 个频道 · 第 ${page + 1} / ${totalPages} 页`}
              </span>
              <Button
                size="sm"
                variant="ghost"
                trailingIcon={<ChevronRight size={12} />}
                disabled={page + 1 >= totalPages || channels.isFetching}
                onClick={() => setPage((value) => value + 1)}
              >
                下一页
              </Button>
            </div>
          </Card>
        </div>
      )}

      {/* Sticky batch action bar (mobile + long lists) --------------- */}
      {totalChecked > 0 ? (
        <div className="sticky bottom-[calc(var(--mobile-tabbar-height)+8px)] z-10 flex items-center gap-2 rounded-[var(--radius-pill)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 shadow-[var(--shadow-lg)] md:bottom-3">
          <Square size={12} className="text-[var(--accent-primary)]" />
          <span className="text-[11px] text-[var(--text-secondary)]">已选 {totalChecked} 个频道</span>
          <Button
            size="sm"
            variant="primary"
            className="ml-auto"
            icon={<CirclePlay size={12} />}
            loading={recordChannels.isPending}
            onClick={() => void recordSelected(Array.from(checked))}
          >
            加入录制队列
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setChecked(new Set())}>
            取消
          </Button>
        </div>
      ) : null}

      <IptvSourceDialog
        open={sourceDialogOpen}
        onClose={() => {
          setSourceDialogOpen(false);
          setEditingSource(null);
        }}
        source={editingSource}
      />

      <ConfirmDialog
        open={deletingSource !== null}
        title="删除订阅源"
        tone="danger"
        message={
          <>
            将删除订阅源 <strong>{deletingSource?.name}</strong> 及其全部频道。此操作无法撤销。
          </>
        }
        confirmLabel="删除"
        loading={deleteSource.isPending}
        onConfirm={() => {
          const target = deletingSource;
          if (target === null) return;
          void deleteSource.mutateAsync(target.id)
            .then(() => {
              setDeletingSource(null);
              if (sourceId !== target.id) return;
              setSourceId(null);
              setGroupTitle('');
              setPage(0);
            })
            .catch((error: Error) => toast.error('删除订阅源失败', error.message));
        }}
        onCancel={() => setDeletingSource(null)}
      />

      <ScheduleDialog
        open={scheduleDialogOpen}
        onClose={() => {
          setScheduleDialogOpen(false);
          setScheduleSeed(null);
        }}
        initial={scheduleSeed}
      />
    </div>
  );
}
