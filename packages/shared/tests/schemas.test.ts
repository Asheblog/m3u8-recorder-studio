import { describe, expect, it } from 'vitest';
import {
  BatchCreateTasksSchema,
  CreateIptvSourceSchema,
  CreateTaskSchema,
  HttpUrlSchema,
  RecordingOptionsSchema,
  SystemSettingsSchema,
  WsClientMessageSchema,
  WsServerMessageSchema,
} from '../src/index.js';

describe('RecordingOptionsSchema — strict allow-list', () => {
  it('accepts every registered field', () => {
    const parsed = RecordingOptionsSchema.safeParse({
      saveName: 'My Show 01',
      threadCount: 8,
      downloadRetryCount: 3,
      maxSpeed: '10M',
      muxFormat: 'mp4',
      liveRealTimeMerge: true,
      liveKeepSegments: false,
      liveRecordLimit: '01:30:00',
      headers: { Referer: 'https://example.com/', 'User-Agent': 'M3U8Studio/1.0' },
      customProxy: 'socks5://127.0.0.1:1080',
      adKeyword: 'AD',
      autoSelect: true,
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects ffmpeg-binary-path', () => {
    const parsed = RecordingOptionsSchema.safeParse({ 'ffmpeg-binary-path': '/usr/bin/ffmpeg' });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.code).toBe('unrecognized_keys');
    }
  });

  it('rejects save-dir and tmp-dir', () => {
    expect(RecordingOptionsSchema.safeParse({ 'save-dir': '../../etc' }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ 'tmp-dir': 'C:\\Windows\\Temp' }).success).toBe(false);
  });

  it('rejects a mix of valid and unknown keys', () => {
    const parsed = RecordingOptionsSchema.safeParse({
      threadCount: 4,
      'ffmpeg-binary-path': 'C:\\evil.exe',
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects out-of-range threadCount / downloadRetryCount', () => {
    expect(RecordingOptionsSchema.safeParse({ threadCount: 0 }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ threadCount: 33 }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ downloadRetryCount: -1 }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ downloadRetryCount: 21 }).success).toBe(false);
  });

  it('validates maxSpeed format', () => {
    expect(RecordingOptionsSchema.safeParse({ maxSpeed: '10M' }).success).toBe(true);
    expect(RecordingOptionsSchema.safeParse({ maxSpeed: '500K' }).success).toBe(true);
    expect(RecordingOptionsSchema.safeParse({ maxSpeed: '1.5G' }).success).toBe(true);
    expect(RecordingOptionsSchema.safeParse({ maxSpeed: 'fast' }).success).toBe(false);
  });

  it('validates liveRecordLimit (HH:MM:SS or seconds)', () => {
    expect(RecordingOptionsSchema.safeParse({ liveRecordLimit: '01:30:00' }).success).toBe(true);
    expect(RecordingOptionsSchema.safeParse({ liveRecordLimit: '5400' }).success).toBe(true);
    expect(RecordingOptionsSchema.safeParse({ liveRecordLimit: '01:75:00' }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ liveRecordLimit: '1h30m' }).success).toBe(false);
  });

  it('blocks CRLF / NUL injection in header values', () => {
    expect(
      RecordingOptionsSchema.safeParse({ headers: { 'X-Test': 'ok\r\nX-Injected: 1' } }).success,
    ).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ headers: { 'X-Test': 'ok\nInjected: 1' } }).success).toBe(
      false,
    );
    expect(RecordingOptionsSchema.safeParse({ headers: { 'X-Test': 'nul\u0000byte' } }).success).toBe(
      false,
    );
    expect(RecordingOptionsSchema.safeParse({ headers: { 'X-Test': 'plain value' } }).success).toBe(
      true,
    );
  });

  it('blocks header names containing whitespace or newlines', () => {
    expect(RecordingOptionsSchema.safeParse({ headers: { 'Bad Name': 'v' } }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ headers: { 'Bad\r\nName': 'v' } }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ headers: { 'X-Ok_1': 'v' } }).success).toBe(true);
  });

  it('only allows http/https/socks5 proxies', () => {
    expect(RecordingOptionsSchema.safeParse({ customProxy: 'http://proxy:8080' }).success).toBe(true);
    expect(RecordingOptionsSchema.safeParse({ customProxy: 'https://proxy:8080' }).success).toBe(
      true,
    );
    expect(RecordingOptionsSchema.safeParse({ customProxy: 'socks5://proxy:1080' }).success).toBe(
      true,
    );
    expect(RecordingOptionsSchema.safeParse({ customProxy: 'file:///etc/passwd' }).success).toBe(
      false,
    );
    expect(RecordingOptionsSchema.safeParse({ customProxy: 'gopher://proxy:70' }).success).toBe(
      false,
    );
  });

  it('rejects saveName containing traversal or separators', () => {
    expect(RecordingOptionsSchema.safeParse({ saveName: '../../etc/passwd' }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ saveName: 'a/b' }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ saveName: 'a\\b' }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ saveName: 'Normal Name 01' }).success).toBe(true);
  });

  it('validates adKeyword length', () => {
    expect(RecordingOptionsSchema.safeParse({ adKeyword: 'x'.repeat(201) }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ adKeyword: 'x'.repeat(200) }).success).toBe(true);
  });
});

