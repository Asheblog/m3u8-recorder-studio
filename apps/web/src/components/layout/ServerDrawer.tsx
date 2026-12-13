/**
 * `ServerDrawer` — desktop-only left drawer.
 *
 * Two jobs, in two tabs:
 *
 * 1. **多服务器管理** — the vault is owned by the Electron main process
 *    (`window.streamForgeDesktop`). This drawer is a thin, honest UI over it:
 *    add / probe / switch / rename / remove, with the password-ish material
 *    (tokens) never leaving the main process.
 * 2. **本地增强设置** — download folder, preferred local player (PotPlayer /
 *    MPV / VLC / custom), auto-sync, tray behaviour.
 *
 * In a browser the drawer still renders (reachable from the sidebar gear) but
 * server management degrades to a read-only "当前为 Web 模式" note.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpCircle,
  Check,
  CircleAlert,
  Download,
  FolderOpen,
  HardDriveDownload,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Wifi,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  desktopServers,
  desktopSettings,
  desktopUpdater,
  isDesktop,
  refreshDesktopBootstrap,
  type DesktopServerProfile,
  type DesktopSettings,
  type HealthProbeResult,
  type LocalPlayerAvailability,
  type PlayerKind,
} from '@/lib/desktopBridge';
import { getRuntimeServer, onRuntimeServerChange } from '@/lib/runtimeConfig';
import { useUiStore, toast } from '@/stores/uiStore';
import { useUpdateStore } from '@/stores/updateStore';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Checkbox, Field, Input, Select, Switch } from '@/components/ui/Form';
import { Drawer, ConfirmDialog } from '@/components/ui/Overlay';
import { SectionTitle } from '@/components/ui/Card';
import { ChangePasswordDialog } from './ChangePasswordDialog';
import { KeyRound } from 'lucide-react';

type DrawerTab = 'servers' | 'local';

const PLAYER_OPTIONS: ReadonlyArray<{ value: PlayerKind | 'none'; label: string }> = [
  { value: 'none', label: '系统默认播放器' },
  { value: 'potplayer', label: 'PotPlayer' },
  { value: 'mpv', label: 'MPV' },
  { value: 'vlc', label: 'VLC' },
  { value: 'custom', label: '自定义可执行文件…' },
];

function latencyTone(latencyMs: number | null): { label: string; tone: 'success' | 'warning' | 'recording' | 'neutral' } {
  if (latencyMs === null) return { label: '未探测', tone: 'neutral' };
  if (latencyMs < 120) return { label: `${latencyMs}ms`, tone: 'success' };
  if (latencyMs < 400) return { label: `${latencyMs}ms`, tone: 'warning' };
  return { label: `${latencyMs}ms`, tone: 'recording' };
}

/* -------------------------------------------------------------------------- */
/* Add-server form                                                           */
/* -------------------------------------------------------------------------- */

