/**
 * Small, dependency-free UI helpers shared across the app.
 */

/** Join class names, skipping falsy values. */
export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter((value): value is string => typeof value === 'string' && value !== '').join(' ');
}

/** `1.2 GB`, `0 B` — re-exported so pages import one module. */
export { formatBytes, formatDuration, maskUrl } from '@m3u8-studio/shared';

/** `2025-01-05 14:03` in the user's locale, or `—`. */
export function formatDateTime(iso: string | null | undefined, timeZone?: string): string {
  if (iso === null || iso === undefined || iso === '') return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

/** `3 分钟前` style relative time, falling back to an absolute date past a week. */
export function formatRelativeTime(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso === '') return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const deltaSeconds = Math.round((Date.now() - date.getTime()) / 1000);
  if (deltaSeconds < 0) return formatDateTime(iso);

  if (deltaSeconds < 45) return '刚刚';
  if (deltaSeconds < 3600) return `${Math.floor(deltaSeconds / 60)} 分钟前`;
  if (deltaSeconds < 86_400) return `${Math.floor(deltaSeconds / 3600)} 小时前`;
  if (deltaSeconds < 604_800) return `${Math.floor(deltaSeconds / 86_400)} 天前`;
  return formatDateTime(iso);
}

/** `1.2 MB/s` from a bytes-per-second figure. */
export function formatSpeed(bytesPerSecond: number | null | undefined): string {
  if (bytesPerSecond === null || bytesPerSecond === undefined || bytesPerSecond <= 0) return '0 B/s';
  return `${formatBytesValue(bytesPerSecond)}/s`;
}

function formatBytesValue(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  return `${Number(value.toFixed(1))} ${units[unit]}`;
}

/** Clamp a 0-100 value, guarding against NaN from a partial payload. */
export function clampPercent(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/** `#RRGGBB` group colour with a safe fallback. */
export function groupColor(color: string | null | undefined, fallback = 'var(--accent-primary)'): string {
  if (color === null || color === undefined) return fallback;
  return /^#[0-9A-Fa-f]{6}$/.test(color) ? color : fallback;
}

/** Derive a display title for a task/URL pair. */
export function taskDisplayTitle(title: string | null | undefined, url: string): string {
  if (title !== null && title !== undefined && title.trim() !== '') return title.trim();
  try {
    const parsed = new URL(url);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    if (last !== undefined && last !== '') return decodeURIComponent(last);
    return parsed.hostname;
  } catch {
    return url;
  }
}

/** Bytes -> `10M` / `500K` style speed cap, for preset display. */
export function bytesToSpeedCapString(bytesPerSecond: number | null | undefined): string {
  if (bytesPerSecond === null || bytesPerSecond === undefined || bytesPerSecond <= 0) return '不限速';
  const kbps = bytesPerSecond / 1024;
  if (kbps < 1024) return `${Math.round(kbps)}K`;
  return `${Number((kbps / 1024).toFixed(1))}M`;
}

/** Truncate a long string in the middle, keeping both ends readable. */
export function truncateMiddle(value: string, maxLength = 42): string {
  if (value.length <= maxLength) return value;
  const head = Math.ceil((maxLength - 1) / 2);
  const tail = Math.floor((maxLength - 1) / 2);
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
}

/** Debounce a callback (used by the channel search box). */
export function debounce<Args extends unknown[]>(
  fn: (...args: Args) => void,
  delayMs = 250,
): ((...args: Args) => void) & { cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const wrapped = (...args: Args): void => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, delayMs);
  };
  wrapped.cancel = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return wrapped;
}
