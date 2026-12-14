/**
 * `ScheduleDialog` — create / edit a 定时录制 schedule.
 *
 * Two things make this form pleasant to use:
 *
 * 1. **The schedule type drives the fields.** Choosing 「每天」 hides the cron box and
 *    shows a time picker, so the user never has to know cron syntax unless they
 *    explicitly pick it. Switching type keeps whatever the other modes had filled.
 * 2. **Duration is expressed the way people think.** Preset buttons (30 分钟 / 1 小时
 *    / 2 小时 / 4 小时) plus a free-form minute input, and the dialog shows the
 *    resulting `HH:MM:SS` cap — the same value the recorder receives.
 */

import { useEffect, useMemo, useState } from 'react';
import { CalendarClock } from 'lucide-react';
import {
  utcFromWallClock,
  wallClockIn,
  type CreateScheduledRecording,
  type QualityPolicy,
  type ScheduleType,
  type ScheduledRecording,
} from '@m3u8-studio/shared';

import { useCreateSchedule, usePresets, useTaskGroups, useUpdateSchedule } from '@/hooks/queries';
import { cn } from '@/lib/utils';
import { QUALITY_POLICY_OPTIONS } from '@/stores/qualityPreferenceStore';
import { toast } from '@/stores/uiStore';
import { Field, Input, Select, Switch } from '@/components/ui/Form';
import { Modal } from '@/components/ui/Overlay';
import { Button } from '@/components/ui/Button';

/** Channel a schedule was launched from (IPTV quick action). */
export interface ScheduleChannelSeed {
  name?: string;
  url?: string;
  channelId?: string;
}

export interface ScheduleDialogProps {
  open: boolean;
  onClose: () => void;
  /** Existing schedule when editing; omitted when creating. */
  editing?: ScheduledRecording | null;
  /** Prefill from an IPTV channel. */
  initial?: ScheduleChannelSeed | null;
  onCreated?: (schedule: ScheduledRecording) => void;
}

const SCHEDULE_TYPE_OPTIONS = [
  { value: 'once', label: '仅一次' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'cron', label: 'Cron 表达式（高级）' },
] as const;

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

const DURATION_PRESETS = [
  { label: '30 分钟', seconds: 30 * 60 },
  { label: '1 小时', seconds: 60 * 60 },
  { label: '2 小时', seconds: 2 * 60 * 60 },
  { label: '4 小时', seconds: 4 * 60 * 60 },
] as const;

const TIMEZONES = [
  { value: 'Asia/Shanghai', label: '中国标准时间 (UTC+8)' },
  { value: 'Asia/Hong_Kong', label: '香港 (UTC+8)' },
  { value: 'Asia/Taipei', label: '台北 (UTC+8)' },
  { value: 'Asia/Tokyo', label: '东京 (UTC+9)' },
  { value: 'UTC', label: '协调世界时 (UTC)' },
] as const;

const timezoneOptions: { value: string; label: string }[] = [
  ...TIMEZONES,
  ...Intl.supportedValuesOf('timeZone')
    .filter((value) => !TIMEZONES.some((option) => option.value === value))
    .map((value) => ({ value, label: value })),
];

/** Seconds -> HH:MM:SS. */
function secondsToHms(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((part) => String(part).padStart(2, '0')).join(':');
}

/** ISO timestamp -> the `YYYY-MM-DDTHH:mm` a `datetime-local` input expects. */
function isoToLocalInput(iso: string, timezone: string): string {
  const { year, month, day, hour, minute } = wallClockIn(new Date(iso), timezone);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
}

/** `datetime-local` value -> UTC ISO. */
function localInputToIso(value: string, timezone: string): string | null {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})$/.exec(value);
  if (match === null) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  return utcFromWallClock({ year: year!, month: month!, day: day!, hour: hour!, minute: minute! }, timezone)?.toISOString() ?? null;
}