function AddServerForm({ onAdded }: { onAdded: () => void }) {
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [allowInsecureTls, setAllowInsecureTls] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [probe, setProbe] = useState<HealthProbeResult | null>(null);

  const isHttps = baseUrl.trim().toLowerCase().startsWith('https://');

  const validate = async (): Promise<void> => {
    const result = await desktopServers.validateUrl(baseUrl);
    if (!result.ok) {
      setError(result.error);
      setProbe(null);
      return;
    }
    setError(null);
    // Pass the checkbox through so a self-signed NAS can be probed *before* a
    // profile exists (once saved, the persisted flag is authoritative).
    const probed = await desktopServers.probe(
      result.baseUrl,
      isHttps && allowInsecureTls ? { allowInsecureTls: true } : undefined,
    );
    setProbe(probed);
  };

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const validation = await desktopServers.validateUrl(baseUrl);
    if (!validation.ok) {
      setError(validation.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const trimmedName = name.trim() === '' ? new URL(validation.baseUrl).host : name.trim();
      // `allowInsecureTls` is only meaningful for https; sending it for an http
      // profile would just persist a flag that can never take effect.
      const insecure = allowInsecureTls && validation.baseUrl.startsWith('https://');
      await desktopServers.add({
        name: trimmedName,
        baseUrl: validation.baseUrl,
        ...(insecure ? { allowInsecureTls: true } : {}),
      });
      await refreshDesktopBootstrap();
      setName('');
      setBaseUrl('');
      setProbe(null);
      setAllowInsecureTls(false);
      toast.success('服务器已添加', `${trimmedName} · ${validation.baseUrl}`);
      onAdded();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '添加服务器失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-2.5">
      <SectionTitle>添加服务器</SectionTitle>
      <Field label="服务器地址" required hint="例如 http://192.168.1.9:3000，仅支持 http / https">
        <Input
          value={baseUrl}
          onChange={(event) => {
            setBaseUrl(event.target.value);
            setProbe(null);
            setError(null);
          }}
          onBlur={() => {
            if (baseUrl.trim() !== '') void validate();
          }}
          placeholder="http://192.168.1.9:3000"
          mono
          invalid={error !== null}
          leading={<Server size={13} />}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      <Field label="显示名称" hint="留空则使用主机名">
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="客厅主机"
          maxLength={64}
        />
      </Field>

      {/*
        Optional, desktop-only escape hatch for a self-signed certificate on a
        LAN NAS. `allowInsecureTls` is an optional extension of the bridge
        contract: an older main process ignores it, and it is never sent for an
        http:// profile where it could not take effect.
      */}
      <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
        <Checkbox
          checked={allowInsecureTls}
          onChange={setAllowInsecureTls}
          disabled={!isHttps}
          label="允许自签名 HTTPS 证书"
        />
        <p className="mt-1 pl-6 text-[10px] leading-snug text-[var(--text-muted)]">
          {isHttps
            ? '仅用于内网 NAS 的自签名证书；会跳过该服务器的 TLS 校验。'
            : '仅在服务器地址以 https:// 开头时可用。'}
        </p>
      </div>

      {probe !== null ? (
        <div
          className={cn(
            'flex items-center gap-2 rounded-[var(--radius-sm)] border px-2.5 py-2 text-[11px]',
            probe.ok
              ? 'border-[var(--status-success)]/30 bg-[var(--status-success-soft)] text-[var(--status-success)]'
              : 'border-[var(--status-recording)]/30 bg-[var(--status-recording-soft)] text-[var(--status-recording)]',
          )}
        >
          {probe.ok ? <Wifi size={13} /> : <CircleAlert size={13} />}
          <span className="flex-1">
            {probe.ok
              ? `连接正常 · ${probe.latencyMs ?? '—'}ms · v${probe.version ?? '未知'}`
              : (probe.error ?? '无法连接')}
          </span>
        </div>
      ) : null}

      {error !== null ? (
        <p className="text-[11px] text-[var(--status-recording)]" role="alert">
          {error}
        </p>
      ) : null}

      <div className="flex gap-2">
        <Button type="submit" variant="primary" size="sm" loading={busy} icon={<Plus size={13} />}>
          添加
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => void validate()} disabled={baseUrl.trim() === ''}>
          测试连接
        </Button>
      </div>
    </form>
  );
}

/* -------------------------------------------------------------------------- */
/* Servers tab                                                              */
/* -------------------------------------------------------------------------- */

