/**
 * `QualityPickerDialog` — "this stream has several qualities, pick one".
 *
 * Shown only when a probe (or the preview player) actually found **two or more**
 * selectable variants, so the common single-bitrate IPTV channel never sees it.
 *
 * Design decisions worth keeping:
 *
 * - **Highest is pre-selected** and carries a `默认 · 最高` badge. Confirming with
 *   Enter therefore always means "record the best", which is the documented
 *   default and the least surprising outcome.
 * - **Bitrate is shown next to resolution** because the inspected sources contain
 *   variants that share a resolution and differ only in bitrate
 *   (`CCTV-4 Europe`: two `960x540`, 3.19 vs 1.19 Mbps). Without the bitrate the
 *   two rows are indistinguishable.
 * - **Separate-audio notice**: some masters (`BabyFirst (720p)`) keep audio in
 *   `#EXT-X-MEDIA` renditions. The server always adds `--select-audio best`, so
 *   the note tells the user their sound is not being dropped.
 * - The "remember" box maps to the persisted behaviour preference, never to a
 *   hidden per-task flag.
 */

import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Layers, Volume2 } from 'lucide-react';
import type { QualityPolicy, SelectedStreamVariant, StreamVariant } from '@m3u8-studio/shared';

import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Form';
import { Modal } from '@/components/ui/Overlay';

/** What the caller should record after the dialog closes. */
export interface QualitySelection {
  /** Present when the user accepted the highest variant (engine default). */
  qualityPolicy?: QualityPolicy;
  /** Present when the user picked a specific variant. */
  selectedVariant?: SelectedStreamVariant;
  /** Tick the "don't ask again" box. */
  rememberBest: boolean;
}

export interface QualityPickerDialogProps {
  open: boolean;
  /** Channel / task title, used in the description. */
  title?: string;
  /** Highest-to-lowest, as returned by the probe or the preview player. */
  variants: readonly StreamVariant[];
  /** The master declares standalone `TYPE=AUDIO` renditions. */
  hasSeparateAudio?: boolean;
  /** Non-fatal probe note (e.g. why the list may be incomplete). */
  note?: string | undefined;
  onCancel: () => void;
  onConfirm: (selection: QualitySelection) => void;
  /** Disables the confirm button while the task is being created. */
  pending?: boolean;
}

/** `6.80 Mbps` / `720 kbps` — mirrors the server's label formatting. */
export function formatVariantBitrate(bandwidth: number | null): string | null {
  if (bandwidth === null || !Number.isFinite(bandwidth) || bandwidth <= 0) return null;
  if (bandwidth >= 1_000_000) {
    const mbps = bandwidth / 1_000_000;
    return `${mbps >= 10 ? mbps.toFixed(1) : mbps.toFixed(2)} Mbps`;
  }
  return `${Math.round(bandwidth / 1000)} kbps`;
}

export function QualityPickerDialog({
  open,
  title,
  variants,
  hasSeparateAudio = false,
  note,
  onCancel,
  onConfirm,
  pending = false,
}: QualityPickerDialogProps): React.JSX.Element {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [rememberBest, setRememberBest] = useState(false);

  // Re-open (or a different stream) must always start from "highest".
  useEffect(() => {
    if (open) {
      setSelectedIndex(0);
      setRememberBest(false);
    }
  }, [open, variants]);

  const safeIndex = variants.length === 0 ? 0 : Math.min(selectedIndex, variants.length - 1);

  const confirm = (): void => {
    const chosen = variants[safeIndex];
    if (chosen === undefined) {
      onConfirm({ qualityPolicy: 'best', rememberBest });
      return;
    }
    if (safeIndex === 0) {
      // Let the engine choose: it also handles audio/subtitle renditions best.
      onConfirm({ qualityPolicy: 'best', rememberBest });
      return;
    }
    onConfirm({
      selectedVariant: {
        ...(chosen.resolution === null ? {} : { resolution: chosen.resolution }),
        ...(chosen.bandwidth === null ? {} : { bandwidth: chosen.bandwidth }),
        ...(chosen.duplicateResolution ? { matchBandwidth: true } : {}),
        label: chosen.label,
      },
      rememberBest,
    });
  };

  const bitrateRows = useMemo(
    () =>
      variants.map((variant, index) => ({
        variant,
        index,
        bitrate: formatVariantBitrate(variant.bandwidth),
      })),
    [variants],
  );

  return (
    <Modal
      open={open}
      onClose={onCancel}
      size="md"
      title={
        <span className="flex items-center gap-2">
          <Layers size={15} className="text-[var(--accent-primary)]" />
          选择录制清晰度
        </span>
      }
      description={
        title === undefined || title === ''
          ? '该视频源包含多个清晰度，请选择要录制的档位。'
          : `「${title}」包含多个清晰度，请选择要录制的档位。`
      }
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={pending}>
            取消
          </Button>
          <Button variant="primary" loading={pending} onClick={confirm}>
            {pending ? '正在创建…' : '按此清晰度录制'}
          </Button>
        </>
      }
    >
      <div
        className="flex flex-col gap-3"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !pending) {
            event.preventDefault();
            confirm();
          }
        }}
      >
        <ul role="radiogroup" aria-label="清晰度列表" className="flex flex-col gap-1.5">
          {bitrateRows.map(({ variant, index, bitrate }) => {
            const active = index === safeIndex;
            return (
              <li key={variant.id}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setSelectedIndex(index)}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-[var(--radius-md)] border px-2.5 py-2 text-left transition-colors',
                    active
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]',
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'grid h-4 w-4 shrink-0 place-items-center rounded-full border',
                      active
                        ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-white'
                        : 'border-[var(--border-strong)]',
                    )}
                  >
                    {active ? <CheckCircle2 size={10} /> : null}
                  </span>

                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                        {variant.height !== null ? `${variant.height}p` : variant.label}
                      </span>
                      {index === 0 ? <Badge tone="accent">默认 · 最高</Badge> : null}
                      {variant.resolution !== null ? (
                        <span className="font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-muted)]">
                          {variant.resolution}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-[var(--text-muted)]">
                      {bitrate !== null ? <span className="tabular-nums">{bitrate}</span> : null}
                      {variant.frameRate !== null ? (
                        <span className="tabular-nums">
                          {Number.isInteger(variant.frameRate)
                            ? variant.frameRate
                            : variant.frameRate.toFixed(2)}
                          fps
                        </span>
                      ) : null}
                      {variant.codecs !== null ? <span className="truncate">{variant.codecs}</span> : null}
                      {variant.duplicateResolution ? (
                        <span className="text-[var(--status-warning)]">同分辨率不同码率</span>
                      ) : null}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        {hasSeparateAudio ? (
          <p className="flex items-start gap-1.5 rounded-[var(--radius-sm)] bg-[var(--status-neutral-soft)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
            <Volume2 size={12} className="mt-[2px] shrink-0" aria-hidden />
            <span>该源使用独立音轨，录制时会自动合并最高音质，不会丢声音。</span>
          </p>
        ) : null}

        {note !== undefined && note !== '' ? (
          <p className="rounded-[var(--radius-sm)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11px] text-[var(--text-muted)]">
            {note}
          </p>
        ) : null}

        <Checkbox
          checked={rememberBest}
          onChange={setRememberBest}
          label="以后不再提醒，始终默认录制最高清晰度"
        />
      </div>
    </Modal>
  );
}
