/**
 * Fixed-capacity ring buffer for per-task log lines.
 *
 * Rationale: a live recording can emit hundreds of thousands of lines and can
 * run for hours. Appending them to an array (or writing each chunk to SQLite)
 * grows memory without bound and turns the event loop into a bottleneck. A ring
 * buffer keeps the newest N lines at a fixed memory cost, which is exactly what
 * the log panel needs (it can only ever display the tail).
 */

export interface RingBufferOptions {
  /** Maximum number of retained lines (default 1000). */
  readonly capacity?: number;
  /** Maximum characters per stored line; longer lines are truncated (default 4000). */
  readonly maxLineLength?: number;
}

const DEFAULT_CAPACITY = 1000;
const DEFAULT_MAX_LINE_LENGTH = 4000;

export class RingBuffer<T> {
  private readonly buffer: Array<T | undefined>;
  readonly capacity: number;
  private start = 0;
  private count = 0;
  private droppedCount = 0;

  constructor(capacity = DEFAULT_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`RingBuffer capacity must be a positive integer, got ${capacity}`);
    }
    this.capacity = capacity;
    this.buffer = new Array<T | undefined>(capacity).fill(undefined);
  }

  get size(): number {
    return this.count;
  }

  get isEmpty(): boolean {
    return this.count === 0;
  }

  /** Number of items evicted since construction. */
  get dropped(): number {
    return this.droppedCount;
  }

  /** Append one item, evicting the oldest when full. */
  push(item: T): void {
    const index = (this.start + this.count) % this.capacity;
    this.buffer[index] = item;
    if (this.count === this.capacity) {
      this.start = (this.start + 1) % this.capacity;
      this.droppedCount += 1;
    } else {
      this.count += 1;
    }
  }

  /** Append many items at once. */
  pushAll(items: readonly T[]): void {
    for (const item of items) this.push(item);
  }

  /** Oldest-to-newest snapshot. Returns a fresh array the caller may mutate. */
  toArray(): T[] {
    const out: T[] = new Array(this.count);
    for (let i = 0; i < this.count; i += 1) {
      out[i] = this.buffer[(this.start + i) % this.capacity] as T;
    }
    return out;
  }

  /** The newest `n` items (oldest first). */
  last(n: number): T[] {
    const all = this.toArray();
    if (n >= all.length) return all;
    return all.slice(all.length - Math.max(0, n));
  }

  /** Remove every item. */
  clear(): void {
    this.buffer.fill(undefined);
    this.start = 0;
    this.count = 0;
  }
}

/**
 * Line-oriented log buffer: accepts raw stdout/stderr chunks, splits them into
 * lines, sanitises them and retains only the newest {@link capacity} lines.
 *
 * Partial trailing lines are held until the next chunk completes them, so a
 * chunk boundary in the middle of a line never produces a broken log entry.
 */
/**
 * Boundary between two progress blocks that share one physical line, e.g.
 * `Vid 1280x720 | 12.3MB/45.6MB (27.1%) 1.2MB/sAud ...`. The lookbehind keeps the
 * delimiter attached to the earlier block and the lookahead requires the next
 * block to start like Spectre's own `Vid` / `Aud` / `Sub` rows, so ordinary text
 * that merely contains those words is never split.
 */
const PROGRESS_BOUNDARY =
  /(?<=(?:Bps|\/s)|(?:\b\d{1,3}%(?:\s*-\s*)?))(?=(?:Vid|Aud|Sub)\s)/g;

/**
 * Lines that are produced by the progress renderer and are therefore safe to
 * de-duplicate. Ordinary log output is never collapsed, so a deliberately
 * repeated warning still shows up twice.
 */
const PROGRESS_LINE_RE = /\b(?:Recording|Waiting|Vid|Aud|Sub)\b|\d{1,3}%|[KMGT]?i?B(?:\/s|ps)\b/i;

export class LogRingBuffer {
  private readonly ring: RingBuffer<string>;
  private pending = '';
  private readonly maxLineLength: number;
  /** Last stored line, used to drop consecutive duplicate progress redraws. */
  private lastLine: string | null = null;