function ServersTab() {
  const [servers, setServers] = useState<DesktopServerProfile[]>([]);
  const [activeId, setActiveId] = useState<string | null>(getRuntimeServer().id);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<DesktopServerProfile | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [probes, setProbes] = useState<Record<string, HealthProbeResult>>({});

  const load = async (): Promise<void> => {
    setLoading(true);
    const [list, active] = await Promise.all([desktopServers.list(), desktopServers.getActive()]);
    setServers(list);
    setActiveId(active?.id ?? null);
    setLoading(false);
  };

  useEffect(() => {
    void load();
    return onRuntimeServerChange((server) => setActiveId(server.id));
  }, []);

  const probeAll = async (): Promise<void> => {
    const entries = await Promise.all(
      servers.map(async (server) => {
        const result = await desktopServers.probe(server.baseUrl);
        return [server.id, result] as const;
      }),
    );
    const next: Record<string, HealthProbeResult> = {};
    for (const [id, result] of entries) {
      if (result !== null) next[id] = result;
    }
    setProbes(next);
  };

  const activate = async (server: DesktopServerProfile): Promise<void> => {
    if (server.id === activeId) return;
    setBusyId(server.id);
    try {
      await desktopServers.activate(server.id);
      await refreshDesktopBootstrap();
      setActiveId(server.id);
      toast.success('已切换服务器', `${server.name} · ${server.baseUrl}`);
      // A server switch must reload: tokens, caches and the socket all belong to
      // the previous host.
      window.setTimeout(() => window.location.reload(), 250);
    } catch (error) {
      toast.error('切换失败', error instanceof Error ? error.message : undefined);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (): Promise<void> => {
    const target = removeTarget;
    if (target === null) return;
    setBusyId(target.id);
    try {
      await desktopServers.remove(target.id);
      await load();
      toast.success('服务器已移除', target.name);
    } catch (error) {
      toast.error('移除失败', error instanceof Error ? error.message : undefined);
    } finally {
      setBusyId(null);
      setRemoveTarget(null);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <SectionTitle>服务器列表</SectionTitle>
        <div className="flex gap-1">
          <Button variant="ghost" size="sm" onClick={() => void probeAll()} icon={<RefreshCw size={12} />}>
            全部探测
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setShowAdd((open) => !open)}
            icon={<Plus size={12} />}
          >
            新增
          </Button>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-6 text-[11px] text-[var(--text-muted)]">
          <Loader2 size={13} className="animate-[sf-spin_0.8s_linear_infinite]" />
          正在读取服务器配置…
        </div>
      ) : servers.length === 0 ? (
        <div className="rounded-[var(--radius-md)] border border-dashed border-[var(--border-strong)] px-3 py-6 text-center">
          <Server size={20} className="mx-auto mb-2 text-[var(--text-muted)]" />
          <p className="text-[12px] text-[var(--text-secondary)]">还没有配置任何服务器</p>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            添加一台运行中的 StreamForge 服务器即可开始直连
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {servers.map((server) => {
            const isActive = server.id === activeId;
            const probe = probes[server.id];
            const latency = latencyTone(probe?.latencyMs ?? server.lastLatencyMs);
            return (
              <li key={server.id}>
                <div
                  className={cn(
                    'rounded-[var(--radius-md)] border px-2.5 py-2 transition-colors',
                    isActive
                      ? 'border-[var(--accent-primary)]/50 bg-[var(--accent-primary-soft)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <p className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                          {server.name}
                        </p>
                        {isActive ? (
                          <Check size={12} className="shrink-0 text-[var(--accent-primary)]" aria-label="当前服务器" />
                        ) : null}
                      </div>
                      <p className="truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]">
                        {server.baseUrl}
                      </p>
                    </div>
                    <Badge tone={latency.tone}>{latency.label}</Badge>
                  </div>

                  {probe !== undefined && !probe.ok ? (
                    <p className="mt-1 truncate text-[10px] text-[var(--status-recording)]">
                      {probe.error ?? '无法连接'}
                    </p>
                  ) : null}

                  <div className="mt-1.5 flex items-center gap-1">
                    <Button
                      size="sm"
                      variant={isActive ? 'outline' : 'primary'}
                      disabled={isActive}
                      loading={busyId === server.id}
                      onClick={() => void activate(server)}
                    >
                      {isActive ? '使用中' : '切换'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Wifi size={11} />}
                      onClick={async () => {
                        const result = await desktopServers.probe(server.baseUrl);
                        if (result !== null) setProbes((prev) => ({ ...prev, [server.id]: result }));
                      }}
                    >
                      探测
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="ml-auto hover:text-[var(--status-recording)]"
                      aria-label={`移除 ${server.name}`}
                      icon={<Trash2 size={11} />}
                      onClick={() => setRemoveTarget(server)}
                    />
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {showAdd ? (
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
          <AddServerForm
            onAdded={() => {
              setShowAdd(false);
              void load();
            }}
          />
        </div>
      ) : null}

      <ConfirmDialog
        open={removeTarget !== null}
        title="移除服务器"
        tone="danger"
        message={
          <>
            将从本机配置中移除 <strong>{removeTarget?.name}</strong>（{removeTarget?.baseUrl}）。
            <br />
            保存的登录凭据会一并删除，服务器上的录制任务不受影响。
          </>
        }
        confirmLabel="移除"
        loading={busyId !== null}
        onConfirm={() => void remove()}
        onCancel={() => setRemoveTarget(null)}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Local settings tab                                                       */
/* -------------------------------------------------------------------------- */

function LocalSettingsTab() {
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  const [players, setPlayers] = useState<LocalPlayerAvailability | null>(null);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);

  const updateState = useUpdateStore((s) => s.state);
  const updateBusy = useUpdateStore((s) => s.busy);
  const openUpdateDialog = useUpdateStore((s) => s.openDialog);
  const checkForUpdates = useUpdateStore((s) => s.checkNow);
  const updaterSupported = desktopUpdater.isSupported();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [loaded, detected] = await Promise.all([desktopSettings.get(), desktopSettings.detectPlayers()]);
      if (cancelled) return;
      setSettings(loaded);
      setPlayers(detected);
      setLoading(false);
    })();
    // Another surface (or a second drawer mount) may have written settings;
    // keep this form authoritative instead of showing a stale snapshot.
    const unsubscribe = desktopSettings.subscribe((next) => {
      if (!cancelled && next !== null) setSettings(next);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const patch = async (next: Partial<DesktopSettings>): Promise<void> => {
    if (settings === null) return;
    const optimistic = { ...settings, ...next };
    setSettings(optimistic);
    setSaving(true);
    try {
      // `desktopSettings.update` publishes the authoritative result to every
      // subscriber — including the desktop auto-sync listener, so flipping
      // `autoSyncDownloads` takes effect on the very next completed task.
      const saved = await desktopSettings.update(next);
      if (saved !== null) setSettings(saved);
    } catch (error) {
      setSettings(settings);
      toast.error('保存设置失败', error instanceof Error ? error.message : undefined);
    } finally {
      setSaving(false);
    }
  };

  // MUST stay above every early return: a hook that only runs on the "loaded"
  // path changes the hook order between renders and crashes React.
  const detectedList = useMemo((): string[] => {
    if (players === null) return [];
    const found: string[] = [];
    if (players.potplayer !== null) found.push(`PotPlayer: ${players.potplayer}`);
    if (players.mpv !== null) found.push(`MPV: ${players.mpv}`);
    if (players.vlc !== null) found.push(`VLC: ${players.vlc}`);
    return found;
  }, [players]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6 text-[11px] text-[var(--text-muted)]">
        <Loader2 size={13} className="animate-[sf-spin_0.8s_linear_infinite]" />
        正在读取本地设置…
      </div>
    );
  }

  if (settings === null) {
    return (
      <p className="rounded-[var(--radius-md)] border border-dashed border-[var(--border-strong)] px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">
        本地设置仅在 Windows 桌面客户端中可用
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <SectionTitle action={saving ? <Loader2 size={11} className="animate-[sf-spin_0.8s_linear_infinite]" /> : null}>
          下载与归档
        </SectionTitle>
        <div className="flex flex-col gap-2.5">
          <Field label="本地归档目录" hint={settings.downloadDir ?? '未设置时使用系统「视频/StreamForge」目录'}>
            <div className="flex gap-1.5">
              <Input value={settings.downloadDir ?? ''} readOnly mono placeholder="默认目录" />
              <Button
                size="sm"
                variant="secondary"
                icon={<FolderOpen size={12} />}
                onClick={async () => {
                  const picked = await desktopSettings.chooseDirectory();
                  if (picked !== null) await patch({ downloadDir: picked });
                }}
              >
                选择
              </Button>
            </div>
          </Field>

          <Switch
            checked={settings.autoSyncDownloads}
            onChange={(checked) => void patch({ autoSyncDownloads: checked })}
            label="录制完成后自动同步到本地"
            description={
              settings.autoSyncDownloads && settings.downloadDir === null
                ? '任务完成时自动下载到系统默认的「视频/StreamForge」目录'
                : '任务完成时自动把成品文件下载到上面的目录'
            }
          />
          {settings.autoSyncDownloads && settings.downloadDir === null ? (
            <p className="text-[10px] leading-snug text-[var(--status-warning)]">
              尚未指定归档目录，将使用默认目录；建议先选择一个目录。
            </p>
          ) : null}
        </div>
      </div>

      <div>
        <SectionTitle>本地播放器</SectionTitle>
        <div className="flex flex-col gap-2.5">
          <Field label="默认播放器" hint={detectedList.length > 0 ? `已检测到 ${detectedList.length} 个播放器` : '未检测到常见播放器，可手动指定'}>
            <Select
              value={settings.playerKind ?? 'none'}
              onChange={(event) => {
                const value = event.target.value;
                // Leaving `custom` must also clear `playerPath`. The main process
                // merges the patch into the previous settings, so omitting the
                // key would keep a stale executable path around — and the local
                // player resolver treats a leftover `playerPath` as a candidate
                // for `null`/omitted kinds. Submit an explicit `playerPath: null`
                // for every non-custom kind so the persisted state is clean.
                void patch(
                  value === 'none'
                    ? { playerKind: null, playerPath: null }
                    : { playerKind: value as PlayerKind, playerPath: null },
                );
              }}
              options={PLAYER_OPTIONS.map((option) => ({
                value: option.value,
                label:
                  option.value === 'potplayer' && players?.potplayer != null
                    ? 'PotPlayer（已检测到）'
                    : option.value === 'mpv' && players?.mpv != null
                      ? 'MPV（已检测到）'
                      : option.value === 'vlc' && players?.vlc != null
                        ? 'VLC（已检测到）'
                        : option.label,
              }))}
            />
          </Field>

          {settings.playerKind === 'custom' ? (
            <Field label="播放器可执行文件">
              <div className="flex gap-1.5">
                <Input value={settings.playerPath ?? ''} readOnly mono placeholder="未选择" />
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Play size={12} />}
                  onClick={async () => {
                    const picked = await desktopSettings.choosePlayerExecutable();
                    if (picked !== null) await patch({ playerPath: picked });
                  }}
                >
                  选择
                </Button>
              </div>
            </Field>
          ) : null}

          {detectedList.length > 0 ? (
            <ul className="flex flex-col gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
              {detectedList.map((entry) => (
                <li
                  key={entry}
                  className="truncate font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]"
                >
                  {entry}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>

      <div>
        <SectionTitle>窗口与启动</SectionTitle>
        <div className="flex flex-col gap-2.5">
          <Switch
            checked={settings.minimizeToTray}
            onChange={(checked) => void patch({ minimizeToTray: checked })}
            label="关闭时最小化到托盘"
            description="点击标题栏的 ✕ 只隐藏窗口，录制不受影响"
          />
          <Switch
            checked={settings.launchAtLogin}
            onChange={(checked) => void patch({ launchAtLogin: checked })}
            label="开机自启动"
          />
        </div>
      </div>

      {updaterSupported ? (
        <div>
          <SectionTitle>客户端更新</SectionTitle>
          <div className="flex flex-col gap-2.5">
            <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[12px] font-medium text-[var(--text-primary)]">
                  StreamForge v{updateState?.currentVersion ?? window.streamForgeDesktop?.version ?? '—'}
                </p>
                <span className="text-[10px] text-[var(--text-muted)]">
                  {updateState?.installKind === 'portable' ? '便携版' : '安装版'}
                </span>
              </div>
              <p className="mt-0.5 text-[10px] leading-relaxed text-[var(--text-muted)]">
                {updateState === null
                  ? '可在线检测并安装新版本'
                  : updateState.status === 'up-to-date'
                    ? '已是最新版本'
                    : updateState.status === 'available'
                      ? `发现新版本 v${updateState.latestVersion ?? ''}，可在线升级`
                      : updateState.status === 'downloading'
                        ? `正在下载更新 ${updateState.percent ?? 0}%`
                        : updateState.status === 'downloaded'
                          ? `新版本 v${updateState.latestVersion ?? ''} 已就绪`
                          : updateState.status === 'checking'
                            ? '正在检查更新…'
                            : '上次检查更新未完成，可重试'}
              </p>
            </div>

            <div className="flex items-center gap-1.5">
              {updateState !== null &&
              (updateState.status === 'available' ||
                updateState.status === 'downloading' ||
                updateState.status === 'downloaded') ? (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<ArrowUpCircle size={12} />}
                  onClick={openUpdateDialog}
                >
                  查看更新
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Download size={12} />}
                  loading={updateBusy || updateState?.status === 'checking'}
                  onClick={() => void checkForUpdates({ manual: true })}
                >
                  检查更新
                </Button>
              )}
            </div>

            <Switch
              checked={settings.autoCheckUpdates !== false}
              onChange={(checked) => void patch({ autoCheckUpdates: checked })}
              label="启动时自动检查更新"
              description="启动客户端时在后台检测最新版本，发现新版本会自动提示升级"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Drawer                                                                   */
/* -------------------------------------------------------------------------- */

export function ServerDrawer(): React.JSX.Element {
  const open = useUiStore((state) => state.serverDrawerOpen);
  const setOpen = useUiStore((state) => state.setServerDrawerOpen);
  const [tab, setTab] = useState<DrawerTab>('servers');
  const desktop = isDesktop();
  const [passwordOpen, setPasswordOpen] = useState(false);

  const close = (): void => {
    setOpen(false);
  };

  return (
    <Drawer
      open={open}
      onClose={close}
      side="left"
      width={360}
      title="服务器与本地设置"
      description={desktop ? '多服务器直连与本地增强' : 'Web 模式下由服务器地址栏决定连接目标'}
      footer={
        <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1">
            <HardDriveDownload size={11} />
            StreamForge Studio
          </span>
          <span>
            {desktop
              ? `Windows 客户端 · v${window.streamForgeDesktop?.version ?? '—'}`
              : 'Web 控制台'}
          </span>
        </div>
      }
    >
      <div className="mb-2 flex items-center gap-1.5">
        <Button size="sm" variant="secondary" icon={<KeyRound size={12} />} onClick={() => setPasswordOpen(true)}>
          修改密码
        </Button>
      </div>
      <div className="mb-3 flex gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
        <button
          type="button"
          onClick={() => setTab('servers')}
          className={cn(
            'flex-1 rounded-[var(--radius-xs)] py-1.5 text-[11px] font-medium transition-colors',
            tab === 'servers'
              ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-sm)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
          )}
        >
          多服务器
        </button>
        <button
          type="button"
          onClick={() => setTab('local')}
          className={cn(
            'flex-1 rounded-[var(--radius-xs)] py-1.5 text-[11px] font-medium transition-colors',
            tab === 'local'
              ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-sm)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
          )}
        >
          本地增强
        </button>
      </div>

      {desktop ? (
        tab === 'servers' ? (
          <ServersTab />
        ) : (
          <LocalSettingsTab />
        )
      ) : (
        <div className="flex flex-col gap-3">
          <SectionTitle>当前连接</SectionTitle>
          <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
            <p className="text-[12px] font-medium text-[var(--text-primary)]">{getRuntimeServer().name}</p>
            <p className="mt-0.5 font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]">
              {getRuntimeServer().baseUrl === '' ? window.location.origin : getRuntimeServer().baseUrl}
            </p>
          </div>
          <p className="rounded-[var(--radius-md)] border border-dashed border-[var(--border-strong)] px-3 py-4 text-center text-[11px] leading-relaxed text-[var(--text-muted)]">
            浏览器中通过访问地址决定服务器。
            <br />
            需要多服务器管理与本地下载/播放器增强，请使用 Windows 桌面客户端。
          </p>
        </div>
      )}

      <ChangePasswordDialog open={passwordOpen} onClose={() => setPasswordOpen(false)} />
    </Drawer>
  );
}
