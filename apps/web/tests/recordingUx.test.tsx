import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ScheduledRecording, TaskRecord } from '@m3u8-studio/shared';

import { buildTaskRowModel, phaseHint, taskPhase } from '@/components/tasks/TaskList';
import { ScheduleDialog } from '@/components/schedules/ScheduleDialog';
import { Modal } from '@/components/ui/Overlay';

const update = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/queries', () => ({
  useCreateSchedule: () => ({ isPending: false }),
  useUpdateSchedule: () => ({ isPending: false, mutateAsync: update }),
  usePresets: () => ({ data: [{ id: 'preset', name: '体育频道' }] }),
  useTaskGroups: () => ({ data: [{ id: 'group', name: '直播' }] }),
}));

const task = {
  id: 'task', url: 'https://example.com/live.m3u8', title: '晚间新闻',
  status: 'running', isLive: true, options: {}, downloadedBytes: 1024, progress: 0,
  totalBytes: null, startedAt: '2027-01-01T12:00:00.000Z',
} satisfies Partial<TaskRecord> as TaskRecord;

describe('recording rows', () => {
  it('uses engine detection, not a configured time limit, to identify active live streams', () => {
    const capped = { ...task, options: { liveRecordLimit: '01:00:00' } };
    expect(taskPhase(capped)).toBe('live-limited');
    expect(taskPhase({ ...capped, isLive: false })).toBe('vod');
    expect(taskPhase({ ...capped, status: 'queued' })).not.toBe('live-limited');
    expect(taskPhase({ ...capped, status: 'completed' })).toBe('vod');
    expect(taskPhase({ ...capped, options: { liveRecordLimit: '00:99:00' } })).toBe('live-open');
  });

  it('only promises a saved recording for real-time merge and ignores stale live size on completion', () => {
    const now = Date.parse('2027-01-01T12:00:15.000Z');
    expect(phaseHint(task, buildTaskRowModel(task), now)).toBe('已录 00:15');
    const merging = { ...task, options: { liveRealTimeMerge: true } };
    expect(phaseHint(merging, buildTaskRowModel(merging), now)).toContain('停止即保存');
    expect(buildTaskRowModel({ ...task, status: 'completed' }, '2 MB').sizeLabel).not.toBe('2 MB');
  });
});

describe('schedule editing', () => {
  it('edits a one-time schedule in its own zone and clears preset and group', async () => {
    const editing = {
      id: 'schedule', name: '新年直播', url: task.url, scheduleType: 'once', enabled: true,
      timezone: 'Asia/Tokyo', runAt: '2099-01-01T11:00:00.000Z', durationSeconds: 90,
      presetId: 'preset', groupId: 'group', options: {},
    } satisfies Partial<ScheduledRecording> as ScheduledRecording;
    update.mockResolvedValue(editing);
    render(<ScheduleDialog open editing={editing} onClose={() => undefined} />);
    const date = screen.getByLabelText(/执行时间/);
    expect(date).toHaveValue('2099-01-01T20:00');
    fireEvent.change(date, { target: { value: '2099-01-01T21:00' } });
    fireEvent.change(screen.getByLabelText(/录制预设/), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText(/任务分组/), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'schedule', patch: expect.objectContaining({
      runAt: '2099-01-01T12:00:00.000Z', presetId: null, groupId: null, durationSeconds: 90,
    }) }));
  });
});

it('keeps focus in the password field after typing causes a parent render', async () => {
  function PasswordForm() {
    const [password, setPassword] = useState('');
    return <Modal open title="修改密码" onClose={() => setPassword('')}>
      <input aria-label="当前密码" type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
    </Modal>;
  }
  render(<PasswordForm />);
  const input = screen.getByLabelText('当前密码');
  await waitFor(() => expect(input).toHaveFocus());
  for (const value of ['a', 'ab', 'abc']) {
    fireEvent.change(input, { target: { value } });
    expect(input).toHaveFocus();
  }
  expect(input).toHaveValue('abc');
});