  constructor(options: RingBufferOptions = {}) {
    this.ring = new RingBuffer<string>(options.capacity ?? DEFAULT_CAPACITY);
    this.maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  }

  get capacity(): number {
    return this.ring.capacity;
  }

  get size(): number {
    return this.ring.size;
  }

  get dropped(): number {
    return this.ring.dropped;
  }

  /** Feed a raw chunk; returns the complete lines it produced. */
  appendChunk(chunk: string): string[] {
    const produced: string[] = [];
    const combined = this.pending + chunk;
    const parts = combined.split(/\r\n|\r|\n/);
    // The last element is either '' (chunk ended on a newline) or an incomplete line.
    this.pending = parts.pop() ?? '';
    // Guard against a stream that never emits a newline (e.g. a progress bar):
    // flush an over-long pending line instead of buffering forever.
    if (this.pending.length > this.maxLineLength) {
      parts.push(this.pending);
      this.pending = '';
    }

    for (const raw of parts) {
      for (const line of this.expand(raw)) {
        if (line === this.lastLine && PROGRESS_LINE_RE.test(line)) continue;
        this.lastLine = line;
        this.ring.push(line);
        produced.push(line);
      }
    }
    return produced;
  }

  /** Flush a trailing line without a newline (called on process close). */
  flush(): string[] {
    if (this.pending.length === 0) return [];
    const expanded = this.expand(this.pending);
    this.pending = '';
    const produced: string[] = [];
    for (const line of expanded) {
      if (line === this.lastLine && PROGRESS_LINE_RE.test(line)) continue;
      this.lastLine = line;
      this.ring.push(line);
      produced.push(line);
    }
    return produced;
  }

  toArray(): string[] {
    return this.ring.toArray();
  }

  last(n: number): string[] {
    return this.ring.last(n);
  }

  clear(): void {
    this.ring.clear();
    this.pending = '';
    this.lastLine = null;
  }

  /**
   * Turn one raw output segment into zero or more displayable log lines.
   *
   * Two problems have to be solved here:
   *
   * 1. `N_m3u8DL-RE` renders progress with Spectre.Console, which repaints a
   *    block by moving the cursor up and erasing the old frame. Those control
   *    sequences are not newlines, so a naive split glued an entire repaint
   *    cycle into a single, unreadable line. Converting them to newlines gives
   *    the terminal one entry per rendered frame.
   * 2. Some builds print several progress blocks (`Vid`/`Aud`/`Sub`) on the
   *    same physical line without a separator beyond the trailing speed or
   *    percentage, so the blocks are split at that boundary.
   */
  private expand(raw: string): string[] {
    // Cursor movement / erase-display sequences mark a repaint boundary.
    // SGR sequences (`ESC[..m`, i.e. colour) are deliberately NOT in this set:
    // they must be deleted, not turned into line breaks.
    // eslint-disable-next-line no-control-regex -- matching terminal control sequences is the point
    const repaintBoundary = /\u001b\[[0-9;]*[ABCDEFGHJKSTf]/g;
    const separated = raw.replace(repaintBoundary, '\n');

    const out: string[] = [];
    for (const segment of separated.split(/\r\n|\r|\n/)) {
      for (const chunk of segment.split(PROGRESS_BOUNDARY)) {
        const line = this.sanitise(chunk);
        if (line !== null) out.push(line);
      }
    }
    return out;
  }

  private sanitise(raw: string): string | null {
    // Strip ANSI colour codes: the recorder emits progress bars with colour and
    // carriage-return overwrites that would otherwise corrupt the UI terminal.
    // eslint-disable-next-line no-control-regex -- ANSI stripping is the point
    const withoutAnsi = raw.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
    // eslint-disable-next-line no-control-regex -- control chars are exactly what we strip
    const trimmed = withoutAnsi.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trimEnd();
    if (trimmed.trim().length === 0) return null;
    return trimmed.length > this.maxLineLength
      ? `${trimmed.slice(0, this.maxLineLength - 1)}…`
      : trimmed;
  }
}
