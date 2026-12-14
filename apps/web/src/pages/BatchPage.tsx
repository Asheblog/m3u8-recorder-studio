/**
 * `BatchPage` — recording *task groups* (`/batch`).
 *
 * A group is a per-user folder of tasks. The page lets you:
 *   - create / rename / recolour / delete groups;
 *   - expand a group to see its child tasks inline (status + progress + logs);
 *   - stop the whole group (`POST /api/tasks/groups/:id/stop`) or delete it and
 *     detach its tasks (`DELETE`, tasks keep `groupId = null`);
 *   - create a group straight from a pasted URL list.
 *
 * Child tasks reuse the same row model as the workbench, so nothing here needs
 * its own status vocabulary.
 */

import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  CircleStop,
  FolderPlus,
  Layers,
  Pencil,
  TerminalSquare,
  Trash2,
} from 'lucide-react';
import type { TaskGroup } from '@m3u8-studio/shared';

import { cn, formatBytes, formatSpeed, groupColor, taskDisplayTitle } from '@/lib/utils';
import { Badge, ProgressBar, TaskStatusPill } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Field, Input, Textarea } from '@/components/ui/Form';
import { ConfirmDialog, Modal } from '@/components/ui/Overlay';
import { ThemeToggle } from '@/components/ThemeToggle';
import { StatusCapsules } from '@/components/tasks/StatusCapsules';
import {
  useCreateTaskBatch,
  useCreateTaskGroup,
  useDeleteTaskGroup,
  useStopTaskGroup,
  useTaskGroups,
  useTaskStats,
  useTasks,
  useUpdateTaskGroup,
} from '@/hooks/queries';
import { useTerminalStore } from '@/stores/terminalStore';
import { toast } from '@/stores/uiStore';
import {
  defaultQualityPolicyFor,
  useQualityPreferenceStore,
} from '@/stores/qualityPreferenceStore';
import { HttpUrlSchema, type CreateTask } from '@m3u8-studio/shared';
import { useWsConnection } from '@/hooks/useWsConnection';

const GROUP_COLORS = ['#6D8BFF', '#4FD1C5', '#FFB340', '#FF4D6D', '#C792EA', '#35D6A4'] as const;

/* -------------------------------------------------------------------------- */
/* Create group dialog                                                      */
/* -------------------------------------------------------------------------- */

function CreateGroupDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState<string>(GROUP_COLORS[0]);
  const [urls, setUrls] = useState('');
  const createGroup = useCreateTaskGroup();
  const createBatch = useCreateTaskBatch();
  // Batch creation never prompts per task; it records one shared policy.
  const qualityMode = useQualityPreferenceStore((state) => state.mode);

  const pending = createGroup.isPending || createBatch.isPending;

  const validUrls = useMemo(
    () =>
      urls
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#'))
        .map((line) => {
          const [rawUrl = '', rawTitle = ''] = line.split('|').map((part) => part.trim());
          const parsed = HttpUrlSchema.safeParse(rawUrl);
          return parsed.success ? { url: parsed.data, title: rawTitle === '' ? undefined : rawTitle.slice(0, 200) } : null;
        })
        .filter((entry): entry is { url: string; title: string | undefined } => entry !== null),
    [urls],
  );

  const submit = async (): Promise<void> => {
    if (name.trim() === '') {
      toast.warning('请填写任务组名称');
      return;
    }
    try {
      // `CreateTaskGroupSchema` only carries name/description/color/sortOrder —
      // task groups are per-user folders, not quota-bearing user groups.
      const group = await createGroup.mutateAsync({
        name: name.trim(),
        description: description.trim() === '' ? null : description.trim(),
        color,
      });

      if (validUrls.length > 0) {
        const tasks: CreateTask[] = validUrls.map((entry) => ({
          url: entry.url,
          groupId: group.id,
          autoStart: true,
          ...(entry.title === undefined ? {} : { title: entry.title }),
        }));
        await createBatch.mutateAsync({
          tasks,
          sharedOptions: { autoSelect: true, qualityPolicy: defaultQualityPolicyFor(qualityMode) },
        });
        toast.success('任务组已创建', `${group.name} · 已加入 ${validUrls.length} 个任务`);
      } else {
        toast.success('任务组已创建', group.name);
      }

      setName('');
      setDescription('');
      setUrls('');
      onClose();
    } catch (error) {
      toast.error('创建任务组失败', error instanceof Error ? error.message : undefined);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="新建批量任务组"
      description="把一批录制任务折叠成一个可整体启停的组"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            取消
          </Button>
          <Button variant="primary" loading={pending} onClick={() => void submit()} icon={<FolderPlus size={14} />}>
            创建{validUrls.length > 0 ? `并加入 ${validUrls.length} 个任务` : ''}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="组名称" required>
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：周末体育直播"
            maxLength={64}
            autoFocus
          />
        </Field>

        <Field label="描述">
          <Input
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="可选"
            maxLength={500}
          />
        </Field>

        <Field label="标识颜色">
          <div className="flex items-center gap-1.5">
            {GROUP_COLORS.map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setColor(value)}
                aria-label={`使用颜色 ${value}`}
                aria-pressed={color === value}
                className={cn(
                  'h-6 w-6 rounded-full border-2 transition-transform',
                  color === value ? 'scale-110 border-[var(--text-primary)]' : 'border-transparent',
                )}
                style={{ backgroundColor: value }}
              />
            ))}
          </div>
        </Field>

        <Field
          label="批量地址（可选）"
          hint={`已识别 ${validUrls.length} 条有效地址，每行一个，可用 | 分隔标题`}
        >
          <Textarea
            value={urls}
            onChange={(event) => setUrls(event.target.value)}
            rows={5}
            mono
            placeholder={'https://example.com/a.m3u8\nhttps://example.com/b.m3u8 | 频道二'}
            spellCheck={false}
          />
        </Field>
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */
/* Group card                                                               */
/* -------------------------------------------------------------------------- */