describe('HttpUrlSchema', () => {
  it('accepts http and https', () => {
    expect(HttpUrlSchema.safeParse('https://example.com/live/index.m3u8').success).toBe(true);
    expect(HttpUrlSchema.safeParse('http://example.com:8080/a.m3u8?x=1').success).toBe(true);
  });

  it('rejects non-http(s) schemes', () => {
    for (const url of [
      'file:///etc/passwd',
      'ftp://example.com/a.m3u8',
      'javascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD4=',
      'ws://example.com/a',
      '//example.com/a.m3u8',
      'not-a-url',
      'https://',
      'https:///',
    ]) {
      expect(HttpUrlSchema.safeParse(url).success, url).toBe(false);
    }
  });

  it('normalises over-slashed http(s) URLs (WHATWG semantics) to a host-bearing URL', () => {
    // `https:///h` parses as `https://h/`: still http(s) with a host, so accepted.
    const parsed = HttpUrlSchema.safeParse('https:///no-host');
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(new URL(parsed.data).hostname).toBe('no-host');
  });

  it('rejects whitespace / control characters', () => {
    expect(HttpUrlSchema.safeParse('https://example.com/a b.m3u8').success).toBe(false);
    expect(HttpUrlSchema.safeParse('https://example.com/a\r\nHost: evil').success).toBe(false);
  });
});

