/**
 * ANSI SGR parser.
 *
 * The server streams `N_m3u8DL-RE` / `ffmpeg` output verbatim, which means every
 * log line can carry `ESC [ … m` colour sequences. We never touch
 * `dangerouslySetInnerHTML`: instead each line is turned into a small array of
 * styled segments that React renders as plain `<span>` children.
 *
 * Supported:
 *   - SGR reset / bold / dim / italic / underline / inverse / hidden / strike
 *   - 16 basic foreground + background colours (30-37, 90-97, 40-47, 100-107)
 *   - 256-colour palettes (`38;5;n` / `48;5;n`)
 *   - 24-bit truecolor (`38;2;r;g;b` / `48;2;r;g;b`)
 *   - every other CSI / OSC sequence is stripped without corrupting the text
 *
 * The result is memoised (bounded cache) because the virtualised terminal
 * re-renders the same ~60 visible lines dozens of times per second.
 */

import type { CSSProperties } from 'react';

export interface AnsiStyle {
  /** CSS colour, or `null` for "inherit the theme foreground". */
  readonly color: string | null;
  readonly background: string | null;
  readonly bold: boolean;
  readonly dim: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikethrough: boolean;
  readonly inverse: boolean;
}

export interface AnsiSegment {
  readonly text: string;
  readonly style: AnsiStyle;
}

export const DEFAULT_ANSI_STYLE: AnsiStyle = {
  color: null,
  background: null,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  strikethrough: false,
  inverse: false,
};

/** CSI sequence: `ESC [` … final byte. Params may include `-` defensively. */
// eslint-disable-next-line no-control-regex -- deliberately matching ESC
const CSI_RE = /\u001b\[([-0-9;:?]*)([\u0040-\u007e])/g;

/** OSC sequence (window title etc.): `ESC ]` … `BEL` or `ESC \`. */
// eslint-disable-next-line no-control-regex
const OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/**
 * A chunk can end in the middle of a CSI sequence (the server splits stdout on
 * buffer boundaries, not on escape boundaries). Such a dangling sequence is
 * dropped entirely rather than leaking `[38;5;` into the terminal.
 */
// eslint-disable-next-line no-control-regex
const TRAILING_PARTIAL_CSI_RE = /\u001b\[[-0-9;:?]*$/;

/** Any leftover lone escape + C0 control characters (except tab). */
// eslint-disable-next-line no-control-regex
const LEFTOVER_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const MAX_CACHE_ENTRIES = 1024;
const cache = new Map<string, AnsiSegment[]>();

/**
 * Standard 16-colour palette as CSS `var()` references.
 *
 * Using the theme variables (instead of hard-coded hex) means an ANSI green
 * stays readable in Light Studio *and* Dark Studio without re-parsing.
 */
const BASE_16: readonly string[] = [
  'var(--term-ansi-0)',
  'var(--term-ansi-1)',
  'var(--term-ansi-2)',
  'var(--term-ansi-3)',
  'var(--term-ansi-4)',
  'var(--term-ansi-5)',
  'var(--term-ansi-6)',
  'var(--term-ansi-7)',
  'var(--term-ansi-8)',
  'var(--term-ansi-9)',
  'var(--term-ansi-10)',
  'var(--term-ansi-11)',
  'var(--term-ansi-12)',
  'var(--term-ansi-13)',
  'var(--term-ansi-14)',
  'var(--term-ansi-15)',
];

/** The 6 × 6 × 6 colour cube used by 256-colour terminals (indices 16-231). */
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function xterm256ToCss(index: number): string {
  if (!Number.isFinite(index)) return '';
  const n = Math.trunc(index);
  if (n < 0) return '';
  if (n < 16) return BASE_16[n] ?? '';
  if (n >= 232) {
    // Grayscale ramp: 232-255 map to 8 + 10*(n-232).
    const level = 8 + 10 * (n - 232);
    return `rgb(${level} ${level} ${level})`;
  }
  const cubeIndex = n - 16;
  const r = CUBE_LEVELS[Math.floor(cubeIndex / 36) % 6] ?? 0;
  const g = CUBE_LEVELS[Math.floor(cubeIndex / 6) % 6] ?? 0;
  const b = CUBE_LEVELS[cubeIndex % 6] ?? 0;
  return `rgb(${r} ${g} ${b})`;
}

function clampChannel(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(255, Math.max(0, Math.trunc(value)));
}

/** Apply one SGR parameter list to a mutable style copy. */
function applySgr(style: AnsiStyle, params: string): AnsiStyle {
  const next: {
    -readonly [K in keyof AnsiStyle]: AnsiStyle[K];
  } = { ...style };

  // `ESC[m` (empty params) is a reset.
  const codes =
    params === '' || params === '0'
      ? [0]
      : params
          .split(';')
          .filter((part) => part !== '')
          .map((part) => Number.parseInt(part, 10));

  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    if (code === undefined || Number.isNaN(code)) continue;

    if (code === 0) {
      next.color = null;
      next.background = null;
      next.bold = false;
      next.dim = false;
      next.italic = false;
      next.underline = false;
      next.strikethrough = false;
      next.inverse = false;
      continue;
    }

    // --- attributes -------------------------------------------------------
    if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 7) next.inverse = true;
    else if (code === 9) next.strikethrough = true;
    else if (code === 21 || code === 22) {
      next.bold = false;
      next.dim = false;
    } else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 27) next.inverse = false;
    else if (code === 29) next.strikethrough = false;
    // --- foreground -------------------------------------------------------
    else if (code >= 30 && code <= 37) next.color = BASE_16[code - 30] ?? null;
    else if (code === 39) next.color = null;
    else if (code >= 90 && code <= 97) next.color = BASE_16[code - 90 + 8] ?? null;
    // --- background -------------------------------------------------------
    else if (code >= 40 && code <= 47) next.background = BASE_16[code - 40] ?? null;
    else if (code === 49) next.background = null;
    else if (code >= 100 && code <= 107) next.background = BASE_16[code - 100 + 8] ?? null;
    // --- extended colour --------------------------------------------------
    else if (code === 38 || code === 48) {
      const target = code === 38 ? 'color' : 'background';
      const mode = codes[i + 1];
      if (mode === 5) {
        const index = codes[i + 2];
        if (index !== undefined) {
          const css = xterm256ToCss(index);
          if (css !== '') next[target] = css;
          i += 2;
        }
      } else if (mode === 2) {
        const r = codes[i + 2];
        const g = codes[i + 3];
        const b = codes[i + 4];
        if (r !== undefined && g !== undefined && b !== undefined) {
          next[target] = `rgb(${clampChannel(r)} ${clampChannel(g)} ${clampChannel(b)})`;
          i += 4;
        }
      }
    }
    // Unknown SGR code: ignore, keep the rest of the text intact.
  }

  return next;
}

