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
const PROGRESS_LINE_RE = /^\s*(?:[│┃]\s*)?(?:Recording|Waiting|Vid|Aud|Sub)\b.*(?:\d%|\d[\d.]*\s*[KMGT]?i?B\b|[KMGT]?i?B(?:\/s|ps)\b)/i;
// eslint-disable-next-line no-control-regex -- terminal cursor movement and repaint boundaries
const LINE_BOUNDARY = /\r\n|\r|\n|\u001b\[[0-9;]*[ABCDEFGHJKSTf]/;

/**
 * A `HH:MM:SS.mmm LEVEL :` prefix, e.g. `13:01:37.572 WARN : Reading media info...`.
 *
 * `N_m3u8DL-RE` writes these with its own line breaks, but the progress renderer
 * sometimes emits the next one on the same physical line as a `Recording`/`Vid`
 * frame. Progress may end with column padding; allow it after the renderer's
 * speed/percentage suffix without splitting an ordinary quoted timestamp.
 */
const LOG_PREFIX_BOUNDARY =
  /(?:(?<=\S)|(?<=Bps|\/s|\d%|\s-)[ \t]+)(?=\d{2}:\d{2}:\d{2}\.\d{3}\s+(?:DEBUG|INFO|WARN|ERROR)\s*:)/g;

/**
 * A live progress header glued onto the previous line, e.g.
 *
 * ```
 * 13:01:36.154 WARN : set refresh interval to 28 secondsVid Kbps 00m00s/01m00s 0/15 Recording 0% -
 * ```
 *
 * Track descriptions can contain spaces and pipe-separated metadata. Require
 * the live renderer's duration pair and segment status, and don't look past
 * the next track label. VOD rows have byte counts instead of these columns.
 */
const LIVE_PROGRESS_BOUNDARY =
  /(?=(?:Vid|Aud|Sub)(?=\s)(?:(?!(?:Vid|Aud|Sub)\s).)*?\s(?:\d{2}h)?\d{2}m\d{2}s\/(?:\d{2}h)?\d{2}m\d{2}s\s+\d+\/\d+\s+(?:Recording|Waiting)\b)/g;

/** Bounded log of complete lines; incomplete text and ANSI escapes wait for the next chunk. */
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
    const parts = (this.pending + chunk).split(LINE_BOUNDARY);
    // The last element is either '' (chunk ended on a newline) or an incomplete line.
    this.pending = parts.pop() ?? '';
    // Guard against a stream that never emits a newline (e.g. a progress bar):
    // flush an over-long pending line instead of buffering forever.
    if (this.pending.length > this.maxLineLength) {
      parts.push(this.pending);
      this.pending = '';
    }

    return this.storeLines(parts);
  }

  /** Flush a trailing line without a newline (called on process close). */
  flush(): string[] {
    if (this.pending.length === 0) return [];
    const tail = this.pending;
    this.pending = '';
    return this.storeLines([tail]);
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

  private storeLines(parts: readonly string[]): string[] {
    const produced: string[] = [];
    for (const raw of parts) {
      // Strip colour before splitting blocks, since SGR can appear at the join.
      // eslint-disable-next-line no-control-regex -- ANSI stripping is the point
      const withoutAnsi = raw.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
      for (const chunk of withoutAnsi.split(PROGRESS_BOUNDARY)) {
        for (const piece of chunk.split(LOG_PREFIX_BOUNDARY)) {
          for (const segment of piece.split(LIVE_PROGRESS_BOUNDARY)) {
            const line = this.sanitise(segment);
            if (line === null || (line === this.lastLine && PROGRESS_LINE_RE.test(line))) continue;
            this.lastLine = line;
            this.ring.push(line);
            produced.push(line);
          }
        }
      }
    }
    return produced;
  }

  private sanitise(raw: string): string | null {
    // eslint-disable-next-line no-control-regex -- control chars are exactly what we strip
    const trimmed = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trimEnd();
    if (trimmed.trim().length === 0) return null;
    return trimmed.length > this.maxLineLength
      ? `${trimmed.slice(0, this.maxLineLength - 1)}…`
      : trimmed;
  }
}
