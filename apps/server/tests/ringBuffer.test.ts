import { describe, expect, it } from 'vitest';

import { LogRingBuffer, RingBuffer } from '../src/engine/ringBuffer.js';

/**
 * The ring buffer is what keeps a multi-hour recording from exhausting memory.
 * The critical properties are: bounded size, oldest-first ordering, and correct
 * partial-line handling across chunk boundaries.
 */

describe('RingBuffer', () => {
  it('keeps insertion order below capacity', () => {
    const buffer = new RingBuffer<number>(5);
    buffer.pushAll([1, 2, 3]);
    expect(buffer.toArray()).toEqual([1, 2, 3]);
    expect(buffer.size).toBe(3);
    expect(buffer.dropped).toBe(0);
  });

  it('evicts the oldest items beyond capacity', () => {
    const buffer = new RingBuffer<number>(3);
    buffer.pushAll([1, 2, 3, 4, 5]);
    expect(buffer.toArray()).toEqual([3, 4, 5]);
    expect(buffer.size).toBe(3);
    expect(buffer.dropped).toBe(2);
  });

  it('wraps many times without leaking or reordering', () => {
    const buffer = new RingBuffer<number>(4);
    for (let i = 0; i < 1000; i += 1) buffer.push(i);
    expect(buffer.toArray()).toEqual([996, 997, 998, 999]);
    expect(buffer.size).toBe(4);
    expect(buffer.dropped).toBe(996);
  });

  it('returns the newest n items in oldest-first order', () => {
    const buffer = new RingBuffer<number>(10);
    buffer.pushAll([1, 2, 3, 4, 5]);
    expect(buffer.last(2)).toEqual([4, 5]);
    expect(buffer.last(99)).toEqual([1, 2, 3, 4, 5]);
  });

  it('clears cleanly', () => {
    const buffer = new RingBuffer<number>(3);
    buffer.pushAll([1, 2, 3]);
    buffer.clear();
    expect(buffer.toArray()).toEqual([]);
    expect(buffer.isEmpty).toBe(true);
  });

  it('rejects a nonsensical capacity', () => {
    expect(() => new RingBuffer<number>(0)).toThrow(RangeError);
    expect(() => new RingBuffer<number>(-1)).toThrow(RangeError);
  });

  it('does not expose internal storage (mutating the snapshot is safe)', () => {
    const buffer = new RingBuffer<number>(3);
    buffer.pushAll([1, 2, 3]);
    const snapshot = buffer.toArray();
    snapshot.push(99);
    expect(buffer.toArray()).toEqual([1, 2, 3]);
  });
});

