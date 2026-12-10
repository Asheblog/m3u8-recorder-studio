/**
 * `NewTaskBar` — the quick "start a recording" composer.
 *
 * Collapsed it is a single row: URL + task name + preset + 开始录制.
 * Expanded it reveals the **advanced drawer**: whitelisted recording options
 * that map 1:1 onto `RecordingOptionsSchema` — nothing that could escape the
 * allow-list is ever exposed here.
 *
 * Validation is delegated to the shared Zod schemas (`HttpUrlSchema`,
 * `SaveNameSchema`, `MaxSpeedSchema`, `LiveRecordLimitSchema`, …) so the form can
 * never send a payload the server will reject on shape.
 */

import { useMemo, useRef, useState } from 'react';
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
  HeaderNameSchema,
  HeaderValueSchema,
  HttpUrlSchema,
  LiveRecordLimitSchema,
  MaxSpeedSchema,
  type CreateTask,
  type MuxFormat,
  type RecordingOptions,
  type TaskPreset,
} from '@m3u8-studio/shared';

import { cn } from '@/lib/utils';
import { Button, IconButton } from '@/components/ui/Button';
import { Field, Input, Select, Switch } from '@/components/ui/Form';
import { SectionTitle } from '@/components/ui/Card';
import { useCreateTask } from '@/hooks/queries';
import { toast } from '@/stores/uiStore';

export interface NewTaskBarProps {
  presets: TaskPreset[] | undefined;
  /** Called after a task is created (refresh lists, open its terminal tab). */
  onCreated?: (taskId: string) => void;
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

export function NewTaskBar({ presets, onCreated, className }: NewTaskBarProps) {
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [presetId, setPresetId] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);

  // Advanced (whitelisted) options.
  const [saveName, setSaveName] = useState('');
  const [threadCount, setThreadCount] = useState('');
  const [maxSpeed, setMaxSpeed] = useState('');
  const [muxFormat, setMuxFormat] = useState<MuxFormat>('mp4');
  const [liveRecordLimit, setLiveRecordLimit] = useState('');
  const [liveRealTimeMerge, setLiveRealTimeMerge] = useState(false);
  const [liveKeepSegments, setLiveKeepSegments] = useState(false);
  const [autoSelect, setAutoSelect] = useState(true);
  const [adKeyword, setAdKeyword] = useState('');
  const [headers, setHeaders] = useState<HeaderRow[]>([]);

  const createTask = useCreateTask();
  const urlRef = useRef<HTMLInputElement | null>(null);

  const presetOptions = useMemo(() => {
    const options = [{ value: '', label: '自定义（不套用预设）' }];
    for (const preset of presets ?? []) {
      options.push({ value: preset.id, label: preset.isSystem === true ? `${preset.name} · 系统` : preset.name });
    }
    return options;
  }, [presets]);

  const selectedPreset = useMemo(
    () => (presets ?? []).find((preset) => preset.id === presetId),
    [presets, presetId],
  );

  /** Merge preset options + explicit overrides into one `RecordingOptions`. */
  const buildOptions = (): RecordingOptions | undefined => {
    const merged: RecordingOptions = { ...(selectedPreset?.options ?? {}) };

    if (saveName.trim() !== '') {
      merged.saveName = saveName.trim();
    }
    if (threadCount.trim() !== '') {
      const value = Number.parseInt(threadCount.trim(), 10);
      if (Number.isFinite(value) && value >= 1 && value <= 32) merged.threadCount = value;
    }
    if (maxSpeed.trim() !== '') {
      if (MaxSpeedSchema.safeParse(maxSpeed.trim()).success) merged.maxSpeed = maxSpeed.trim();
    }
    if (liveRecordLimit.trim() !== '') {
      if (LiveRecordLimitSchema.safeParse(liveRecordLimit.trim()).success) {
        merged.liveRecordLimit = liveRecordLimit.trim();
      }
    }
    if (liveRealTimeMerge) merged.liveRealTimeMerge = true;
    if (liveKeepSegments) merged.liveKeepSegments = true;
    if (adKeyword.trim() !== '') merged.adKeyword = adKeyword.trim();
    if (advancedOpen) {
      merged.muxFormat = muxFormat;
      merged.autoSelect = autoSelect;
    }

    const headerMap: Record<string, string> = {};
    for (const row of headers) {
      const name = row.name.trim();
      const value = row.value.trim();
      if (name === '' || value === '') continue;
      // Both schemas reject CRLF / control chars, so header injection is
      // impossible from this form.
      if (HeaderNameSchema.safeParse(name).success && HeaderValueSchema.safeParse(value).success) {
        headerMap[name] = value;
      }
    }
    if (Object.keys(headerMap).length > 0) merged.headers = headerMap;

    return Object.keys(merged).length > 0 ? merged : undefined;
  };

