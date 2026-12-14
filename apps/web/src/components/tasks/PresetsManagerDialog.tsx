/**
 * `PresetsManagerDialog` — create / edit / delete custom recording presets.
 *
 * System presets are read-only (badge "系统"); custom presets can be edited or
 * deleted. Preset options are a partial `RecordingOptions`; the form only
 * exposes the safe allow-listed subset.
 */

import { useEffect, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { CreateTaskPresetSchema, type MuxFormat, type QualityPolicy, type TaskPreset } from '@m3u8-studio/shared';

import { useCreatePreset, useDeletePreset, usePresets, useUpdatePreset } from '@/hooks/queries';
import { Badge } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Field, Input, Select, Switch } from '@/components/ui/Form';
import { ConfirmDialog, Modal } from '@/components/ui/Overlay';
import { QUALITY_POLICY_OPTIONS } from '@/stores/qualityPreferenceStore';
import { toast } from '@/stores/uiStore';

export interface PresetsManagerDialogProps {
  open: boolean;
  onClose: () => void;
}

interface Draft {
  id: string | null;
  name: string;
  description: string;
  nameTemplate: string;
  muxFormat: MuxFormat;
  threadCount: string;
  downloadRetryCount: string;
  maxSpeed: string;
  liveRecordLimit: string;
  adKeyword: string;
  customProxy: string;
  liveRealTimeMerge: boolean;
  liveKeepSegments: boolean;
  /** Quality policy pinned by this preset (`best` = let the engine pick highest). */
  qualityPolicy: QualityPolicy;
}

const EMPTY: Draft = {
  id: null,
  name: '',
  description: '',
  nameTemplate: '{title}',
  muxFormat: 'mp4',
  threadCount: '',
  downloadRetryCount: '',
  maxSpeed: '',
  liveRecordLimit: '',
  adKeyword: '',
  customProxy: '',
  liveRealTimeMerge: false,
  liveKeepSegments: false,
  qualityPolicy: 'best',
};

function draftFrom(preset: TaskPreset): Draft {
  const o = preset.options ?? {};
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description ?? '',
    nameTemplate: preset.nameTemplate ?? '{title}',
    muxFormat: o.muxFormat ?? 'mp4',
    threadCount: o.threadCount === undefined ? '' : String(o.threadCount),
    downloadRetryCount: o.downloadRetryCount === undefined ? '' : String(o.downloadRetryCount),
    maxSpeed: o.maxSpeed ?? '',
    liveRecordLimit: o.liveRecordLimit ?? '',
    adKeyword: o.adKeyword ?? '',
    customProxy: o.customProxy ?? '',
    liveRealTimeMerge: o.liveRealTimeMerge === true,
    liveKeepSegments: o.liveKeepSegments === true,
    qualityPolicy: o.qualityPolicy ?? 'best',
  };
}

