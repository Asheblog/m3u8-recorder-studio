/**
 * `BatchImportDialog` — paste many URLs at once.
 *
 * Accepted input, one entry per line (blank lines and `#` comments ignored):
 *
 *   https://example.com/a.m3u8
 *   https://example.com/b.m3u8 | 我的标题 | 分组名
 *
 * Everything is parsed and validated locally against `HttpUrlSchema` before a
 * single request is made, so the user sees exactly which lines will be rejected
 * instead of receiving an opaque server-side all-or-nothing failure.
 *
 * The request is `POST /api/tasks/batch` with `{ tasks }`; the endpoint is
 * all-or-nothing, so validation must be complete up front.
 */

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ClipboardPaste, Upload } from 'lucide-react';
import { HttpUrlSchema, type CreateTask, type QualityPolicy } from '@m3u8-studio/shared';

import { cn, truncateMiddle } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { Field, Select, Textarea } from '@/components/ui/Form';
import { Modal } from '@/components/ui/Overlay';
import { useCreateTaskBatch, useCreateTaskGroup, usePresets, useTaskGroups } from '@/hooks/queries';
import {
  defaultQualityPolicyFor,
  QUALITY_POLICY_OPTIONS,
  useQualityPreferenceStore,
} from '@/stores/qualityPreferenceStore';
import { toast } from '@/stores/uiStore';

export interface BatchImportDialogProps {
  open: boolean;
  onClose: () => void;
  /** Called with the created task ids. */
  onCreated?: (taskIds: string[]) => void;
}

interface ParsedLine {
  raw: string;
  url: string | null;
  title: string | null;
  groupName: string | null;
  error: string | null;
}

function parseLines(input: string): ParsedLine[] {
  return input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => {
      const [rawUrl = '', rawTitle = '', rawGroup = ''] = line.split('|').map((part) => part.trim());
      const parsed = HttpUrlSchema.safeParse(rawUrl);
      return {
        raw: line,
        url: parsed.success ? parsed.data : null,
        title: rawTitle === '' ? null : rawTitle.slice(0, 200),
        groupName: rawGroup === '' ? null : rawGroup,
        error: parsed.success ? null : (parsed.error.issues[0]?.message ?? 'URL 不合法'),
      };
    });
}

