/**
 * File-extension → presentation helpers.
 *
 * Kept out of the files page so the badge tone mapping can be unit-tested and
 * reused by the task list.
 */

import type { BadgeTone } from '@/components/ui/Badge';

/** Container badges: mp4 = success, mkv = accent, ts = warning, else neutral. */
export function badgeToneForExtension(extension: string | null | undefined): BadgeTone {
  switch ((extension ?? '').toLowerCase()) {
    case 'mp4':
      return 'success';
    case 'mkv':
      return 'accent';
    case 'ts':
      return 'warning';
    case 'm4a':
    case 'mp3':
      return 'info';
    default:
      return 'neutral';
  }
}

/** `1:02:03` for a duration in seconds; `—` when unknown. */
export function formatMediaDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '—';
  const total = Math.trunc(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (value: number): string => value.toString().padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}