describe('LogRingBuffer', () => {
  it('caps retention at 1000 lines by default', () => {
    const logs = new LogRingBuffer();
    expect(logs.capacity).toBe(1000);

    for (let i = 0; i < 1500; i += 1) logs.appendChunk(`line ${i}\n`);
    const all = logs.toArray();
    expect(all).toHaveLength(1000);
    expect(all[0]).toBe('line 500');
    expect(all[999]).toBe('line 1499');
    expect(logs.dropped).toBe(500);
  });

  it('splits chunks on newlines and holds a partial line', () => {
    const logs = new LogRingBuffer({ capacity: 10 });
    expect(logs.appendChunk('hello')).toEqual([]);
    expect(logs.appendChunk(' world\nsecond')).toEqual(['hello world']);
    expect(logs.appendChunk(' line\n')).toEqual(['second line']);
    expect(logs.toArray()).toEqual(['hello world', 'second line']);
  });

  it('flushes a trailing line without a newline', () => {
    const logs = new LogRingBuffer();
    logs.appendChunk('tail line');
    expect(logs.flush()).toEqual(['tail line']);
    expect(logs.toArray()).toEqual(['tail line']);
  });

  it('strips ANSI escapes and control characters', () => {
    const logs = new LogRingBuffer();
    logs.appendChunk('\u001b[32mOK\u001b[0m done\u0007\n');
    expect(logs.toArray()).toEqual(['OK done']);
  });

  it('drops blank lines instead of storing them', () => {
    const logs = new LogRingBuffer();
    logs.appendChunk('\n\n   \nreal\n');
    expect(logs.toArray()).toEqual(['real']);
  });

  it('truncates pathologically long lines', () => {
    const logs = new LogRingBuffer({ capacity: 5, maxLineLength: 50 });
    logs.appendChunk(`${'x'.repeat(500)}\n`);
    const [line] = logs.toArray();
    expect(line).toBeDefined();
    expect(line?.length).toBe(50);
    expect(line?.endsWith('…')).toBe(true);
  });

  it('flushes a never-terminated pending line once it exceeds the limit', () => {
    const logs = new LogRingBuffer({ capacity: 5, maxLineLength: 32 });
    logs.appendChunk('y'.repeat(100));
    // The over-long pending buffer is emitted rather than growing forever.
    expect(logs.size).toBe(1);
  });

  it('handles CRLF line endings', () => {
    const logs = new LogRingBuffer();
    logs.appendChunk('a\r\nb\r\n');
    expect(logs.toArray()).toEqual(['a', 'b']);
  });

  /*
   * Spectre.Console (N_m3u8DL-RE) repaints its progress block by moving the cursor
   * up and erasing it — with no newline involved. Before `expand()` existed that
   * glued an entire repaint cycle into one giant line, which is exactly the
   * "terminal never wraps" bug users reported.
   */
  it('turns cursor-move/erase sequences into separate lines', () => {
    const logs = new LogRingBuffer({ capacity: 20 });
    logs.appendChunk('Vid 1280x720 10.0MB\u001b[1A\u001b[2KVid 1280x720 20.0MB\n');
    expect(logs.toArray()).toEqual(['Vid 1280x720 10.0MB', 'Vid 1280x720 20.0MB']);
  });

  it('keeps SGR colour codes stripped rather than splitting on them', () => {
    const logs = new LogRingBuffer({ capacity: 20 });
    logs.appendChunk('\u001b[32mVid\u001b[0m 1280x720 5.0MB\n');
    expect(logs.toArray()).toEqual(['Vid 1280x720 5.0MB']);
  });

  it('emits a repaint frame immediately even when there is no newline', () => {
    const logs = new LogRingBuffer();
    expect(logs.appendChunk('Vid 10.0MB\u001b[1')).toEqual([]);
    expect(logs.appendChunk('A\u001b[2KVid 20.0MB')).toEqual(['Vid 10.0MB']);
    expect(logs.flush()).toEqual(['Vid 20.0MB']);
  });

  it('does not deduplicate warnings that mention recording or a percentage', () => {
    const logs = new LogRingBuffer();
    const warning = 'WARN Recording reached 90% of its storage quota';
    expect(logs.appendChunk(`${warning}\n${warning}\n`)).toEqual([warning, warning]);
  });

  it('splits glued Vid/Aud/Sub progress blocks', () => {
    const logs = new LogRingBuffer({ capacity: 20 });
    logs.appendChunk(
      'Vid 1920x1080 | 12.3MB/45.6MB (27.1%) 1.2MBpsAud 128kbps 1.2MB/45.6MB 1.2MBps\n',
    );
    expect(logs.toArray()).toEqual([
      'Vid 1920x1080 | 12.3MB/45.6MB (27.1%) 1.2MBps',
      'Aud 128kbps 1.2MB/45.6MB 1.2MBps',
    ]);
  });

  it('splits a Waiting block glued to the Vid block', () => {
    const logs = new LogRingBuffer({ capacity: 20 });
    logs.appendChunk('Waiting 100% -         Vid 1920x1080 1.5MBps\n');
    expect(logs.toArray()).toEqual(['Waiting 100% -', 'Vid 1920x1080 1.5MBps']);
  });

  it('drops consecutive duplicate progress frames', () => {
    const logs = new LogRingBuffer({ capacity: 20 });
    logs.appendChunk('Vid 50% 1.0MBps\nVid 50% 1.0MBps\nVid 60% 1.0MBps\n');
    expect(logs.toArray()).toEqual(['Vid 50% 1.0MBps', 'Vid 60% 1.0MBps']);
  });

  it('never collapses a deliberately repeated ordinary log line', () => {
    const logs = new LogRingBuffer({ capacity: 20 });
    logs.appendChunk('retrying segment 12\nretrying segment 12\n');
    expect(logs.toArray()).toEqual(['retrying segment 12', 'retrying segment 12']);
  });

  it('resets duplicate tracking on clear()', () => {
    const logs = new LogRingBuffer({ capacity: 20 });
    logs.appendChunk('Vid 50% 1.0MBps\n');
    logs.clear();
    logs.appendChunk('Vid 50% 1.0MBps\n');
    expect(logs.toArray()).toEqual(['Vid 50% 1.0MBps']);
  });

  /*
   * The cases below are verbatim captures from a production container recording a
   * real IPTV channel. `N_m3u8DL-RE` writes its INFO/WARN lines and its live
   * progress frames into the same physical line, so a strict `^...$` matcher on
   * `WARN : Live stream found` never fired — which is what left `isLive: false` and
   * turned a manual stop into "cancelled" with no file.
   */
  it('splits glued INFO/WARN sentences off a previous line', () => {
    const logs = new LogRingBuffer({ capacity: 40 });
    logs.appendChunk(
      '13:01:36.153 INFO : Vid Kbps | 20 Segments | ~01m20s' +
        '13:01:36.153 WARN : Live stream found' +
        '13:01:36.154 INFO : Selected streams:\n',
    );
    expect(logs.toArray()).toEqual([
      '13:01:36.153 INFO : Vid Kbps | 20 Segments | ~01m20s',
      '13:01:36.153 WARN : Live stream found',
      '13:01:36.154 INFO : Selected streams:',
    ]);
  });

  it('splits a live progress frame glued onto a WARN line', () => {
    const logs = new LogRingBuffer({ capacity: 40 });
    logs.appendChunk(
      '13:01:36.154 WARN : set refresh interval to 28 seconds' +
        'Vid Kbps 00m00s/01m00s 0/15 Recording   0% -\n',
    );
    expect(logs.toArray()).toEqual([
      '13:01:36.154 WARN : set refresh interval to 28 seconds',
      'Vid Kbps 00m00s/01m00s 0/15 Recording   0% -',
    ]);
  });

  it('separates a progress frame, an INFO line and another frame', () => {
    const logs = new LogRingBuffer({ capacity: 40 });
    logs.appendChunk(
      'Vid Kbps 00m00s/01m00s 0/15 Recording   0% 175.37KBps' +
        '13:01:37.572 WARN : Reading media info...' +
        'Vid Kbps 00m00s/01m00s 1/15 Recording   6% 175.37KBps\n',
    );
    expect(logs.toArray()).toEqual([
      'Vid Kbps 00m00s/01m00s 0/15 Recording   0% 175.37KBps',
      '13:01:37.572 WARN : Reading media info...',
      'Vid Kbps 00m00s/01m00s 1/15 Recording   6% 175.37KBps',
    ]);
  });

  it('splits a progress frame glued onto an INFO codec line', () => {
    const logs = new LogRingBuffer({ capacity: 40 });
    logs.appendChunk(
      '13:01:37.761 INFO : [0x100]: Video, h264 (High), 1280x720, 30 fps' +
        'Vid Kbps 00m00s/01m00s 1/15 Recording   6% 175.37KBps\n',
    );
    const lines = logs.toArray();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('13:01:37.761 INFO : [0x100]: Video, h264 (High), 1280x720, 30 fps');
    expect(lines[1]).toBe('Vid Kbps 00m00s/01m00s 1/15 Recording   6% 175.37KBps');
  });

  it('splits a padded live frame with a multi-field description and hour counter', () => {
    const logs = new LogRingBuffer();
    const frame = 'Vid 1280x720 | 175 Kbps | 30 01h00m01s/01h00m20s 2/15 Recording 13% -';
    expect(logs.appendChunk('13:01:36.154 WARN : set refresh interval to 28 seconds   ' + frame + '\n'))
      .toEqual(['13:01:36.154 WARN : set refresh interval to 28 seconds', frame]);
  });

  it('splits DEBUG and ERROR prefixes off engine progress and log output', () => {
    const logs = new LogRingBuffer();
    const frame = 'Vid Kbps 00m00s/01m00s 1/15 Recording 6% 175.37KBps';
    expect(logs.appendChunk(frame + '   13:01:37.572 DEBUG: Reading data13:01:37.573 ERROR: Retrying\n'))
      .toEqual([frame, '13:01:37.572 DEBUG: Reading data', '13:01:37.573 ERROR: Retrying']);
  });

  it('never splits a VOD frame that merely contains a title', () => {
    const logs = new LogRingBuffer({ capacity: 40 });
    // `Vid Kbps | 20 Segments` has no `NNmNNs/` counter, so it must stay intact.
    logs.appendChunk('13:01:36.153 INFO : Vid Kbps | 20 Segments | ~01m20s\n');
    expect(logs.toArray()).toEqual(['13:01:36.153 INFO : Vid Kbps | 20 Segments | ~01m20s']);
  });
});