function GroupCard({
  group,
  onOpenLogs,
}: {
  group: TaskGroup;
  onOpenLogs: (taskId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(group.name);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const stopGroup = useStopTaskGroup();
  const deleteGroup = useDeleteTaskGroup();
  const updateGroup = useUpdateTaskGroup();

  /**
   * One query serves both the collapsed summary counters and the expanded child
   * list — the server already returns every task of the group, so fetching twice
   * would double the traffic for the same rows.
   */
  const summary = useTasks({ groupId: group.id });
  const summaryTasks = summary.data ?? [];
  const running = summaryTasks.filter((task) => task.status === 'running' || task.status === 'muxing').length;
  const completed = summaryTasks.filter((task) => task.status === 'completed').length;
  const failed = summaryTasks.filter((task) => task.status === 'failed').length;
  const aggregateSpeed = summaryTasks.reduce((total, task) => total + (task.speedBytesPerSecond ?? 0), 0);
  const aggregateProgress =
    summaryTasks.length === 0
      ? 0
      : summaryTasks.reduce((total, task) => total + task.progress, 0) / summaryTasks.length;

  const rename = async (): Promise<void> => {
    const next = renameValue.trim();
    if (next === '' || next === group.name) {
      setRenaming(false);
      setRenameValue(group.name);
      return;
    }
    try {
      await updateGroup.mutateAsync({ id: group.id, patch: { name: next } });
      toast.success('已重命名任务组', next);
      setRenaming(false);
    } catch (error) {
      toast.error('重命名失败', error instanceof Error ? error.message : undefined);
    }
  };

  const stop = async (): Promise<void> => {
    try {
      const result = await stopGroup.mutateAsync(group.id);
      toast.info('已停止任务组', `共停止 ${result.stopped} 个任务`);
    } catch (error) {
      toast.error('停止失败', error instanceof Error ? error.message : undefined);
    }
  };

  const remove = async (): Promise<void> => {
    try {
      await deleteGroup.mutateAsync(group.id);
      toast.success('任务组已删除', '组内任务已保留并移出分组');
    } catch (error) {
      toast.error('删除失败', error instanceof Error ? error.message : undefined);
    } finally {
      setConfirmDelete(false);
    }
  };

  return (
    <Card flush className="overflow-hidden">
      {/* Header row ------------------------------------------------- */}
      <div className="flex items-center gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          className="grid h-6 w-6 shrink-0 place-items-center rounded-[var(--radius-xs)] text-[var(--text-muted)] transition-colors hover:bg-[var(--status-neutral-soft)] hover:text-[var(--text-primary)]"
          aria-label={expanded ? '收起任务组' : '展开任务组'}
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>

        <span
          className="h-7 w-[3px] shrink-0 rounded-full"
          style={{ backgroundColor: groupColor(group.color) }}
          aria-hidden
        />

        <div className="min-w-0 flex-1">
          {renaming ? (
            <div className="flex items-center gap-1.5">
              <Input
                value={renameValue}
                onChange={(event) => setRenameValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void rename();
                  if (event.key === 'Escape') {
                    setRenaming(false);
                    setRenameValue(group.name);
                  }
                }}
                autoFocus
                maxLength={64}
                className="!h-7 !text-[12px]"
              />
              <Button size="sm" variant="primary" onClick={() => void rename()} loading={updateGroup.isPending}>
                保存
              </Button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              className="block max-w-full truncate text-left text-[13px] font-medium text-[var(--text-primary)] hover:text-[var(--accent-primary)]"
            >
              {group.name}
            </button>
          )}
          <p className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]">
            {summaryTasks.length} 个任务
            {running > 0 ? ` · ${running} 个进行中` : ''}
            {failed > 0 ? ` · ${failed} 个失败` : ''}
            {aggregateSpeed > 0 ? ` · ${formatSpeed(aggregateSpeed)}` : ''}
          </p>
        </div>

        <div className="hidden shrink-0 items-center gap-1.5 sm:flex">
          {running > 0 ? <Badge tone="recording">{running} 进行中</Badge> : null}
          {completed > 0 ? <Badge tone="success">{completed} 已完成</Badge> : null}
          {failed > 0 ? <Badge tone="warning">{failed} 失败</Badge> : null}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton label="重命名" size="sm" onClick={() => setRenaming(true)}>
            <Pencil size={12} />
          </IconButton>
          <IconButton
            label="停止组内所有任务"
            size="sm"
            disabled={running === 0 || stopGroup.isPending}
            onClick={() => void stop()}
            className="hover:text-[var(--status-recording)]"
          >
            <CircleStop size={13} />
          </IconButton>
          <IconButton
            label="删除任务组"
            size="sm"
            onClick={() => setConfirmDelete(true)}
            className="hover:text-[var(--status-recording)]"
          >
            <Trash2 size={12} />
          </IconButton>
        </div>
      </div>

      {/* Aggregate progress ---------------------------------------- */}
      <div className="px-3 pb-2">
        <ProgressBar
          value={aggregateProgress}
          size={4}
          tone={failed > 0 ? 'warning' : 'accent'}
          animated={running > 0}
          showValue={summaryTasks.length > 0}
        />
      </div>

      {/* Expanded child tasks -------------------------------------- */}
      {expanded ? (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
          {summary.isPending ? (
            <p className="px-3 py-3 text-[11px] text-[var(--text-muted)]">正在加载组内任务…</p>
          ) : summaryTasks.length === 0 ? (
            <p className="px-3 py-3 text-[11px] text-[var(--text-muted)]">
              这个任务组还是空的，可以在工作台创建任务时选择它，或在上方批量导入。
            </p>
          ) : (
            <ul className="divide-y divide-[var(--border-subtle)]">
              {summaryTasks.map((task) => (
                <li key={task.id} className="flex items-center gap-2 px-3 py-2">
                  <button
                    type="button"
                    onClick={() => onOpenLogs(task.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <span className="block truncate text-[12px] text-[var(--text-primary)] hover:text-[var(--accent-primary)]">
                      {taskDisplayTitle(task.title, task.url)}
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                      <span className="tabular-nums">{Math.round(task.progress)}%</span>
                      <span aria-hidden>·</span>
                      <span className="tabular-nums">{formatBytes(task.downloadedBytes)}</span>
                      {task.speedBytesPerSecond !== null && task.speedBytesPerSecond !== undefined && task.speedBytesPerSecond > 0 ? (
                        <>
                          <span aria-hidden>·</span>
                          <span className="tabular-nums">{formatSpeed(task.speedBytesPerSecond)}</span>
                        </>
                      ) : null}
                    </span>
                  </button>
                  <TaskStatusPill status={task.status} />
                  <IconButton label="查看日志" size="sm" onClick={() => onOpenLogs(task.id)}>
                    <TerminalSquare size={12} />
                  </IconButton>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      <ConfirmDialog
        open={confirmDelete}
        title="删除任务组"
        tone="danger"
        message={
          <>
            将删除任务组 <strong>{group.name}</strong>。组内的 {summaryTasks.length} 个任务不会被删除，
            只是不再归属任何分组。
          </>
        }
        confirmLabel="删除任务组"
        loading={deleteGroup.isPending}
        onConfirm={() => void remove()}
        onCancel={() => setConfirmDelete(false)}
      />
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Page                                                                     */
/* -------------------------------------------------------------------------- */

export function BatchPage(): React.JSX.Element {
  const groups = useTaskGroups();
  const stats = useTaskStats();
  const connection = useWsConnection();
  const openTab = useTerminalStore((state) => state.openTab);
  const [createOpen, setCreateOpen] = useState(false);

  const groupList = groups.data ?? [];

  return (
    <div className="flex flex-col gap-3 px-3 py-3 md:px-5 md:py-4">
      <header className="flex flex-wrap items-center gap-2">
        <div className="min-w-0">
          <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            批量任务组
          </h1>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            把一个直播活动的多个频道折叠成一组，整体启停、整体观察
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <div className="hidden lg:block">
            <StatusCapsules stats={stats.data} live={connection.isOnline} />
          </div>
          <div className="hidden sm:block">
            <ThemeToggle />
          </div>
          <Button variant="primary" icon={<FolderPlus size={14} />} onClick={() => setCreateOpen(true)}>
            新建任务组
          </Button>
        </div>
      </header>

      {groups.isPending ? (
        <div className="flex flex-col gap-1.5">
          {Array.from({ length: 2 }, (_, index) => (
            <div
              key={index}
              className="h-[76px] animate-pulse rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
            />
          ))}
        </div>
      ) : groupList.length === 0 ? (
        <Card className="items-center py-12 text-center">
          <span className="mx-auto grid h-11 w-11 place-items-center rounded-full bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]">
            <Layers size={19} />
          </span>
          <p className="mt-2 text-[13px] font-medium text-[var(--text-primary)]">还没有任务组</p>
          <p className="mx-auto mt-1 max-w-[340px] text-[11px] leading-relaxed text-[var(--text-muted)]">
            任务组适合「一次活动、多个频道」的场景：批量粘贴地址，一键整组停止，也能整组查看进度。
          </p>
          <Button
            variant="primary"
            className="mx-auto mt-3"
            icon={<FolderPlus size={14} />}
            onClick={() => setCreateOpen(true)}
          >
            创建第一个任务组
          </Button>
        </Card>
      ) : (
        <div className="flex flex-col gap-1.5">
          {groupList.map((group) => (
            <GroupCard key={group.id} group={group} onOpenLogs={openTab} />
          ))}
        </div>
      )}

      <CreateGroupDialog open={createOpen} onClose={() => setCreateOpen(false)} />
    </div>
  );
}