function styleEquals(a: AnsiStyle, b: AnsiStyle): boolean {
  return (
    a.color === b.color &&
    a.background === b.background &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strikethrough === b.strikethrough &&
    a.inverse === b.inverse
  );
}

/**
 * Split one log line into styled segments.
 *
 * Adjacent runs that share a style are merged, so a line with three `ESC[32m`
 * markers still yields a single span. The function is pure and memoised.
 */
export function parseAnsiLine(line: string): AnsiSegment[] {
  if (typeof line !== 'string' || line === '') return [];

  const cached = cache.get(line);
  if (cached !== undefined) return cached;

  // Fast path: no escape at all — one unstyled segment, no regex work.
  if (!line.includes('\u001b')) {
    // Control characters can appear without any escape sequence (`\r`, `\0`, …).
    const text = line.replace(LEFTOVER_RE, '');
    const plain: AnsiSegment[] = text === '' ? [] : [{ text, style: DEFAULT_ANSI_STYLE }];
    remember(line, plain);
    return plain;
  }

  // Drop a sequence the producer truncated mid-escape instead of showing its tail.
  const cleaned = line.replace(OSC_RE, '').replace(TRAILING_PARTIAL_CSI_RE, '');
  const segments: AnsiSegment[] = [];
  let style: AnsiStyle = DEFAULT_ANSI_STYLE;
  let cursor = 0;

  CSI_RE.lastIndex = 0;
  for (let match = CSI_RE.exec(cleaned); match !== null; match = CSI_RE.exec(cleaned)) {
    const start = match.index;
    const finalByte = match[2] ?? '';
    const params = match[1] ?? '';

    // Text preceding this sequence keeps the style that was active.
    if (start > cursor) {
      pushSegment(segments, cleaned.slice(cursor, start), style);
    }
    cursor = start + match[0].length;

    // Only SGR (`m`) mutates style; other finals (cursor moves, erases) are
    // dropped — the terminal is an append-only log view.
    if (finalByte === 'm') {
      style = applySgr(style, params);
    }
  }

  if (cursor < cleaned.length) {
    pushSegment(segments, cleaned.slice(cursor), style);
  }

  // Strip any surviving control characters inside the text runs.
  const sanitised = segments
    .map((segment) => {
      const text = segment.text.replace(LEFTOVER_RE, '');
      return text === segment.text ? segment : { text, style: segment.style };
    })
    .filter((segment) => segment.text !== '');

  remember(line, sanitised);
  return sanitised;
}

function pushSegment(target: AnsiSegment[], text: string, style: AnsiStyle): void {
  if (text === '') return;
  const last = target[target.length - 1];
  if (last !== undefined && styleEquals(last.style, style)) {
    target[target.length - 1] = { text: last.text + text, style };
    return;
  }
  target.push({ text, style });
}

function remember(line: string, segments: AnsiSegment[]): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    // Drop the oldest entry (Map preserves insertion order).
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(line, segments);
}

/** Remove every escape/control sequence — used for copy-to-clipboard and tests. */
export function stripAnsiSequences(line: string): string {
  if (typeof line !== 'string' || line === '') return '';
  return line
    .replace(OSC_RE, '')
    .replace(CSI_RE, '')
    .replace(LEFTOVER_RE, '');
}

/**
 * Flatten segments to a CSS style object ready to spread onto a `<span>`.
 *
 * `inverse` swaps foreground and background; the swapped pair uses theme
 * variables so it stays legible in both themes.
 */
export function segmentCss(style: AnsiStyle): CSSProperties {
  const css: CSSProperties = {};
  let color = style.color;
  let background = style.background;

  if (style.inverse) {
    color = style.background ?? 'var(--term-bg)';
    background = style.color ?? 'var(--term-fg)';
  }
  if (color !== null) css.color = color;
  if (background !== null) css.background = background;
  if (style.bold) css.fontWeight = 600;
  if (style.dim) css.opacity = 0.65;
  if (style.italic) css.fontStyle = 'italic';
  if (style.underline) css.textDecoration = 'underline';
  if (style.strikethrough) css.textDecoration = 'line-through';
  return css;
}

/** Test helper: clear the memoisation cache. */
export function __clearAnsiCache(): void {
  cache.clear();
}

/** Cache size, exposed for tests. */
export function __ansiCacheSize(): number {
  return cache.size;
}
