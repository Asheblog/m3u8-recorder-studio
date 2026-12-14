import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamVariant } from '@m3u8-studio/shared';

import { QualityPickerDialog } from '@/components/tasks/QualityPickerDialog';
import { HlsPlayer, collectQualityVariants } from '@/components/iptv/HlsPlayer';
import {
  __resetQualityPreferenceForTests,
  useQualityPreferenceStore,
} from '@/stores/qualityPreferenceStore';

/**
 * The quality dialog is the one place the user is interrupted before recording,
 * so its promises are pinned here: the **highest variant is preselected**, and
 * confirming it pins the exact variant shown to the user.
 */

const create = vi.hoisted(() => vi.fn());
const probe = vi.hoisted(() => vi.fn());
const createBatch = vi.hoisted(() => vi.fn());
const switchLevel = vi.hoisted(() => vi.fn());
const presets = vi.hoisted(() => [
  { id: 'low', name: '低带宽', options: { qualityPolicy: 'max_720p', threadCount: 4 } },
]);

vi.mock('@/hooks/queries', () => ({
  useCreateTask: () => ({ isPending: false, mutateAsync: create }),
  usePresets: () => ({ data: presets }),
  useTaskGroups: () => ({ data: [] }),
  useCreateTaskBatch: () => ({ mutateAsync: createBatch }),
  useCreateTaskGroup: () => ({ mutateAsync: vi.fn() }),
  // `NewTaskBar` mounts `PresetsManagerDialog`, which owns its own CRUD hooks.
  useCreatePreset: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useUpdatePreset: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useDeletePreset: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));

vi.mock('@/lib/api', () => ({
  tasksApi: { probeStream: probe },
}));

vi.mock('hls.js', () => ({
  default: class {
    static isSupported = () => true;
    static Events = { MANIFEST_PARSED: 'manifest', LEVEL_SWITCHED: 'level', ERROR: 'error' };
    levels = [{ width: 1280, height: 720, bitrate: 2_000_000 }, { width: 1920, height: 1080, bitrate: 4_000_000 }];
    callbacks = new Map<string, () => void>();
    get currentLevel() { return -1; }
    set currentLevel(level: number) { switchLevel(level); }
    on(event: string, callback: () => void) { this.callbacks.set(event, callback); }
    attachMedia() { this.callbacks.get('manifest')?.(); }
    loadSource() {}
    destroy() {}
  },
}));

function variant(overrides: Partial<StreamVariant> & { id: string }): StreamVariant {
  return {
    resolution: null,
    width: null,
    height: null,
    bandwidth: null,
    frameRate: null,
    codecs: null,
    label: overrides.id,
    duplicateResolution: false,
    ...overrides,
  };
}

const VARIANTS: StreamVariant[] = [
  variant({ id: '1080', resolution: '1920x1080', width: 1920, height: 1080, bandwidth: 6_960_000, label: '1080p · 6.96 Mbps' }),
  variant({ id: '720', resolution: '1280x720', width: 1280, height: 720, bandwidth: 3_220_000, label: '720p · 3.22 Mbps' }),
  variant({ id: '360', resolution: '640x360', width: 640, height: 360, bandwidth: 1_220_000, label: '360p · 1.22 Mbps' }),
];

beforeEach(() => {
  __resetQualityPreferenceForTests();
  create.mockReset();
  probe.mockReset();
  createBatch.mockReset().mockResolvedValue([{ id: 'batch-1' }]);
  create.mockResolvedValue({ id: 'task-1', url: 'https://example.com/a.m3u8', title: null });
});

describe('QualityPickerDialog', () => {
  it('pins the preselected resolution even when a lower resolution has a higher bitrate', () => {
    const onConfirm = vi.fn();
    render(
      <QualityPickerDialog
        open
        title="BabyFirst"
        variants={[{ ...VARIANTS[0]!, bandwidth: 3_000_000 }, ...VARIANTS.slice(1)]}
        onCancel={() => undefined}
        onConfirm={onConfirm}
      />,
    );

    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(radios[0]).toBeChecked();
    // The first row must say it is the default, not merely be first.
    expect(screen.getByText('默认 · 最高')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '按此清晰度录制' }));

    expect(onConfirm).toHaveBeenCalledWith({
      selectedVariant: expect.objectContaining({ resolution: '1920x1080' }),
      rememberBest: false,
    });
  });

  it('records an explicit variant when a lower one is chosen', () => {
    const onConfirm = vi.fn();
    render(
      <QualityPickerDialog open variants={VARIANTS} onCancel={() => undefined} onConfirm={onConfirm} />,
    );

    fireEvent.click(screen.getAllByRole('radio')[1] as HTMLElement);
    fireEvent.click(screen.getByRole('button', { name: '按此清晰度录制' }));

    expect(onConfirm).toHaveBeenCalledWith({
      selectedVariant: {
        resolution: '1280x720',
        bandwidth: 3_220_000,
        label: '720p · 3.22 Mbps',
      },
      rememberBest: false,
    });
  });

  it('pins the bitrate when two variants share a resolution', () => {
    const onConfirm = vi.fn();
    const ambiguous: StreamVariant[] = [
      variant({ id: 'a', resolution: '960x540', width: 960, height: 540, bandwidth: 3_192_000, label: '540p high', duplicateResolution: true }),
      variant({ id: 'b', resolution: '960x540', width: 960, height: 540, bandwidth: 1_192_000, label: '540p low', duplicateResolution: true }),
    ];
    render(
      <QualityPickerDialog open variants={ambiguous} onCancel={() => undefined} onConfirm={onConfirm} />,
    );

    fireEvent.click(screen.getAllByRole('radio')[1] as HTMLElement);
    fireEvent.click(screen.getByRole('button', { name: '按此清晰度录制' }));

    expect(onConfirm).toHaveBeenCalledWith({
      selectedVariant: {
        resolution: '960x540',
        bandwidth: 1_192_000,
        // Without this the resolution filter alone matches both variants.
        matchBandwidth: true,
        label: '540p low',
      },
      rememberBest: false,
    });
  });

  it('remembers the "do not ask again" choice', () => {
    const onConfirm = vi.fn();
    render(
      <QualityPickerDialog open variants={VARIANTS} onCancel={() => undefined} onConfirm={onConfirm} />,
    );

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '按此清晰度录制' }));

    expect(onConfirm).toHaveBeenCalledWith({
      selectedVariant: expect.objectContaining({ resolution: '1920x1080' }),
      rememberBest: true,
    });
  });

  it('does not submit the previous selection when Enter is pressed on another radio', () => {
    const onConfirm = vi.fn();
    render(
      <QualityPickerDialog open variants={VARIANTS} onCancel={() => undefined} onConfirm={onConfirm} />,
    );

    fireEvent.keyDown(screen.getByRole('radio', { name: /720p/ }), { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('warns that a separate audio track is kept, and shows bitrates', () => {
    render(
      <QualityPickerDialog
        open
        variants={VARIANTS}
        hasSeparateAudio
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );

    expect(screen.getByText(/独立音轨/)).toBeInTheDocument();
    expect(screen.getByText('6.96 Mbps')).toBeInTheDocument();
    expect(screen.getByText('3.22 Mbps')).toBeInTheDocument();
  });

  it('resets to the highest variant every time it reopens', async () => {
    const { rerender } = render(
      <QualityPickerDialog open variants={VARIANTS} onCancel={() => undefined} onConfirm={() => undefined} />,
    );
    fireEvent.click(screen.getAllByRole('radio')[2] as HTMLElement);
    expect(screen.getAllByRole('radio')[2]).toBeChecked();

    rerender(
      <QualityPickerDialog open={false} variants={VARIANTS} onCancel={() => undefined} onConfirm={() => undefined} />,
    );
    rerender(
      <QualityPickerDialog open variants={VARIANTS} onCancel={() => undefined} onConfirm={() => undefined} />,
    );

    await waitFor(() => expect(screen.getAllByRole('radio')[0]).toBeChecked());
  });
});

describe('NewTaskBar — when to interrupt', () => {
  async function submit(): Promise<void> {
    const { NewTaskBar } = await import('@/components/tasks/NewTaskBar');
    render(<NewTaskBar presets={[]} groups={[]} />);
    fireEvent.change(screen.getByLabelText('播放地址'), {
      target: { value: 'https://example.com/live/master.m3u8' },
    });
    fireEvent.click(screen.getByRole('button', { name: '开始录制' }));
  }

  it('asks for a quality when the stream really offers several', async () => {
    probe.mockResolvedValue({ kind: 'master', hasSeparateAudio: false, variants: VARIANTS });
    await submit();

    // The dialog appears instead of a task…
    expect(await screen.findByText('选择录制清晰度')).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();

    // …and the task is only created once the user confirms.
    fireEvent.click(screen.getByRole('button', { name: '按此清晰度录制' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      url: 'https://example.com/live/master.m3u8',
      options: { selectedVariant: { resolution: '1920x1080' } },
    });
  });

  it('records immediately when the stream has a single variant', async () => {
    probe.mockResolvedValue({ kind: 'single', hasSeparateAudio: false, variants: [] });
    await submit();

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('选择录制清晰度')).not.toBeInTheDocument();
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      options: { autoSelect: true, qualityPolicy: 'best' },
    });
  });

  it('skips the probe entirely once the user chose "always highest"', async () => {
    useQualityPreferenceStore.setState({ mode: 'best' });
    await submit();

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    // No network round trip at all: the preference is already an instruction.
    expect(probe).not.toHaveBeenCalled();
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      options: { autoSelect: true, qualityPolicy: 'best' },
    });
  });

  it('ignores Enter while a probe is already running', async () => {
    let finish!: (value: { kind: 'single'; hasSeparateAudio: false; variants: [] }) => void;
    probe.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await submit();

    fireEvent.keyDown(screen.getByLabelText('播放地址'), { key: 'Enter' });
    expect(probe).toHaveBeenCalledTimes(1);
    finish({ kind: 'single', hasSeparateAudio: false, variants: [] });
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  });

  it('probes with the effective recording headers from the selected preset', async () => {
    const { NewTaskBar } = await import('@/components/tasks/NewTaskBar');
    probe.mockResolvedValue({ kind: 'single', hasSeparateAudio: false, variants: [] });
    render(<NewTaskBar presets={[{
      id: 'auth', name: '自定义来源', options: { headers: { Referer: 'https://example.com/' } },
      userId: null, isSystem: true, description: null, createdAt: '', updatedAt: '',
    }]} groups={[]} />);
    fireEvent.change(screen.getByRole('combobox', { name: '录制预设' }), { target: { value: 'auth' } });
    fireEvent.change(screen.getByLabelText('播放地址'), { target: { value: 'https://example.com/a.m3u8' } });
    fireEvent.click(screen.getByRole('button', { name: '开始录制' }));

    expect(probe).toHaveBeenCalledWith({
      url: 'https://example.com/a.m3u8', headers: { Referer: 'https://example.com/' },
    });
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  });

  it('still records when the probe itself fails', async () => {
    probe.mockRejectedValue(new Error('probe exploded'));
    await submit();

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('选择录制清晰度')).not.toBeInTheDocument();
  });
});

