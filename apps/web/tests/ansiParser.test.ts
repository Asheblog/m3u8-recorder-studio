import { beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_ANSI_STYLE,
  __ansiCacheSize,
  __clearAnsiCache,
  parseAnsiLine,
  segmentCss,
  stripAnsiSequences,
} from '@/lib/ansiParser';

describe('parseAnsiLine', () => {
  beforeEach(() => {
    __clearAnsiCache();
  });

  it('returns an empty array for empty input', () => {
    expect(parseAnsiLine('')).toEqual([]);
  });

  it('keeps a plain line as one unstyled segment', () => {
    const segments = parseAnsiLine('downloading segment 42');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.text).toBe('downloading segment 42');
    expect(segments[0]?.style).toBe(DEFAULT_ANSI_STYLE);
  });

  it('never emits HTML-looking output: the text is passed through verbatim', () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const segments = parseAnsiLine(hostile);
    // The renderer puts this in a text node, so the tags stay inert text.
    expect(segments.map((segment) => segment.text).join('')).toBe(hostile);
  });

  it('applies a basic 16-colour foreground', () => {
    const segments = parseAnsiLine('\u001b[32mOK\u001b[0m');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.text).toBe('OK');
    expect(segments[0]?.style.color).toBe('var(--term-ansi-2)');
  });

  it('splits differently styled runs and merges equal neighbours', () => {
    const segments = parseAnsiLine('\u001b[31mred\u001b[31m still red\u001b[32mgreen\u001b[0m');
    expect(segments.map((segment) => segment.text)).toEqual(['red still red', 'green']);
    expect(segments[0]?.style.color).toBe('var(--term-ansi-1)');
    expect(segments[1]?.style.color).toBe('var(--term-ansi-2)');
  });

  it('returns to the default style after an SGR reset', () => {
    const segments = parseAnsiLine('\u001b[1;31mbold red\u001b[0m plain');
    expect(segments).toHaveLength(2);
    expect(segments[0]?.style.bold).toBe(true);
    expect(segments[1]?.style).toEqual(DEFAULT_ANSI_STYLE);
  });

  it('treats a bare ESC[m as a reset', () => {
    const segments = parseAnsiLine('\u001b[35mmagenta\u001b[mplain');
    expect(segments[1]?.style).toEqual(DEFAULT_ANSI_STYLE);
  });

  it('parses bright colours 90-97 as palette entries 8-15', () => {
    const segments = parseAnsiLine('\u001b[91mbright');
    expect(segments[0]?.style.color).toBe('var(--term-ansi-9)');
  });

  it('parses 256-colour foreground (38;5;n)', () => {
    // 196 = cube (5,0,0) -> 255,0,0
    const segments = parseAnsiLine('\u001b[38;5;196mhot');
    expect(segments[0]?.style.color).toBe('rgb(255 0 0)');
  });

  it('parses 256-colour grayscale (232-255)', () => {
    const segments = parseAnsiLine('\u001b[38;5;232mgrayscale');
    expect(segments[0]?.style.color).toBe('rgb(8 8 8)');
  });

  it('parses 24-bit truecolor foreground and background', () => {
    const segments = parseAnsiLine('\u001b[38;2;10;20;30;48;2;40;50;60mx');
    expect(segments[0]?.style.color).toBe('rgb(10 20 30)');
    expect(segments[0]?.style.background).toBe('rgb(40 50 60)');
  });

  it('clamps out-of-range truecolor channels', () => {
    const segments = parseAnsiLine('\u001b[38;2;300;-5;12mx');
    expect(segments[0]?.style.color).toBe('rgb(255 0 12)');
  });

  it('supports attribute codes for bold/dim/italic/underline/strike', () => {
    const segments = parseAnsiLine('\u001b[1;2;3;4;9mstyled');
    const style = segments[0]?.style;
    expect(style?.bold).toBe(true);
    expect(style?.dim).toBe(true);
    expect(style?.italic).toBe(true);
    expect(style?.underline).toBe(true);
    expect(style?.strikethrough).toBe(true);
  });

  it('clears individual attributes with their reset codes', () => {
    const segments = parseAnsiLine('\u001b[1mbold\u001b[22mnot bold');
    expect(segments[1]?.style.bold).toBe(false);
  });

  it('drops non-SGR CSI sequences (cursor moves, erases) without losing text', () => {
    const segments = parseAnsiLine('a\u001b[2Kb\u001b[1;1Hc');
    expect(segments.map((segment) => segment.text).join('')).toBe('abc');
  });

  it('strips OSC sequences such as window-title changes', () => {
    const segments = parseAnsiLine('\u001b]0;title\u0007visible');
    expect(segments.map((segment) => segment.text).join('')).toBe('visible');
  });

  it('removes stray control characters but keeps tabs', () => {
    const segments = parseAnsiLine('a\u0007b\u0000c\td');
    expect(segments.map((segment) => segment.text).join('')).toBe('abc\td');
  });

  it('ignores unknown SGR codes instead of truncating the line', () => {
    const segments = parseAnsiLine('\u001b[999mstill here');
    expect(segments.map((segment) => segment.text).join('')).toBe('still here');
  });

  it('handles a truncated colour sequence without throwing', () => {
    expect(() => parseAnsiLine('\u001b[38;5;')).not.toThrow();
    expect(parseAnsiLine('\u001b[38;5;').map((segment) => segment.text).join('')).toBe('');
  });

  it('memoises results and bounds the cache', () => {
    parseAnsiLine('cached line');
    expect(__ansiCacheSize()).toBe(1);
    parseAnsiLine('cached line');
    expect(__ansiCacheSize()).toBe(1);

    for (let index = 0; index < 1200; index += 1) {
      parseAnsiLine(`line-${index}`);
    }
    // Bounded, so a long-running recording cannot grow the cache without limit.
    expect(__ansiCacheSize()).toBeLessThanOrEqual(1024);
  });
});

describe('stripAnsiSequences', () => {
  it('removes colour codes and control characters', () => {
    expect(stripAnsiSequences('\u001b[32mhello\u001b[0m\u0007 world')).toBe('hello world');
  });

  it('returns an empty string for empty input', () => {
    expect(stripAnsiSequences('')).toBe('');
  });
});

describe('segmentCss', () => {
  it('maps a plain style to an empty declaration', () => {
    expect(segmentCss(DEFAULT_ANSI_STYLE)).toEqual({});
  });

  it('swaps foreground and background for inverse text', () => {
    const css = segmentCss({
      ...DEFAULT_ANSI_STYLE,
      color: 'red',
      background: 'blue',
      inverse: true,
    });
    expect(css.color).toBe('blue');
    expect(css.background).toBe('red');
  });

  it('falls back to theme variables when inverse has nothing to swap', () => {
    const css = segmentCss({ ...DEFAULT_ANSI_STYLE, inverse: true });
    expect(css.color).toBe('var(--term-bg)');
    expect(css.background).toBe('var(--term-fg)');
  });

  it('translates every attribute into a CSS property', () => {
    const css = segmentCss({
      color: 'var(--term-ansi-2)',
      background: 'rgb(1 2 3)',
      bold: true,
      dim: true,
      italic: true,
      underline: true,
      strikethrough: true,
      inverse: false,
    });
    expect(css.fontWeight).toBe(600);
    expect(css.opacity).toBe(0.65);
    expect(css.fontStyle).toBe('italic');
    expect(css.textDecoration).toBe('line-through');
  });
});