export function PresetsManagerDialog({ open, onClose }: PresetsManagerDialogProps): React.JSX.Element {
  const presets = usePresets();
  const createPreset = useCreatePreset();
  const updatePreset = useUpdatePreset();
  const deletePreset = useDeletePreset();

  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [deleting, setDeleting] = useState<TaskPreset | null>(null);

  useEffect(() => {
    if (open) setDraft(EMPTY);
  }, [open]);

  const list = presets.data ?? [];
  const pending = createPreset.isPending || updatePreset.isPending;
  const editing = draft.id !== null;

  const buildOptions = () => {
    return {
      ...list.find((preset) => preset.id === draft.id)?.options,
      muxFormat: draft.muxFormat,
      // Always set: a preset must never leave the recorder on its interactive menu.
      autoSelect: true,
      qualityPolicy: draft.qualityPolicy,
      liveRealTimeMerge: draft.liveRealTimeMerge,
      liveKeepSegments: draft.liveKeepSegments,
      threadCount: draft.threadCount === '' ? undefined : Number(draft.threadCount),
      downloadRetryCount: draft.downloadRetryCount === '' ? undefined : Number(draft.downloadRetryCount),
      maxSpeed: draft.maxSpeed.trim() || undefined,
      liveRecordLimit: draft.liveRecordLimit.trim() || undefined,
      adKeyword: draft.adKeyword.trim() || undefined,
      customProxy: draft.customProxy.trim() || undefined,
    };
  };

  const save = async (): Promise<void> => {
    if (draft.name.trim() === '') {
      toast.warning('请填写预设名称');
      return;
    }
    const parsed = CreateTaskPresetSchema.safeParse({
      name: draft.name.trim(),
      description: draft.description.trim() === '' ? null : draft.description.trim(),
      nameTemplate: draft.nameTemplate.trim() === '' ? undefined : draft.nameTemplate.trim(),
      options: buildOptions(),
    });
    if (!parsed.success) {
      toast.error('预设参数无效', parsed.error.issues[0]?.message);
      return;
    }
    const body = parsed.data;
    try {
      if (editing && draft.id !== null) {
        await updatePreset.mutateAsync({ id: draft.id, patch: body });
        toast.success('预设已更新', body.name);
      } else {
        await createPreset.mutateAsync(body);
        toast.success('预设已创建', body.name);
      }
      setDraft(EMPTY);
    } catch (error) {
      toast.error('保存失败', error instanceof Error ? error.message : undefined);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="录制预设管理" description="系统预设只读，可创建 / 编辑自定义预设" size="lg">
      <div className="flex flex-col gap-3">
        <div className="max-h-[220px] overflow-y-auto rounded-[var(--radius-md)] border border-[var(--border-subtle)]">
          {presets.isPending ? (
            <p className="px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">正在加载…</p>
          ) : list.length === 0 ? (
            <p className="px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">还没有预设</p>
          ) : (
            <ul className="divide-y divide-[var(--border-subtle)]">
              {list.map((preset) => (
                <li key={preset.id} className="flex items-center gap-2 px-2.5 py-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 truncate text-[12px] font-medium text-[var(--text-primary)]">
                      {preset.name}
                      {preset.isSystem === true ? <Badge tone="accent">系统</Badge> : null}
                    </p>
                    {preset.description ? (
                      <p className="truncate text-[10px] text-[var(--text-muted)]">{preset.description}</p>
                    ) : null}
                  </div>
                  {preset.isSystem !== true ? (
                    <>
                      <IconButton label="编辑预设" size="sm" onClick={() => setDraft(draftFrom(preset))}>
                        <Pencil size={12} />
                      </IconButton>
                      <IconButton label="删除预设" size="sm" className="hover:text-[var(--status-recording)]" onClick={() => setDeleting(preset)}>
                        <Trash2 size={12} />
                      </IconButton>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
          <p className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
            {editing ? '编辑预设' : '新建预设'}
            {editing ? (
              <Button size="sm" variant="ghost" onClick={() => setDraft(EMPTY)}>
                取消编辑
              </Button>
            ) : null}
          </p>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <Field label="名称" required>
              <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} maxLength={64} placeholder="例如：高清 MP4" />
            </Field>
            <Field label="文件名模板" hint="支持 {title} / {date} / {index}">
              <Input value={draft.nameTemplate} onChange={(e) => setDraft({ ...draft, nameTemplate: e.target.value })} maxLength={200} mono />
            </Field>
            <Field label="描述">
              <Input value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} maxLength={500} placeholder="可选" />
            </Field>
            <Field label="封装格式">
              <Select
                value={draft.muxFormat}
                onChange={(e) => setDraft({ ...draft, muxFormat: e.target.value as MuxFormat })}
                options={[
                  { value: 'mp4', label: 'MP4' },
                  { value: 'mkv', label: 'MKV' },
                  { value: 'ts', label: 'TS' },
                ]}
              />
            </Field>
            <Field label="下载线程数" hint="1-32">
              <Input value={draft.threadCount} onChange={(e) => setDraft({ ...draft, threadCount: e.target.value.replace(/[^\d]/g, '') })} inputMode="numeric" placeholder="8" />
            </Field>
            <Field label="分片重试次数" hint="0-20">
              <Input value={draft.downloadRetryCount} onChange={(e) => setDraft({ ...draft, downloadRetryCount: e.target.value.replace(/[^\d]/g, '') })} inputMode="numeric" placeholder="3" />
            </Field>
            <Field label="限速" hint="形如 10M / 500K">
              <Input value={draft.maxSpeed} onChange={(e) => setDraft({ ...draft, maxSpeed: e.target.value.toUpperCase() })} mono placeholder="不限" />
            </Field>
            <Field label="直播录制上限" hint="HH:MM:SS 或秒数">
              <Input value={draft.liveRecordLimit} onChange={(e) => setDraft({ ...draft, liveRecordLimit: e.target.value })} mono placeholder="01:30:00" />
            </Field>
            <Field label="广告过滤关键词">
              <Input value={draft.adKeyword} onChange={(e) => setDraft({ ...draft, adKeyword: e.target.value })} maxLength={200} placeholder="可选" />
            </Field>
            <Field label="自定义代理" hint="http(s):// 或 socks5://">
              <Input value={draft.customProxy} onChange={(e) => setDraft({ ...draft, customProxy: e.target.value })} mono placeholder="可选" />
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5">
            <Switch checked={draft.liveRealTimeMerge} onChange={(v) => setDraft({ ...draft, liveRealTimeMerge: v })} label="实时合并" />
            <Switch checked={draft.liveKeepSegments} onChange={(v) => setDraft({ ...draft, liveKeepSegments: v })} label="保留分片" />
            <div className="min-w-[190px]">
              <Field label="清晰度策略" hint="决定多清晰度流默认录哪一档">
                <Select
                  value={draft.qualityPolicy}
                  onChange={(e) => setDraft({ ...draft, qualityPolicy: e.target.value as QualityPolicy })}
                  options={QUALITY_POLICY_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
                  aria-label="清晰度策略"
                />
              </Field>
            </div>
          </div>
          <div className="mt-2.5 flex justify-end">
            <Button variant="primary" size="sm" icon={editing ? undefined : <Plus size={12} />} loading={pending} onClick={() => void save()}>
              {editing ? '保存修改' : '创建预设'}
            </Button>
          </div>
        </div>

        <div className="flex justify-end">
          <Button variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>

      <ConfirmDialog
        open={deleting !== null}
        title="删除预设"
        tone="danger"
        message={<>将删除预设 <strong>{deleting?.name}</strong>。此操作无法撤销。</>}
        confirmLabel="删除"
        loading={deletePreset.isPending}
        onConfirm={() => {
          const t = deleting;
          if (t === null) return;
          void deletePreset.mutateAsync(t.id)
            .then(() => { if (draft.id === t.id) setDraft(EMPTY); })
            .catch((error: unknown) => toast.error('删除失败', error instanceof Error ? error.message : undefined))
            .finally(() => setDeleting(null));
        }}
        onCancel={() => setDeleting(null)}
      />
    </Modal>
  );
}