describe('BatchImportDialog', () => {
  it.each([undefined, 'max_480p'])('defaults to the preset policy and permits an explicit override (%s)', async (override) => {
    const { BatchImportDialog } = await import('@/components/tasks/BatchImportDialog');
    render(<BatchImportDialog open onClose={() => undefined} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'https://example.com/a.m3u8' } });
    fireEvent.change(screen.getByRole('option', { name: '低带宽' }).closest('select')!, { target: { value: 'low' } });

    const quality = screen.getByRole('combobox', { name: '清晰度策略' });
    expect(quality).toHaveValue('max_720p');
    if (override !== undefined) fireEvent.change(quality, { target: { value: override } });
    fireEvent.click(screen.getByRole('button', { name: '导入 1 个任务' }));
    await waitFor(() => expect(createBatch).toHaveBeenCalledWith({
      tasks: [{ url: 'https://example.com/a.m3u8', presetId: 'low', autoStart: true }],
      sharedOptions: { autoSelect: true, qualityPolicy: override ?? 'max_720p' },
    }));
  });
});

describe('HlsPlayer', () => {
  it('selects the original HLS level from the preview control and can restore Auto', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    try {
      render(<HlsPlayer src="https://example.com/live/master.m3u8" />);
      const quality = await screen.findByRole('combobox', { name: '切换预览画质' });
      expect(quality).toHaveValue('-1');
      fireEvent.change(quality, { target: { value: '1' } });
      expect(quality).toHaveDisplayValue('1080p · 4.00 Mbps');
      expect(switchLevel).toHaveBeenLastCalledWith(1);
      fireEvent.change(quality, { target: { value: '-1' } });
      expect(switchLevel).toHaveBeenLastCalledWith(-1);
    } finally {
      play.mockRestore();
    }
  });
});

