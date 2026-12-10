/**
 * `LogLine` — one ANSI log line rendered as plain React `<span>`s.
 *
 * There is deliberately **no** `dangerouslySetInnerHTML` anywhere in this app:
 * the segments come from {@link parseAnsiLine}, which whitelists SGR sequences
 * and strips everything else, so a hostile log line can only ever produce text.
 */

import { memo } from 'react';

import { parseAnsiLine, segmentCss } from '@/lib/ansiParser';

export interface LogLineProps {
  /** Raw line, possibly containing ANSI SGR sequences. */
  line: string;
  /** 1-based line number shown in the gutter. */
  lineNumber?: number;
  /** Renders the gutter number column. */
  showGutter?: boolean;
}

export const LogLine = memo(function LogLine({ line, lineNumber, showGutter = true }: LogLineProps) {
  const segments = parseAnsiLine(line);

  return (
    <div className="sf-term-line flex hover:bg-[var(--status-neutral-soft)]">
      {showGutter ? (
        <span
          className="sticky left-0 w-[46px] shrink-0 select-none pr-2 text-right text-[10px] tabular-nums text-[var(--term-fg-dim)]"
          aria-hidden
        >
          {lineNumber}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-3">
        {segments.length === 0 ? (
          // An empty line still occupies a row, exactly like a real terminal.
          <span>&nbsp;</span>
        ) : (
          segments.map((segment, index) => (
            <span key={index} style={segmentCss(segment.style)}>
              {segment.text}
            </span>
          ))
        )}
      </span>
    </div>
  );
});