export function ScheduleDialog({
  open,
  onClose,
  editing = null,
  initial = null,
  onCreated,
}: ScheduleDialogProps): React.JSX.Element {
  const presets = usePresets();
  const groups = useTaskGroups();
  const createSchedule = useCreateSchedule();
  const updateSchedule = useUpdateSchedule();

  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [scheduleType, setScheduleType] = useState<ScheduleType>('daily');
  const [runAt, setRunAt] = useState('');
  const [timeOfDay, setTimeOfDay] = useState('20:00');
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([1, 3, 5]);
  const [cronExpr, setCronExpr] = useState('0 20 * * *');
  const [timezone, setTimezone] = useState<string>('Asia/Shanghai');
  const [durationMinutes, setDurationMinutes] = useState(60);
  const [presetId, setPresetId] = useState('');
  const [groupId, setGroupId] = useState('');
  const [enabled, setEnabled] = useState(true);
  /** `''` = follow the preset / default to the highest quality. */
  const [qualityPolicy, setQualityPolicy] = useState<'' | QualityPolicy>('');

  // Reset the form whenever the dialog opens, seeded from `editing` / `initial`.
  useEffect(() => {
    if (!open) return;
    if (editing !== null) {
      setName(editing.name);
      setUrl(editing.url);
      setScheduleType(editing.scheduleType);
      setRunAt(editing.runAt ? isoToLocalInput(editing.runAt, editing.timezone) : '');
      setTimeOfDay(editing.timeOfDay ?? '20:00');
      setDaysOfWeek(editing.daysOfWeek !== null && editing.daysOfWeek !== undefined && editing.daysOfWeek.length > 0
        ? [...editing.daysOfWeek]
        : [1, 3, 5]);
      setCronExpr(editing.cronExpr ?? '0 20 * * *');
      setTimezone(editing.timezone || 'Asia/Shanghai');
      setDurationMinutes(editing.durationSeconds / 60);
      setPresetId(editing.presetId ?? '');
      setGroupId(editing.groupId ?? '');
      setEnabled(editing.enabled);
      setQualityPolicy(editing.options?.qualityPolicy ?? '');
      return;
    }
    setName(initial?.name ?? '');
    setUrl(initial?.url ?? '');
    setScheduleType('daily');
    setRunAt('');
    setTimeOfDay('20:00');
    setDaysOfWeek([1, 3, 5]);
    setCronExpr('0 20 * * *');
    setTimezone('Asia/Shanghai');
    setDurationMinutes(60);
    setPresetId('');
    setGroupId('');
    setEnabled(true);
    setQualityPolicy('');
  }, [open, editing, initial]);

  const busy = createSchedule.isPending || updateSchedule.isPending;

  const presetOptions = useMemo(
    () => [
      { value: '', label: '不使用预设（使用默认参数）' },
      ...(presets.data ?? []).map((preset) => ({
        value: preset.id,
        label: preset.isSystem === true ? `${preset.name}（系统）` : preset.name,
      })),
    ],
    [presets.data],
  );

  const groupOptions = useMemo(
    () => [
      { value: '', label: '不分组' },
      ...(groups.data ?? []).map((group) => ({ value: group.id, label: group.name })),
    ],
    [groups.data],
  );

  const submit = async (): Promise<void> => {
    const trimmedUrl = url.trim();
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      toast.warning('请填写任务名称');
      return;
    }
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      toast.warning('流地址必须以 http:// 或 https:// 开头');
      return;
    }

    let runAtIso: string | null = null;
    if (scheduleType === 'once') {
      const previousRunAt = editing?.runAt;
      runAtIso = previousRunAt && editing.timezone === timezone && isoToLocalInput(previousRunAt, timezone) === runAt
        ? previousRunAt
        : localInputToIso(runAt, timezone);
      if (runAtIso === null || (enabled && (editing?.enabled !== true || runAtIso !== previousRunAt) && Date.parse(runAtIso) <= Date.now())) {
        toast.warning('请选择此时区中有效的执行时间，启用时须晚于当前时间');
        return;
      }
    }
    if (scheduleType === 'weekly' && daysOfWeek.length === 0) {
      toast.warning('请至少选择一个执行日');
      return;
    }

    const durationSeconds = Math.round(durationMinutes * 60);
    // Keep every option the schedule already carried, and replace only the
    // quality policy (an empty choice means "follow the preset / default").
    const { qualityPolicy: _previousPolicy, ...otherOptions } = editing?.options ?? {};
    const options = {
      ...otherOptions,
      autoSelect: true,
      ...(qualityPolicy === '' ? {} : { qualityPolicy }),
    };
    const payload: CreateScheduledRecording = {
      name: trimmedName,
      url: trimmedUrl,
      scheduleType,
      timezone,
      durationSeconds,
      enabled,
      options,
      ...(initial?.channelId !== undefined && initial.channelId !== ''
        ? { channelId: initial.channelId }
        : editing?.channelId !== null && editing?.channelId !== undefined
          ? { channelId: editing.channelId }
          : {}),
      presetId: presetId || null,
      groupId: groupId || null,
      ...(scheduleType === 'once' ? { runAt: runAtIso } : {}),
      ...(scheduleType === 'daily' || scheduleType === 'weekly' ? { timeOfDay } : {}),
      ...(scheduleType === 'weekly' ? { daysOfWeek } : {}),
      ...(scheduleType === 'cron' ? { cronExpr: cronExpr.trim() } : {}),
    };

    try {
      if (editing !== null) {
        const updated = await updateSchedule.mutateAsync({ id: editing.id, patch: payload });
        toast.success('定时任务已更新', updated.name);
        onCreated?.(updated);
      } else {
        const created = await createSchedule.mutateAsync(payload);
        toast.success('定时任务已创建', created.name);
        onCreated?.(created);
      }
      onClose();
    } catch (error) {
      toast.error(editing !== null ? '更新失败' : '创建失败', error instanceof Error ? error.message : undefined);
    }
  };

  const toggleWeekday = (day: number): void => {
    setDaysOfWeek((current) =>
      current.includes(day) ? current.filter((item) => item !== day) : [...current, day].sort((a, b) => a - b),
    );
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          <CalendarClock size={15} className="text-[var(--accent-primary)]" />
          {editing !== null ? '编辑定时任务' : '新建定时录制'}
        </span>
      }
      description="到点自动开始录制，录制时长到上限后自动停止并保存文件。"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void submit()}>
            {editing !== null ? '保存修改' : '创建任务'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="任务名称" required htmlFor="schedule-name">
          <Input
            id="schedule-name"
            value={name}
            maxLength={120}
            placeholder="例如：CCTV5 晚间赛事"
            onChange={(event) => setName(event.target.value)}
          />
        </Field>

        <Field
          label="流地址"
          required
          htmlFor="schedule-url"
          hint="支持 m3u8 / m3u 直播与点播地址；从频道页创建时会自动填入。"
        >
          <Input
            id="schedule-url"
            value={url}
            mono
            placeholder="https://example.com/live.m3u8"
            onChange={(event) => setUrl(event.target.value)}
          />
        </Field>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="重复规则" htmlFor="schedule-type">
            <Select
              id="schedule-type"
              options={[...SCHEDULE_TYPE_OPTIONS]}
              value={scheduleType}
              onChange={(event) => setScheduleType(event.target.value as ScheduleType)}
            />
          </Field>

          <Field label="时区" htmlFor="schedule-tz" hint="时间按此时区解释。">
            <Select
              id="schedule-tz"
              options={timezoneOptions.some((option) => option.value === timezone)
                ? timezoneOptions
                : [...timezoneOptions, { value: timezone, label: timezone }]}
              value={timezone}
              onChange={(event) => setTimezone(event.target.value)}
            />
          </Field>
        </div>

        {scheduleType === 'once' ? (
          <Field label="执行时间" required htmlFor="schedule-runat">
            <Input
              id="schedule-runat"
              type="datetime-local"
              value={runAt}
              onChange={(event) => setRunAt(event.target.value)}
            />
          </Field>
        ) : null}

        {scheduleType === 'daily' || scheduleType === 'weekly' ? (
          <Field label="每天开始时刻" required htmlFor="schedule-time">
            <Input
              id="schedule-time"
              type="time"
              value={timeOfDay}
              onChange={(event) => setTimeOfDay(event.target.value)}
            />
          </Field>
        ) : null}

        {scheduleType === 'weekly' ? (
          <Field label="每周执行日" required hint="可多选。">
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAY_LABELS.map((label, day) => {
                const active = daysOfWeek.includes(day);
                return (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleWeekday(day)}
                    className={cn(
                      'rounded-[var(--radius-pill)] border px-2.5 py-1 text-[11px] transition-colors',
                      active
                        ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]',
                    )}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </Field>
        ) : null}

        {scheduleType === 'cron' ? (
          <Field
            label="Cron 表达式"
            required
            htmlFor="schedule-cron"
            hint="5 个字段：分 时 日 月 周。支持 * , - 与 /n。"
          >
            <Input
              id="schedule-cron"
              value={cronExpr}
              mono
              placeholder="0 20 * * *"
              onChange={(event) => setCronExpr(event.target.value)}
            />
          </Field>
        ) : null}

        <Field
          label="录制时长上限"
          required
          hint={`到达上限后自动停止并保存（${secondsToHms(Math.max(10, Math.round(durationMinutes * 60)))}）。`}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {DURATION_PRESETS.map((preset) => {
              const active = Math.round(durationMinutes * 60) === preset.seconds;
              return (
                <button
                  key={preset.label}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setDurationMinutes(preset.seconds / 60)}
                  className={cn(
                    'rounded-[var(--radius-pill)] border px-2.5 py-1 text-[11px] transition-colors',
                    active
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]'
                      : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]',
                  )}
                >
                  {preset.label}
                </button>
              );
            })}
            <label className="ml-1 inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] text-[var(--text-muted)]">
              自定义
              <span className="w-[74px]">
                <Input
                  type="number"
                  min={1}
                  max={720}
                  value={durationMinutes}
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    setDurationMinutes(Number.isFinite(parsed) ? Math.min(720, Math.max(1, parsed)) : 60);
                  }}
                  className="h-[28px] text-center"
                />
              </span>
              分钟
            </label>
          </div>
        </Field>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="录制预设" htmlFor="schedule-preset" hint="决定线程数、封装格式等参数。">
            <Select
              id="schedule-preset"
              options={presetOptions}
              value={presetId}
              onChange={(event) => setPresetId(event.target.value)}
            />
          </Field>

          <Field label="任务分组" htmlFor="schedule-group">
            <Select
              id="schedule-group"
              options={groupOptions}
              value={groupId}
              onChange={(event) => setGroupId(event.target.value)}
            />
          </Field>

          <Field
            label="清晰度策略"
            htmlFor="schedule-quality"
            hint="定时录制不会询问，直接按此策略取流。"
          >
            <Select
              id="schedule-quality"
              options={[
                { value: '', label: '跟随预设 / 默认最高' },
                ...QUALITY_POLICY_OPTIONS.map((option) => ({
                  value: option.value,
                  label: option.label,
                })),
              ]}
              value={qualityPolicy}
              onChange={(event) => setQualityPolicy(event.target.value as '' | QualityPolicy)}
            />
          </Field>
        </div>

        <div className="flex items-center justify-between rounded-[var(--radius-sm)] bg-[var(--status-neutral-soft)] px-2.5 py-2">
          <div>
            <p className="text-[12px] font-medium text-[var(--text-primary)]">启用此定时任务</p>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">关闭后保留配置但不会自动触发。</p>
          </div>
          <Switch checked={enabled} onChange={setEnabled} label="启用" />
        </div>
      </div>
    </Modal>
  );
}