export function BatchImportDialog({ open, onClose, onCreated }: BatchImportDialogProps) {
  const [text, setText] = useState('');
  const [presetId, setPresetId] = useState('');
  const [groupId, setGroupId] = useState('');
  const [autoStart, setAutoStart] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const qualityMode = useQualityPreferenceStore((state) => state.mode);
  // A batch never prompts: one dialog per URL would be unusable, so it records a
  // policy. Seeded from the remembered preference, then freely editable.
  const [qualityPolicy, setQualityPolicy] = useState<QualityPolicy>(() =>
    defaultQualityPolicyFor(useQualityPreferenceStore.getState().mode),
  );

  // Re-seed the policy from the remembered preference each time the dialog opens,
  // so a change made elsewhere is reflected without a reload.
  useEffect(() => {
    if (open) setQualityPolicy(defaultQualityPolicyFor(qualityMode));
  }, [open, qualityMode]);

  const presets = usePresets();
  const groups = useTaskGroups();
  const createBatch = useCreateTaskBatch();
  const createGroup = useCreateTaskGroup();

  const parsed = useMemo(() => parseLines(text), [text]);
  const valid = parsed.filter((line) => line.url !== null);
  const invalid = parsed.filter((line) => line.url === null);

  const presetOptions = useMemo(
    () => [
      { value: '', label: '不套用预设' },
      ...(presets.data ?? []).map((preset) => ({ value: preset.id, label: preset.name })),
    ],
    [presets.data],
  );

  const groupOptions = useMemo(
    () => [
      { value: '', label: '不归入任务组' },
      ...(groups.data ?? []).map((group) => ({ value: group.id, label: group.name })),
    ],
    [groups.data],
  );

  const pasteFromClipboard = async (): Promise<void> => {
    try {
      const clipboard = await navigator.clipboard.readText();
      setText((current) => (current.trim() === '' ? clipboard : `${current}\n${clipboard}`));
    } catch {
      toast.error('无法读取剪贴板', '请手动粘贴到文本框');
    }
  };

  const submit = async (): Promise<void> => {
    if (valid.length === 0) {
      toast.warning('没有可导入的地址');
      return;
    }

    setSubmitting(true);
    try {
      // Resolve per-line `| 分组名` into real task-group ids (create missing ones).
      const existingByName = new Map((groups.data ?? []).map((g) => [g.name.trim(), g.id]));
      const neededNames = Array.from(
        new Set(
          valid
            .map((line) => line.groupName?.trim() ?? '')
            .filter((name) => name !== '' && !existingByName.has(name)),
        ),
      );
      for (const name of neededNames) {
        try {
          const createdGroup = await createGroup.mutateAsync({ name });
          existingByName.set(name, createdGroup.id);
        } catch {
          throw new Error('无法创建任务组「' + name + '」，未导入任何任务');
        }
      }

      const tasks: CreateTask[] = valid.map((line) => {
        const task: CreateTask = { url: line.url as string, autoStart };
        if (line.title !== null) task.title = line.title;
        if (presetId !== '') task.presetId = presetId;
        const lineGroupName = line.groupName?.trim() ?? '';
        if (lineGroupName !== '' && existingByName.has(lineGroupName)) {
          task.groupId = existingByName.get(lineGroupName) as string;
        } else if (groupId !== '') {
          task.groupId = groupId;
        }
        return task;
      });

      // Batch entries only carry a preset id, so the preset's options have to be
      // expanded here (the server merges preset < sharedOptions < per-item, which
      // means these values win over the preset — that is the intent: the quality
      // selector is an explicit choice for this import).
      const presetOptions = (presets.data ?? []).find((preset) => preset.id === presetId)?.options ?? {};
      const sharedOptions = {
        autoSelect: true,
        ...presetOptions,
        qualityPolicy,
      };

      const created = await createBatch.mutateAsync({ tasks, sharedOptions });
      toast.success('批量导入完成', `已创建 ${created.length} 个任务`);
      onCreated?.(created.map((task) => task.id));
      setText('');
      onClose();
    } catch (error) {
      toast.error('批量导入失败', error instanceof Error ? error.message : undefined);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => { if (!submitting) onClose(); }}
      size="lg"
      title="批量导入录制任务"
      description="每行一个地址，可用 | 分隔标题与分组：地址 | 标题 | 分组"
      footer={
        <>
          <span className="mr-auto text-[11px] text-[var(--text-muted)]">
            {parsed.length === 0 ? (
              '尚未输入内容'
            ) : (
              <>
                共 {parsed.length} 行 ·{' '}
                <span className="text-[var(--status-success)]">{valid.length} 条有效</span>
                {invalid.length > 0 ? (
                  <>
                    {' '}
                    · <span className="text-[var(--status-recording)]">{invalid.length} 条无效</span>
                  </>
                ) : null}
              </>
            )}
          </span>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            variant="primary"
            icon={<Upload size={14} />}
            loading={submitting}
            disabled={valid.length === 0 || invalid.length > 0 || groups.isPending}
            onClick={() => void submit()}
          >
            {valid.length > 0 ? `导入 ${valid.length} 个任务` : '导入任务'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field
          label="地址列表"
          accessory={
            <Button size="sm" variant="ghost" icon={<ClipboardPaste size={11} />} onClick={() => void pasteFromClipboard()}>
              粘贴
            </Button>
          }
          hint="以 # 开头的行会被忽略，便于临时注释批量任务"
        >
          <Textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={8}
            placeholder={'https://example.com/stream1.m3u8\nhttps://example.com/stream2.m3u8 | 频道二 | 体育\n# 这一行会被忽略'}
            mono
            spellCheck={false}
          />
        </Field>

        <div className="grid gap-2.5 sm:grid-cols-3">
          <Field label="统一预设">
            <Select value={presetId} onChange={(event) => setPresetId(event.target.value)} options={presetOptions} />
          </Field>
          <Field label="归入任务组">
            <Select value={groupId} onChange={(event) => setGroupId(event.target.value)} options={groupOptions} />
          </Field>
          <Field label="清晰度策略" hint="批量导入不逐个询问，统一按此策略录制">
            <Select
              value={qualityPolicy}
              onChange={(event) => setQualityPolicy(event.target.value as QualityPolicy)}
              options={QUALITY_POLICY_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
              aria-label="清晰度策略"
            />
          </Field>
        </div>

        <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
          <input
            type="checkbox"
            checked={autoStart}
            onChange={(event) => setAutoStart(event.target.checked)}
            className="h-4 w-4 rounded border-[var(--border-strong)] accent-[var(--accent-primary)]"
          />
          创建后立即加入调度队列
        </label>

        {/* Per-line validation preview ------------------------------- */}
        {parsed.length > 0 ? (
          <div className="max-h-[180px] overflow-y-auto rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
            <ul className="divide-y divide-[var(--border-subtle)]">
              {parsed.map((line, index) => (
                <li key={`${line.raw}-${index}`} className="flex items-center gap-2 px-2.5 py-1.5">
                  {line.url !== null ? (
                    <CheckCircle2 size={12} className="shrink-0 text-[var(--status-success)]" />
                  ) : (
                    <AlertTriangle size={12} className="shrink-0 text-[var(--status-recording)]" />
                  )}
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate font-[family-name:var(--font-mono)] text-[10px]',
                      line.url !== null ? 'text-[var(--text-secondary)]' : 'text-[var(--status-recording)]',
                    )}
                  >
                    {truncateMiddle(line.raw, 68)}
                  </span>
                  {line.title !== null ? (
                    <span className="shrink-0 truncate text-[10px] text-[var(--text-muted)]">{line.title}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {invalid.length > 0 ? (
          <p className="rounded-[var(--radius-sm)] bg-[var(--status-recording-soft)] px-2.5 py-1.5 text-[11px] text-[var(--status-recording)]">
            批量接口是「全有或全无」的：请先修正上面标红的行，否则整批都会被服务器拒绝。
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
