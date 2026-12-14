/**
 * `NewTaskBar` — the quick "start a recording" composer.
 *
 * Row 1: the full-width URL input + 开始录制 + 高级参数 toggle.
 * Row 2: task name + task group + preset (with a 管理预设 shortcut).
 * Expanded: the advanced drawer of whitelisted recording options that map 1:1
 * onto `RecordingOptionsSchema` — nothing that could escape the allow-list is
 * ever exposed here.
 *
 * Validation is delegated to the shared Zod schemas (`HttpUrlSchema`,
 * `MaxSpeedSchema`, `LiveRecordLimitSchema`, `CustomProxySchema`, …) so the form
 * can never send a payload the server will reject on shape.
 */

import { useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import {
  ChevronUp,
  CirclePlay,
  FileText,
  Gauge,
  Link2,
  Radio,
  Settings2,
  Trash2,
} from 'lucide-react';
import {
  CustomProxySchema,
  HeaderNameSchema,
  HeaderValueSchema,
  HttpUrlSchema,
  LiveRecordLimitSchema,
  MaxSpeedSchema,
  type CreateTask,
  type MuxFormat,
  type ProbeStreamResponse,
  type RecordingOptions,
  type TaskGroup,
  type TaskPreset,
} from '@m3u8-studio/shared';

import { cn } from '@/lib/utils';
import { Button, IconButton } from '@/components/ui/Button';
import { Field, Input, Select, Switch } from '@/components/ui/Form';
import { SectionTitle } from '@/components/ui/Card';
import { useCreateTask } from '@/hooks/queries';
import { toast } from '@/stores/uiStore';
import { tasksApi } from '@/lib/api';
import {
  defaultQualityPolicyFor,
  QUALITY_MODE_OPTIONS,
  useQualityPreferenceStore,
} from '@/stores/qualityPreferenceStore';
import { PresetsManagerDialog } from '@/components/tasks/PresetsManagerDialog';
import { QualityPickerDialog, type QualitySelection } from '@/components/tasks/QualityPickerDialog';

export interface NewTaskBarProps {
  presets: TaskPreset[] | undefined;
  /** Task groups the user can file this task into. */
  groups?: TaskGroup[] | undefined;
  /** Called after a task is created (refresh lists, open its terminal tab). */
  onCreated?: (taskId: string) => void;
  /** Lets the parent focus the URL field (e.g. from a toolbar button). */
  urlInputRef?: RefObject<HTMLInputElement | null>;
  className?: string;
}

interface HeaderRow {
  id: number;
  name: string;
  value: string;
}

const MUX_OPTIONS: ReadonlyArray<{ value: MuxFormat; label: string }> = [
  { value: 'mp4', label: 'MP4（兼容性最好）' },
  { value: 'mkv', label: 'MKV（多音轨/字幕）' },
  { value: 'ts', label: 'TS（原始传输流）' },
];

let headerRowSeq = 0;

export function NewTaskBar({ presets, groups, onCreated, urlInputRef, className }: NewTaskBarProps) {
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [presetId, setPresetId] = useState('');
  const [groupId, setGroupId] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [presetsOpen, setPresetsOpen] = useState(false);

  // Advanced (whitelisted) options.
  const [saveName, setSaveName] = useState('');
  const [threadCount, setThreadCount] = useState('');
  const [downloadRetryCount, setDownloadRetryCount] = useState('');
  const [customProxy, setCustomProxy] = useState('');
  const [maxSpeed, setMaxSpeed] = useState('');
  const [muxFormat, setMuxFormat] = useState<MuxFormat>('mp4');
  const [liveRecordLimit, setLiveRecordLimit] = useState('');
  const [liveRealTimeMerge, setLiveRealTimeMerge] = useState(false);
  const [liveKeepSegments, setLiveKeepSegments] = useState(false);
  const [adKeyword, setAdKeyword] = useState('');
  const [headers, setHeaders] = useState<HeaderRow[]>([]);

  // Quality behaviour is a remembered preference, not a per-task field: the user
  // is answering "should I be asked?" once. The per-task answer produced by the
  // dialog lives in the created task's `options`.
  const qualityMode = useQualityPreferenceStore((state) => state.mode);
  const setQualityMode = useQualityPreferenceStore((state) => state.setMode);
  const [probing, setProbing] = useState(false);
  const [pendingProbe, setPendingProbe] = useState<{
    url: string;
    variants: ProbeStreamResponse['variants'];
    hasSeparateAudio: boolean;
    base: RecordingOptions;
  } | null>(null);

  const createTask = useCreateTask();
  const fallbackRef = useRef<HTMLInputElement | null>(null);
  const inputRef = urlInputRef ?? fallbackRef;

  const presetOptions = useMemo(() => {
    const options = [{ value: '', label: '自定义（不套用预设）' }];
    for (const preset of presets ?? []) {
      options.push({ value: preset.id, label: preset.isSystem === true ? `${preset.name} · 系统` : preset.name });
    }
    return options;
  }, [presets]);

  const groupOptions = useMemo(
    () => [
      { value: '', label: '不归入任务组' },
      ...(groups ?? []).map((group) => ({ value: group.id, label: group.name })),
    ],
    [groups],
  );

  const selectedPreset = useMemo(
    () => (presets ?? []).find((preset) => preset.id === presetId),
    [presets, presetId],
  );

  /** Merge preset options + explicit overrides into one `RecordingOptions`. */
  const buildOptions = (overrides: Partial<RecordingOptions> = {}): RecordingOptions | undefined => {
    const merged: RecordingOptions = {
      ...(selectedPreset?.options ?? {}),
      // Always set: the recorder runs detached, so the engine must never fall back
      // to its interactive variant menu. This used to depend on the drawer being
      // open, which silently left a paste-and-go recording with no selector.
      autoSelect: true,
      ...overrides,
    };

    if (saveName.trim() !== '') merged.saveName = saveName.trim();
    if (threadCount.trim() !== '') {
      const value = Number.parseInt(threadCount.trim(), 10);
      if (Number.isFinite(value) && value >= 1 && value <= 32) merged.threadCount = value;
    }
    if (downloadRetryCount.trim() !== '') {
      merged.downloadRetryCount = Number(downloadRetryCount);
    }
    if (maxSpeed.trim() !== '') {
      if (MaxSpeedSchema.safeParse(maxSpeed.trim()).success) merged.maxSpeed = maxSpeed.trim();
    }
    if (liveRecordLimit.trim() !== '') {
      if (LiveRecordLimitSchema.safeParse(liveRecordLimit.trim()).success) {
        merged.liveRecordLimit = liveRecordLimit.trim();
      }
    }
    if (customProxy.trim() !== '') {
      merged.customProxy = customProxy.trim();
    }
    if (liveRealTimeMerge) merged.liveRealTimeMerge = true;
    if (liveKeepSegments) merged.liveKeepSegments = true;
    if (adKeyword.trim() !== '') merged.adKeyword = adKeyword.trim();
    if (advancedOpen) merged.muxFormat = muxFormat;

    const headerMap: Record<string, string> = {};
    for (const row of headers) {
      const name = row.name.trim();
      const value = row.value.trim();
      if (name === '' || value === '') continue;
      if (HeaderNameSchema.safeParse(name).success && HeaderValueSchema.safeParse(value).success) {
        headerMap[name] = value;
      }
    }
    if (Object.keys(headerMap).length > 0) merged.headers = headerMap;

    return Object.keys(merged).length > 0 ? merged : undefined;
  };

  /**
   * Headers that will actually be accepted, in the same shape the probe needs.
   *
   * A header the schema rejects is silently dropped by `buildOptions`, so the
   * probe must filter identically — otherwise it would fetch with a Referer the
   * recording then does not send, and report qualities for a different request.
   */
  const validHeaders = (): Record<string, string> | undefined => {
    const map: Record<string, string> = {};
    for (const row of headers) {
      const name = row.name.trim();
      const value = row.value.trim();
      if (name === '' || value === '') continue;
      if (HeaderNameSchema.safeParse(name).success && HeaderValueSchema.safeParse(value).success) {
        map[name] = value;
      }
    }
    return Object.keys(map).length > 0 ? map : undefined;
  };

  /** Create the task with the given options and reset the composer on success. */
  const createWith = async (urlValue: string, options: RecordingOptions | undefined): Promise<void> => {
    const payload: CreateTask = {
      url: urlValue,
      autoStart: true,
      ...(title.trim() === '' ? {} : { title: title.trim().slice(0, 200) }),
      ...(presetId === '' ? {} : { presetId }),
      ...(groupId === '' ? {} : { groupId }),
      ...(options === undefined ? {} : { options }),
    };
    try {
      const task = await createTask.mutateAsync(payload);
      toast.success('录制任务已创建', task.title ?? task.url);
      setUrl('');
      setTitle('');
      setSaveName('');
      setHeaders([]);
      onCreated?.(task.id);
    } catch (error) {
      toast.error('创建任务失败', error instanceof Error ? error.message : undefined);
    }
  };

  const submit = async (): Promise<void> => {
    const parsedUrl = HttpUrlSchema.safeParse(url.trim());
    if (!parsedUrl.success) {
      setUrlError(parsedUrl.error.issues[0]?.message ?? '请输入合法的 http(s) 播放地址');
      inputRef.current?.focus();
      return;
    }
    setUrlError(null);
    if (downloadRetryCount !== '' && Number(downloadRetryCount) > 20) {
      setAdvancedOpen(true);
      toast.error('分片重试次数须为 0–20 的整数');
      return;
    }
    if (customProxy.trim() !== '' && !CustomProxySchema.safeParse(customProxy.trim()).success) {
      setAdvancedOpen(true);
      toast.error('请输入有效的录制代理地址');
      return;
    }

    // A preset that pins a quality policy (e.g. 低带宽 → max_720p) is an explicit
    // instruction: honour it and skip both the preference and the probe.
    const presetPolicy = selectedPreset?.options?.qualityPolicy;
    const presetPinsQuality = presetPolicy !== undefined && presetPolicy !== 'best';

    if (qualityMode !== 'ask' || presetPinsQuality) {
      const policy = presetPinsQuality ? presetPolicy : defaultQualityPolicyFor(qualityMode);
      await createWith(parsedUrl.data, buildOptions({ qualityPolicy: policy }));
      return;
    }

    // `ask`: probe once, and only interrupt when there is a real choice. Any
    // probe failure (or a single-variant / non-HLS answer) records immediately.
    setProbing(true);
    let probe: ProbeStreamResponse | null = null;
    const probeHeaders = validHeaders();
    try {
      probe = await tasksApi.probeStream({
        url: parsedUrl.data,
        ...(customProxy.trim() === '' ? {} : { customProxy: customProxy.trim() }),
        ...(probeHeaders === undefined ? {} : { headers: probeHeaders }),
      });
    } catch {
      // Probing is an optimisation for the prompt, never a gate.
      probe = null;
    } finally {
      setProbing(false);
    }

    if (probe !== null && probe.kind === 'master' && probe.variants.length >= 2) {
      setPendingProbe({
        url: parsedUrl.data,
        variants: probe.variants,
        hasSeparateAudio: probe.hasSeparateAudio,
        base: buildOptions({ qualityPolicy: 'best' }) ?? { autoSelect: true },
      });
      return;
    }

    await createWith(parsedUrl.data, buildOptions({ qualityPolicy: 'best' }));
  };

  const confirmQuality = async (selection: QualitySelection): Promise<void> => {
    const pending = pendingProbe;
    setPendingProbe(null);
    if (pending === null) return;
    if (selection.rememberBest) setQualityMode('best');
    // The URL is the one that was probed, not whatever the field holds now.
    const { autoSelect: _ignored, qualityPolicy: _policy, ...rest } = pending.base;
    await createWith(pending.url, {
      ...rest,
      autoSelect: true,
      // An explicit variant already encodes the choice; adding a policy as well
      // would leave two competing instructions in the stored options.
      ...(selection.selectedVariant === undefined
        ? { qualityPolicy: selection.qualityPolicy ?? 'best' }
        : { selectedVariant: selection.selectedVariant }),
    });
  };

  const addHeaderRow = (): void => {
    headerRowSeq += 1;
    setHeaders((rows) => [...rows, { id: headerRowSeq, name: '', value: '' }]);
  };

  return (
    <section
      className={cn(
        'rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]',
        className,
      )}
    >
      {/* Row 1: URL + actions ---------------------------------------- */}
      <div className="flex flex-col gap-2 p-3 sm:flex-row sm:items-end">
        <Field label="播放地址" className="min-w-0 flex-1" error={urlError ?? undefined}>
          <Input
            ref={inputRef}
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              if (urlError !== null) setUrlError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submit();
            }}
            placeholder="https://example.com/live/index.m3u8"
            leading={<Link2 size={13} />}
            mono
            invalid={urlError !== null}
            spellCheck={false}
            autoComplete="off"
            aria-label="播放地址"
          />
        </Field>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="primary" icon={<CirclePlay size={14} />} loading={createTask.isPending || probing} onClick={() => void submit()}>
            开始录制
          </Button>
          <IconButton
            label={advancedOpen ? '收起高级参数' : '展开高级参数'}
            active={advancedOpen}
            onClick={() => setAdvancedOpen((open) => !open)}
          >
            {advancedOpen ? <ChevronUp size={14} /> : <Settings2 size={14} />}
          </IconButton>
        </div>
      </div>

      {/* Row 2: name + group + preset -------------------------------- */}
      <div className="grid gap-2 px-3 pb-3 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="任务名称">
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="可选，默认取文件名"
            maxLength={200}
            aria-label="任务名称"
          />
        </Field>
        <Field label="归入任务组">
          <Select
            value={groupId}
            onChange={(event) => setGroupId(event.target.value)}
            options={groupOptions}
            aria-label="归入任务组"
          />
        </Field>
        <Field
          label="录制预设"
          accessory={
            <button
              type="button"
              onClick={() => setPresetsOpen(true)}
              className="text-[10px] font-medium text-[var(--accent-primary)] hover:underline"
            >
              管理预设
            </button>
          }
        >
          <Select
            value={presetId}
            onChange={(event) => setPresetId(event.target.value)}
            options={presetOptions}
            aria-label="录制预设"
          />
        </Field>
      </div>

      {/* Advanced drawer --------------------------------------------- */}
      {advancedOpen ? (
        <div className="border-t border-[var(--border-subtle)] px-3 py-3">
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="保存文件名" hint="不含路径，服务端会自动清洗非法字符">
              <Input value={saveName} onChange={(event) => setSaveName(event.target.value)} placeholder="支持 {title} / {date} / {index}" trailing={<FileText size={12} />} mono />
            </Field>

            <Field label="下载线程数" hint="1-32，默认由预设决定">
              <Input value={threadCount} onChange={(event) => setThreadCount(event.target.value.replace(/[^\d]/g, ''))} placeholder="例如 8" inputMode="numeric" trailing={<Gauge size={12} />} />
            </Field>

            <Field label="分片重试次数" hint="0-20，失败分片重试">
              <Input value={downloadRetryCount} onChange={(event) => setDownloadRetryCount(event.target.value.replace(/[^\d]/g, ''))} placeholder="例如 3" inputMode="numeric" />
            </Field>

            <Field label="限速" hint="形如 10M / 500K，留空为不限速">
              <Input value={maxSpeed} onChange={(event) => setMaxSpeed(event.target.value.toUpperCase())} placeholder="10M" mono />
            </Field>

            <Field label="封装格式">
              <Select value={muxFormat} onChange={(event) => setMuxFormat(event.target.value as MuxFormat)} options={MUX_OPTIONS.map((option) => ({ value: option.value, label: option.label }))} />
            </Field>

            <Field label="直播录制上限" hint="HH:MM:SS 或秒数，例如 01:30:00">
              <Input value={liveRecordLimit} onChange={(event) => setLiveRecordLimit(event.target.value)} placeholder="01:30:00" mono trailing={<Radio size={12} />} />
            </Field>

            <Field label="广告过滤关键词" hint="N_m3u8DL-RE --ad-keyword">
              <Input value={adKeyword} onChange={(event) => setAdKeyword(event.target.value)} placeholder="可选" maxLength={200} />
            </Field>

            <Field label="自定义代理" hint="http(s):// 或 socks5://；录制时以服务器出站规则为准">
              <Input value={customProxy} onChange={(event) => setCustomProxy(event.target.value)} placeholder="socks5://127.0.0.1:7890" mono spellCheck={false} />
            </Field>
          </div>

          <div className="mt-3 grid gap-2 md:grid-cols-3">
            <Switch checked={liveRealTimeMerge} onChange={setLiveRealTimeMerge} label="实时合并分片" description="边录边合并，中断时也有可播放文件" />
            <Switch checked={liveKeepSegments} onChange={setLiveKeepSegments} label="保留临时分片" description="直播结束后保留 .ts 分片以便复查" />
            <Field label="清晰度偏好" hint="选「询问」时，仅当源真的提供多个清晰度才弹窗。">
              <Select
                value={qualityMode}
                onChange={(event) => setQualityMode(event.target.value as typeof qualityMode)}
                options={QUALITY_MODE_OPTIONS.map((option) => ({
                  value: option.value,
                  label: option.label,
                }))}
                aria-label="清晰度偏好"
              />
            </Field>
          </div>

          {/* Request headers ---------------------------------------- */}
          <div className="mt-4">
            <SectionTitle
              action={
                <Button size="sm" variant="ghost" onClick={addHeaderRow}>
                  + 添加请求头
                </Button>
              }
            >
              自定义请求头
            </SectionTitle>

            {headers.length === 0 ? (
              <p className="text-[11px] text-[var(--text-muted)]">
                需要 Referer / Cookie 时添加。名称与取值都会经过 schema 校验，无法注入 CRLF。
              </p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {headers.map((row) => (
                  <li key={row.id} className="flex items-center gap-1.5">
                    <Input
                      value={row.name}
                      onChange={(event) =>
                        setHeaders((rows) => rows.map((item) => (item.id === row.id ? { ...item, name: event.target.value } : item)))
                      }
                      placeholder="Referer"
                      className="!w-[160px] !text-[11px]"
                      mono
                    />
                    <Input
                      value={row.value}
                      onChange={(event) =>
                        setHeaders((rows) => rows.map((item) => (item.id === row.id ? { ...item, value: event.target.value } : item)))
                      }
                      placeholder="https://example.com/"
                      className="!text-[11px]"
                      mono
                    />
                    <IconButton
                      label="删除此请求头"
                      size="sm"
                      className="hover:text-[var(--status-recording)]"
                      onClick={() => setHeaders((rows) => rows.filter((item) => item.id !== row.id))}
                    >
                      <Trash2 size={12} />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {selectedPreset !== undefined ? (
            <p className="mt-3 rounded-[var(--radius-sm)] bg-[var(--accent-primary-soft)] px-2.5 py-1.5 text-[11px] text-[var(--accent-primary)]">
              已套用预设「{selectedPreset.name}」，上面的显式参数会覆盖预设中的同名字段。
            </p>
          ) : null}
        </div>
      ) : null}

      <PresetsManagerDialog open={presetsOpen} onClose={() => setPresetsOpen(false)} />

      <QualityPickerDialog
        open={pendingProbe !== null}
        title={title.trim() !== '' ? title.trim() : undefined}
        variants={pendingProbe?.variants ?? []}
        hasSeparateAudio={pendingProbe?.hasSeparateAudio === true}
        onCancel={() => setPendingProbe(null)}
        onConfirm={(selection) => void confirmQuality(selection)}
        pending={createTask.isPending}
      />
    </section>
  );
}