  const submit = async (): Promise<void> => {
    const parsedUrl = HttpUrlSchema.safeParse(url.trim());
    if (!parsedUrl.success) {
      setUrlError(parsedUrl.error.issues[0]?.message ?? '请输入合法的 http(s) 播放地址');
      urlRef.current?.focus();
      return;
    }
    setUrlError(null);

    const payload: CreateTask = {
      url: parsedUrl.data,
      autoStart: true,
      ...(title.trim() === '' ? {} : { title: title.trim().slice(0, 200) }),
      ...(presetId === '' ? {} : { presetId }),
    };

    const options = buildOptions();
    if (options !== undefined) payload.options = options;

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
      {/* Primary row -------------------------------------------------- */}
      <div className="flex flex-col gap-2 p-3 sm:flex-row sm:items-end">
        <Field label="播放地址" className="min-w-0 flex-1">
          <Input
            ref={urlRef}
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

        <Field label="任务名称" className="w-full sm:w-[168px]">
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="可选，默认取文件名"
            maxLength={200}
            aria-label="任务名称"
          />
        </Field>

        <Field label="预设" className="w-full sm:w-[176px]">
          <Select
            value={presetId}
            onChange={(event) => setPresetId(event.target.value)}
            options={presetOptions}
            aria-label="录制预设"
          />
        </Field>

        <div className="flex items-center gap-1.5">
          <Button
            variant="primary"
            icon={<CirclePlay size={14} />}
            loading={createTask.isPending}
            onClick={() => void submit()}
            className="shrink-0"
          >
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

      {urlError !== null ? (
        <p className="px-3 pb-2 text-[11px] text-[var(--status-recording)]">{urlError}</p>
      ) : null}

      {/* Advanced drawer --------------------------------------------- */}
      {advancedOpen ? (
        <div className="border-t border-[var(--border-subtle)] px-3 py-3">
          <div className="grid gap-3 md:grid-cols-3">
            <Field
              label="保存文件名"
              hint="不含路径，服务端会自动清洗非法字符"
            >
              <Input
                value={saveName}
                onChange={(event) => setSaveName(event.target.value)}
                placeholder="支持 {title} / {date} / {index}"
                trailing={<FileText size={12} />}
                mono
              />
            </Field>

            <Field label="下载线程数" hint="1-32，默认由预设决定">
              <Input
                value={threadCount}
                onChange={(event) => setThreadCount(event.target.value.replace(/[^\d]/g, ''))}
                placeholder="例如 8"
                inputMode="numeric"
                trailing={<Gauge size={12} />}
              />
            </Field>

            <Field label="限速" hint="形如 10M / 500K，留空为不限速">
              <Input
                value={maxSpeed}
                onChange={(event) => setMaxSpeed(event.target.value.toUpperCase())}
                placeholder="10M"
                mono
              />
            </Field>

            <Field label="封装格式">
              <Select
                value={muxFormat}
                onChange={(event) => setMuxFormat(event.target.value as MuxFormat)}
                options={MUX_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
              />
            </Field>

            <Field label="直播录制上限" hint="HH:MM:SS 或秒数，例如 01:30:00">
              <Input
                value={liveRecordLimit}
                onChange={(event) => setLiveRecordLimit(event.target.value)}
                placeholder="01:30:00"
                mono
                trailing={<Radio size={12} />}
              />
            </Field>

            <Field label="广告过滤关键词" hint="N_m3u8DL-RE --ad-keyword">
              <Input
                value={adKeyword}
                onChange={(event) => setAdKeyword(event.target.value)}
                placeholder="可选"
                maxLength={200}
              />
            </Field>
          </div>

          <div className="mt-3 grid gap-2 md:grid-cols-3">
            <Switch
              checked={liveRealTimeMerge}
              onChange={setLiveRealTimeMerge}
              label="实时合并分片"
              description="边录边合并，中断时也有可播放文件"
            />
            <Switch
              checked={liveKeepSegments}
              onChange={setLiveKeepSegments}
              label="保留临时分片"
              description="直播结束后保留 .ts 分片以便复查"
            />
            <Switch
              checked={autoSelect}
              onChange={setAutoSelect}
              label="自动选择最佳码流"
              description="在 master playlist 中选择最高清晰度"
            />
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
                        setHeaders((rows) =>
                          rows.map((item) =>
                            item.id === row.id ? { ...item, name: event.target.value } : item,
                          ),
                        )
                      }
                      placeholder="Referer"
                      className="!w-[160px] !text-[11px]"
                      mono
                    />
                    <Input
                      value={row.value}
                      onChange={(event) =>
                        setHeaders((rows) =>
                          rows.map((item) =>
                            item.id === row.id ? { ...item, value: event.target.value } : item,
                          ),
                        )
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
    </section>
  );
}