describe('collectQualityVariants', () => {
  it('keeps the original level index after sorting highest-to-lowest', () => {
    // hls.js preserves manifest order; this manifest is low-to-high, which is the
    // case where a display index would silently switch to the wrong rendition.
    const { choices, hasSeparateAudio } = collectQualityVariants([
      { height: 360, width: 640, bitrate: 1_220_000, attrs: {} },
      { height: 720, width: 1280, bitrate: 3_220_000, attrs: {} },
      { height: 1080, width: 1920, bitrate: 6_960_000, attrs: {} },
    ]);

    expect(hasSeparateAudio).toBe(false);
    expect(choices.map((choice) => choice.variant.height)).toEqual([1080, 720, 360]);
    expect(choices[0]?.levelIndex).toBe(2);
    expect(choices[1]?.levelIndex).toBe(1);
    expect(choices[2]?.levelIndex).toBe(0);
  });

  it('flags a resolution served at two bitrates', () => {
    const { choices } = collectQualityVariants([
      { height: 540, width: 960, bitrate: 1_192_000, attrs: {} },
      { height: 540, width: 960, bitrate: 3_192_000, attrs: {} },
    ]);

    expect(choices).toHaveLength(2);
    expect(choices.every((choice) => choice.variant.duplicateResolution)).toBe(true);
  });

  it('drops unclassified levels when video levels exist and deduplicates identical ones', () => {
    const { choices } = collectQualityVariants([
      { height: 720, width: 1280, bitrate: 3_220_000, attrs: {} },
      { height: 720, width: 1280, bitrate: 3_220_000, attrs: {} },
      { bitrate: 211_000, attrs: {} },
    ]);

    expect(choices).toHaveLength(1);
    expect(choices[0]?.variant.height).toBe(720);
  });

  it('keeps bitrate-only levels when the manifest does not declare any resolution', () => {
    const { choices } = collectQualityVariants([
      { height: 0, bitrate: 2_000_000 },
      { height: 0, bitrate: 4_000_000 },
    ]);

    expect(choices.map((choice) => choice.levelIndex)).toEqual([1, 0]);
    expect(choices[0]?.variant.label).toBe('4.00 Mbps');
  });
});
