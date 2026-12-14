/**
 * `IptvPage` — live IPTV / 直播 workspace (`/iptv`).
 *
 * Layout is a viewport-locked master–detail studio on desktop and a natural
 * scrolling column on mobile:
 *
 *   header        title · live counts · 一键验源 · 新增订阅源 · theme
 *   workspace     ┌ 订阅源 rail ┐ ┌ 频道浏览 ┐ ┌ 预览（仅选中时） ┐
 *
 * The previous revision packed four fixed columns into one row (source list +
 * channel grid + an always-present 16:9 stage) and put five icon buttons inside
 * every 224px source row. On a 1280px Windows window that left the source names
 * one character wide. The redesign moves every per-source action into one menu
 * (see `SourceRail`), gives the channel list the whole centre column, and mounts
 * the preview stage only when a channel is actually selected.
 *
 * Transport stays out of this file: everything comes from `hooks/queries`.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus, ShieldCheck, Signal, Settings2, Square, Tv, CirclePlay } from 'lucide-react';
import type { IptvChannel, IptvSource, RecordingOptions, StreamVariant } from '@m3u8-studio/shared';

import { cn, debounce } from '@/lib/utils';
import { useAuthStore } from '@/stores/authStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { toast } from '@/stores/uiStore';
import { ApiError } from '@/lib/apiClient';
import {
  useDeleteIptvSource,
  useIptvAccess,
  useIptvChannelGroups,
  useIptvChannels,
  useIptvHealthCheckStatus,
  useIptvSources,
  useIptvStreamTicket,
  useRecordChannels,
  useRefreshIptvSource,
  useReportChannelBitrate,
  useRestoreIptvSourceChannels,
  useStartIptvHealthCheck,
  useUpdateSystemSettings,
} from '@/hooks/queries';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { ThemeToggle } from '@/components/ThemeToggle';
import { ChannelBrowser } from '@/components/iptv/ChannelBrowser';
import { IptvSourceDialog } from '@/components/iptv/IptvSourceDialog';
import { PreviewPanel } from '@/components/iptv/PreviewPanel';
import { SourceRail } from '@/components/iptv/SourceRail';
import { QualityPickerDialog, type QualitySelection } from '@/components/tasks/QualityPickerDialog';
import {
  defaultQualityPolicyFor,
  useQualityPreferenceStore,
} from '@/stores/qualityPreferenceStore';
import { tasksApi } from '@/lib/api';
import { ScheduleDialog, type ScheduleChannelSeed } from '@/components/schedules/ScheduleDialog';

const PAGE_SIZE = 60;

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
  const restoreChannels = useRestoreIptvSourceChannels();
  const reportChannelBitrate = useReportChannelBitrate();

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

  // --- Quality selection -------------------------------------------------
  const qualityMode = useQualityPreferenceStore((state) => state.mode);
  const setQualityMode = useQualityPreferenceStore((state) => state.setMode);
  const [probing, setProbing] = useState(false);
  const [qualityPrompt, setQualityPrompt] = useState<{
    channelId: string;
    title: string;
    variants: StreamVariant[];
    hasSeparateAudio: boolean;
  } | null>(null);

  // A 403 from `/iptv/sources` means the whole IPTV feature is disabled.
  const iptvDisabled =
    sources.isError &&
    sources.error instanceof ApiError &&
    (sources.error.status === 403 || sources.error.code === 'FORBIDDEN');

  // Debounced server-side search: the channel table can hold thousands of rows.
  const debouncedSetSearch = useMemo(
    () =>
      debounce((value: string) => {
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

  const verifySource = useCallback(
    (source: IptvSource | null): void => {
      void startHealthCheck
        .mutateAsync({
          ...(source === null ? {} : { sourceId: source.id }),
          excludeUnavailable: true,
        })
        .then((job) => {
          toast.success('开始验证频道可用性', `${job.total} 个频道，不可用的将自动排除`);
        })
        .catch((error: unknown) => {
          toast.error('无法开始验证', error instanceof ApiError || error instanceof Error ? error.message : undefined);
        });
    },
    [startHealthCheck],
  );

  const restoreExcluded = useCallback(
    (source: IptvSource): void => {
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
    },
    [restoreChannels],
  );

  const syncSource = useCallback(
    (id: string): void => {
      void refreshSource
        .mutateAsync(id)
        .then(() => toast.success('频道同步完成'))
        .catch((error: unknown) => toast.error('同步失败', error instanceof Error ? error.message : undefined));
    },
    [refreshSource],
  );

  const channelList = channels.data ?? [];
  const totalChannels = channelGroups.data?.total ?? channelList.length;
  const totalPages = Math.max(1, Math.ceil(totalChannels / PAGE_SIZE));

  /**
   * The selected channel, refreshed from the current page when it is on it.
   *
   * `selectedChannel` is a snapshot taken at click time, so it would keep showing
   * a stale latency/bitrate after a sweep or a write-back. Re-reading the live row
   * keeps the preview in step without a second request.
   */
  const activeSelectedChannel =
    selectedChannel === null
      ? null
      : channelList.find((row) => row.id === selectedChannel.id) ?? selectedChannel;

  /**
   * Persist a bitrate the preview measured from its own segments.
   *
   * Silent by design: this is telemetry, not a user action — a failure must never
   * interrupt playback with a toast. A value within 10% of the stored one is
   * skipped entirely, otherwise every quality switch would rewrite the row.
   */
  const handleBitrateMeasured = useCallback(
    (channelId: string, bitrateKbps: number): void => {
      const known =
        channelList.find((row) => row.id === channelId)?.bitrateKbps ??
        (selectedChannel?.id === channelId ? selectedChannel.bitrateKbps : null) ??
        null;
      if (known !== null && known > 0 && Math.abs(bitrateKbps - known) / known < 0.1) return;

      setSelectedChannel((current) =>
        current?.id === channelId ? { ...current, bitrateKbps } : current,
      );
      reportChannelBitrate.mutate({ id: channelId, bitrateKbps });
    },
    [channelList, reportChannelBitrate, selectedChannel],
  );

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
      .catch((error: unknown) => toast.error('启用失败', error instanceof Error ? error.message : undefined));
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

  const aclDenied =
    !isAdmin && access.data !== undefined && !access.data.allowAllSources && visibleSources.length === 0;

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

  /** Enqueue the channels with the given options and surface the result. */
  const submitRecord = useCallback(
    async (channelIds: string[], options: RecordingOptions | null): Promise<void> => {
      try {
        // `null` means "the server's own defaults" (`autoSelect` + real-time merge +
        // highest quality), which keeps the request identical to the pre-quality
        // behaviour for every single-bitrate channel.
        const tasks = await recordChannels.mutateAsync(
          options === null ? channelIds : { channelIds, options },
        );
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
    },
    [openTab, recordChannels, user?.username],
  );

  /** Default options every IPTV recording starts from. */
  const baseOptions = useCallback(
    (extra: Partial<RecordingOptions>): RecordingOptions => ({
      // The recorder runs detached, so it must never reach its interactive menu.
      autoSelect: true,
      liveRealTimeMerge: true,
      ...extra,
    }),
    [],
  );

  /**
   * Options for the given policy, or `null` when they equal the server defaults.
   *
   * The server already records IPTV channels with `autoSelect` + real-time merge
   * (highest quality), so sending that again would only enlarge the request.
   */
  const optionsForPolicy = useCallback(
    (policy: string): RecordingOptions | null => (policy === 'best' ? null : baseOptions({ qualityPolicy: policy as RecordingOptions['qualityPolicy'] })),
    [baseOptions],
  );

  const recordingPending = recordChannels.isPending || probing || qualityPrompt !== null;

  /** Record one or many channels, asking for a quality only when it is meaningful. */
  const recordSelected = useCallback(
    async (channelIds: string[]): Promise<void> => {
      if (channelIds.length === 0 || recordingPending) return;

      // A batch never interrupts: one dialog per channel would be unusable, and
      // these lists are mostly single-bitrate anyway.
      if (channelIds.length > 1 || qualityMode !== 'ask') {
        await submitRecord(
          channelIds,
          optionsForPolicy(defaultQualityPolicyFor(qualityMode)),
        );
        return;
      }

      const channelId = channelIds[0] as string;
      const channel =
        channelList.find((row) => row.id === channelId) ??
        (selectedChannel?.id === channelId ? selectedChannel : null);

      // Probe the current recording source, not the preview's playable levels.
      setProbing(true);
      let detected: { variants: StreamVariant[]; hasSeparateAudio: boolean } | null = null;
      try {
        const probe = await tasksApi.probeStream({ channelId });
        if (probe.kind === 'master' && probe.variants.length >= 2) {
          detected = { variants: probe.variants, hasSeparateAudio: probe.hasSeparateAudio };
        }
      } catch {
        detected = null;
      } finally {
        setProbing(false);
      }

      if (detected !== null) {
        setQualityPrompt({
          channelId,
          title: channel?.name ?? '',
          variants: detected.variants,
          hasSeparateAudio: detected.hasSeparateAudio,
        });
        return;
      }

      await submitRecord([channelId], optionsForPolicy('best'));
    },
    [channelList, optionsForPolicy, qualityMode, recordingPending, selectedChannel, submitRecord],
  );

  /** Apply the dialog's answer, then record that one channel. */
  const confirmQuality = useCallback(
    async (selection: QualitySelection): Promise<void> => {
      const prompt = qualityPrompt;
      if (prompt === null) return;
      setQualityPrompt(null);
      if (selection.rememberBest) setQualityMode('best');
      await submitRecord(
        [prompt.channelId],
        baseOptions({
          ...(selection.selectedVariant === undefined
            ? { qualityPolicy: selection.qualityPolicy ?? 'best' }
            : { selectedVariant: selection.selectedVariant }),
        }),
      );
    },
    [baseOptions, qualityPrompt, setQualityMode, submitRecord],
  );

  const recordOne = useCallback(
    (channel: IptvChannel) => {
      void recordSelected([channel.id]);
    },
    [recordSelected],
  );

  const openSchedule = useCallback((channel: IptvChannel) => {
    setScheduleSeed({
      name: channel.name,
      url: channel.url,
      channelId: channel.id,
    });
    setScheduleDialogOpen(true);
  }, []);

  const selectSource = useCallback((source: IptvSource | null) => {
    setSourceId(source === null ? null : source.id);
    setPage(0);
    setGroupTitle('');
    setChecked(new Set());
  }, []);

  const clearSearch = useCallback(() => {
    debouncedSetSearch.cancel();
    setSearchInput('');
    setSearch('');
    setPage(0);
  }, [debouncedSetSearch]);

  const totalChecked = checked.size;
  const scopedSource = sourceId === null ? null : visibleSources.find((source) => source.id === sourceId) ?? null;
  const totalSourceChannels = useMemo(
    () => visibleSources.reduce((sum, source) => sum + (source.channelCount ?? 0), 0),
    [visibleSources],
  );
  const canManageScopedSource =
    scopedSource !== null && (isAdmin || (user?.id !== undefined && scopedSource.userId === user.id));

  const showWorkspace = !iptvDisabled && !sources.isError && !aclDenied;

  return (
    <div
      className={cn(
        'flex flex-col gap-3 px-3 py-3 md:px-5 md:py-4',
        // Desktop: the page owns its height so the rail and list scroll independently.
        showWorkspace && 'lg:h-full lg:overflow-hidden',
      )}
    >
      {/* Header ------------------------------------------------------ */}
      <header className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">直播 / IPTV</h1>
            {showWorkspace && visibleSources.length > 0 ? (
              <Badge tone="neutral" className="!text-[10px]">
                {visibleSources.length} 个订阅源 · {totalSourceChannels} 频道
              </Badge>
            ) : null}
          </div>
          <p className="mt-0.5 hidden text-[11px] text-[var(--text-muted)] sm:block">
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
                title="验证频道可用性并自动排除不可用频道"
              >
                {sourceId === null ? '一键验源' : '验证当前源'}
              </Button>
              <Button variant="secondary" size="md" icon={<Plus size={14} />} onClick={openCreateSource}>
                新增订阅源
              </Button>
            </>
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
          <p role="alert" className="text-[12px] text-[var(--status-recording)]">
            加载 IPTV 订阅源失败
          </p>
          <Button size="sm" onClick={() => void sources.refetch()}>
            重试
          </Button>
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
        <>
          {visibleSources.length === 0 && !sources.isPending ? (
            <Card className="items-center py-8 text-center">
              <Tv size={20} className="mx-auto text-[var(--text-muted)]" />
              <p className="mt-2 text-[13px] font-medium text-[var(--text-primary)]">还没有可用的订阅源</p>
              <p className="mx-auto mt-1 max-w-[380px] text-[11px] leading-relaxed text-[var(--text-muted)]">
                {isAdmin
                  ? '新增一个 M3U / TXT / Xtream 订阅源，同步后即可在此预览与录制频道。'
                  : '请联系管理员为你开通可用的订阅源。'}
              </p>
              {isAdmin ? (
                <Button size="sm" variant="secondary" className="mt-2" icon={<Plus size={12} />} onClick={openCreateSource}>
                  新增订阅源
                </Button>
              ) : null}
            </Card>
          ) : (
            /* Workspace ------------------------------------------------ */
            <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
              <SourceRail
                sources={visibleSources}
                selectedId={sourceId}
                onSelect={selectSource}
                totalChannelCount={totalSourceChannels}
                isPending={sources.isPending}
                isAdmin={isAdmin}
                userId={user?.id}
                refreshingId={refreshSource.isPending ? (refreshSource.variables ?? null) : null}
                busy={checking === true || restoreChannels.isPending}
                onCreate={openCreateSource}
                onRefresh={syncSource}
                onEdit={openEditSource}
                onDelete={(source) => setDeletingSource(source)}
                onVerify={verifySource}
                onRestore={restoreExcluded}
              />

              <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 lg:flex-row">
                <ChannelBrowser
                  className="order-2 lg:order-1"
                  scopedSource={scopedSource}
                  canManageScopedSource={canManageScopedSource}
                  isAdmin={isAdmin}
                  activeJob={activeJob}
                  busy={checking === true || restoreChannels.isPending}
                  refreshingId={refreshSource.isPending ? (refreshSource.variables ?? null) : null}
                  searchInput={searchInput}
                  onSearchChange={(value) => {
                    setSearchInput(value);
                    debouncedSetSearch(value);
                  }}
                  onSearchClear={clearSearch}
                  groupTitle={groupTitle}
                  onGroupChange={(value) => {
                    setGroupTitle(value);
                    setPage(0);
                  }}
                  groupOptions={groupOptions}
                  channels={channelList}
                  channelsPending={channels.isPending}
                  channelsFetching={channels.isFetching}
                  channelsError={channels.isError || channelGroups.isError}
                  onRetryChannels={() => void Promise.all([channels.refetch(), channelGroups.refetch()])}
                  totalChannels={totalChannels}
                  page={page}
                  totalPages={totalPages}
                  onPageChange={setPage}
                  selectedChannelId={selectedChannel?.id ?? null}
                  onSelectChannel={setSelectedChannel}
                  checked={checked}
                  onToggleChecked={toggleChecked}
                  onToggleAllVisible={toggleAllVisible}
                  onClearChecked={() => setChecked(new Set())}
                  onRecordChannels={(ids) => void recordSelected(ids)}
                  recordingPending={recordingPending}
                  onVerifySource={verifySource}
                  onRefreshSource={syncSource}
                  onRestoreSource={restoreExcluded}
                  onEditSource={openEditSource}
                  onDeleteSource={(source) => setDeletingSource(source)}
                  previewOpen={selectedChannel !== null}
                />

                {selectedChannel !== null ? (
                  <PreviewPanel
                    className="order-1 lg:order-2"
                    channel={activeSelectedChannel ?? selectedChannel}
                    streamUrl={streamTicket.data ?? null}
                    preparing={streamTicket.isPending}
                    streamError={streamTicket.isError}
                    onRetryStream={() => void streamTicket.refetch()}
                    onClose={() => setSelectedChannel(null)}
                    onRecord={recordOne}
                    recordingPending={recordingPending}
                    onSchedule={openSchedule}
                    onBitrateMeasured={handleBitrateMeasured}
                  />
                ) : null}
              </div>
            </div>
          )}

          {/* Sticky batch action bar (mobile + narrow windows) ------------- */}
          {totalChecked > 0 ? (
            <div className="sticky bottom-[calc(var(--mobile-tabbar-height)+8px)] z-10 flex items-center gap-2 rounded-[var(--radius-pill)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 shadow-[var(--shadow-lg)] md:bottom-3 lg:hidden">
              <Square size={12} className="text-[var(--accent-primary)]" />
              <span className="text-[11px] text-[var(--text-secondary)]">已选 {totalChecked} 个频道</span>
              <Button
                size="sm"
                variant="primary"
                className="ml-auto"
                icon={<CirclePlay size={12} />}
                loading={recordingPending}
                onClick={() => void recordSelected(Array.from(checked))}
              >
                加入录制队列
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setChecked(new Set())}>
                取消
              </Button>
            </div>
          ) : null}
        </>
      )}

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
          void deleteSource
            .mutateAsync(target.id)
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

      <QualityPickerDialog
        open={qualityPrompt !== null}
        title={qualityPrompt?.title}
        variants={qualityPrompt?.variants ?? []}
        hasSeparateAudio={qualityPrompt?.hasSeparateAudio === true}
        onCancel={() => setQualityPrompt(null)}
        onConfirm={(selection) => void confirmQuality(selection)}
        pending={recordChannels.isPending}
      />
    </div>
  );
}