describe('CreateTaskSchema', () => {
  it('accepts a minimal task', () => {
    expect(CreateTaskSchema.safeParse({ url: 'https://example.com/index.m3u8' }).success).toBe(true);
  });

  it('rejects unknown top-level keys', () => {
    const parsed = CreateTaskSchema.safeParse({
      url: 'https://example.com/index.m3u8',
      'save-dir': '/tmp',
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects unknown option keys nested in options', () => {
    const parsed = CreateTaskSchema.safeParse({
      url: 'https://example.com/index.m3u8',
      options: { 'ffmpeg-binary-path': '/usr/bin/ffmpeg' },
    });
    expect(parsed.success).toBe(false);
  });
});

describe('BatchCreateTasksSchema', () => {
  it('requires between 1 and 100 tasks', () => {
    expect(BatchCreateTasksSchema.safeParse({ tasks: [] }).success).toBe(false);
    expect(
      BatchCreateTasksSchema.safeParse({ tasks: [{ url: 'https://example.com/a.m3u8' }] }).success,
    ).toBe(true);
  });

  it('rejects a batch entry carrying a forbidden option', () => {
    expect(
      BatchCreateTasksSchema.safeParse({
        tasks: [{ url: 'https://example.com/a.m3u8', options: { 'tmp-dir': '/tmp' } }],
      }).success,
    ).toBe(false);
  });
});

describe('SystemSettingsSchema', () => {
  it('defaults iptvAllowPrivateProxy to false and iptvEnabled to false', () => {
    const parsed = SystemSettingsSchema.parse({});
    expect(parsed.iptvAllowPrivateProxy).toBe(false);
    expect(parsed.iptvEnabled).toBe(false);
    expect(parsed.registrationRequiresApproval).toBe(true);
    expect(parsed.urlMaskingEnabled).toBe(true);
  });

  it('rejects unknown settings keys', () => {
    expect(SystemSettingsSchema.safeParse({ ffmpegPath: '/usr/bin/ffmpeg' }).success).toBe(false);
  });
});

describe('Iptv schemas', () => {
  it('requires url for m3u sources', () => {
    expect(CreateIptvSourceSchema.safeParse({ name: 'A', type: 'm3u' }).success).toBe(false);
    expect(
      CreateIptvSourceSchema.safeParse({ name: 'A', type: 'm3u', url: 'https://e.com/a.m3u' })
        .success,
    ).toBe(true);
  });

  it('requires a base URL and nonempty credentials for xtream sources', () => {
    const source = { name: 'A', type: 'xtream', username: 'u', password: 'p' };
    expect(CreateIptvSourceSchema.safeParse(source).success).toBe(false);
    expect(CreateIptvSourceSchema.safeParse({ ...source, url: 'https://e.com', password: '' }).success).toBe(false);
    expect(CreateIptvSourceSchema.safeParse({ ...source, url: 'https://e.com' }).success).toBe(true);
  });

  it('rejects a non-http iptv url', () => {
    expect(
      CreateIptvSourceSchema.safeParse({ name: 'A', type: 'm3u', url: 'file:///etc/passwd' }).success,
    ).toBe(false);
  });
});

describe('WebSocket protocol', () => {
  it('accepts ping / subscribe / unsubscribe', () => {
    expect(WsClientMessageSchema.safeParse({ type: 'ping' }).success).toBe(true);
    expect(WsClientMessageSchema.safeParse({ type: 'subscribe', taskId: 't1' }).success).toBe(true);
    expect(WsClientMessageSchema.safeParse({ type: 'unsubscribe', taskId: 't1' }).success).toBe(true);
  });

  it('rejects the removed process_input message', () => {
    expect(
      WsClientMessageSchema.safeParse({ type: 'process_input', taskId: 't1', data: 'y\n' }).success,
    ).toBe(false);
  });

  it('rejects unknown client message types and extra keys', () => {
    expect(WsClientMessageSchema.safeParse({ type: 'shutdown' }).success).toBe(false);
    expect(WsClientMessageSchema.safeParse({ type: 'ping', evil: 1 }).success).toBe(false);
    expect(WsClientMessageSchema.safeParse({ type: 'subscribe' }).success).toBe(false);
  });

  it('validates every server message variant', () => {
    const task = {
      id: 't1',
      userId: 'u1',
      url: 'https://example.com/a.m3u8',
      status: 'running' as const,
      progress: 12.5,
      downloadedBytes: 1024,
      muxFormat: 'mp4' as const,
      options: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
    };

    const messages = [
      { type: 'pong', timestamp: 1 },
      { type: 'subscribed', taskId: 't1' },
      { type: 'log_snapshot', taskId: 't1', lines: ['a', 'b'] },
      { type: 'log_chunk', taskId: 't1', lines: ['c'] },
      { type: 'task_update', task },
      { type: 'file_size_update', taskId: 't1', fileSizeBytes: 2048, formattedSize: '2 KB' },
      { type: 'error', code: 'bad_message', message: 'nope' },
    ];

    for (const message of messages) {
      expect(WsServerMessageSchema.safeParse(message).success, JSON.stringify(message)).toBe(true);
    }
  });

  it('rejects malformed server messages', () => {
    expect(WsServerMessageSchema.safeParse({ type: 'log_chunk', taskId: 't1', lines: [] }).success).toBe(
      false,
    );
    expect(WsServerMessageSchema.safeParse({ type: 'error', message: 'no code' }).success).toBe(false);
    expect(WsServerMessageSchema.safeParse({ type: 'process_input' }).success).toBe(false);
  });
});
