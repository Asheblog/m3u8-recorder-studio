import { describe, expect, it } from 'vitest';
import {
  BatchCreateTasksSchema,
  CreateIptvSourceSchema,
  CreateTaskSchema,
  HttpUrlSchema,
  IptvChannelSchema,
  IptvHealthCheckJobSchema,
  ProbeStreamRequestSchema,
  RecordingOptionsSchema,
  ReportIptvChannelBitrateSchema,
  StartIptvHealthCheckSchema,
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

describe('RecordingOptionsSchema — quality selection', () => {
  it('accepts every quality policy', () => {
    for (const policy of ['best', 'max_1080p', 'max_720p', 'max_480p', 'worst']) {
      expect(RecordingOptionsSchema.safeParse({ qualityPolicy: policy }).success, policy).toBe(true);
    }
  });

  it('rejects an unknown quality policy', () => {
    expect(RecordingOptionsSchema.safeParse({ qualityPolicy: 'max_4k' }).success).toBe(false);
  });

  it('accepts a selected variant with resolution and bandwidth', () => {
    const parsed = RecordingOptionsSchema.safeParse({
      selectedVariant: { resolution: '1920x1080', bandwidth: 4_716_800, matchBandwidth: true },
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts a bandwidth-only variant', () => {
    expect(
      RecordingOptionsSchema.safeParse({ selectedVariant: { bandwidth: 2_560_000 } }).success,
    ).toBe(true);
  });

  it('rejects a variant with neither resolution nor bandwidth', () => {
    expect(RecordingOptionsSchema.safeParse({ selectedVariant: {} }).success).toBe(false);
  });

  it('rejects a malformed resolution and unknown variant keys', () => {
    expect(
      RecordingOptionsSchema.safeParse({ selectedVariant: { resolution: '1080' } }).success,
    ).toBe(false);
    expect(
      RecordingOptionsSchema.safeParse({ selectedVariant: { resolution: '1920x1080', url: 'x' } })
        .success,
    ).toBe(false);
  });

  it('rejects an out-of-range bandwidth', () => {
    expect(RecordingOptionsSchema.safeParse({ selectedVariant: { bandwidth: 0 } }).success).toBe(false);
    expect(RecordingOptionsSchema.safeParse({ selectedVariant: { bandwidth: -1 } }).success).toBe(false);
  });
});

describe('ProbeStreamRequestSchema', () => {
  it('accepts a url, with or without headers', () => {
    expect(
      ProbeStreamRequestSchema.safeParse({ url: 'https://example.com/master.m3u8' }).success,
    ).toBe(true);
    expect(
      ProbeStreamRequestSchema.safeParse({
        url: 'https://example.com/master.m3u8',
        headers: { Referer: 'https://example.com/' },
      }).success,
    ).toBe(true);
  });

  it('accepts a channel id', () => {
    expect(ProbeStreamRequestSchema.safeParse({ channelId: 'ch-1' }).success).toBe(true);
  });

  it('requires exactly one of url / channelId', () => {
    expect(ProbeStreamRequestSchema.safeParse({}).success).toBe(false);
    expect(
      ProbeStreamRequestSchema.safeParse({
        url: 'https://example.com/a.m3u8',
        channelId: 'ch-1',
      }).success,
    ).toBe(false);
  });

  it('still validates the url itself', () => {
    expect(ProbeStreamRequestSchema.safeParse({ url: 'file:///etc/passwd' }).success).toBe(false);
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

/* -------------------------------------------------------------------------- */
/* IPTV availability check                                                    */
/* -------------------------------------------------------------------------- */

describe('StartIptvHealthCheckSchema', () => {
  it('applies the "exclude unavailable" defaults', () => {
    const parsed = StartIptvHealthCheckSchema.parse({});
    expect(parsed.excludeUnavailable).toBe(true);
    expect(parsed.includeDisabled).toBe(false);
    expect(parsed.timeoutMs).toBe(3500);
    expect(parsed.concurrency).toBe(24);
    expect(parsed.sourceId).toBeUndefined();
  });

  it('accepts a source id, a channel selection and explicit tuning', () => {
    expect(
      StartIptvHealthCheckSchema.safeParse({
        sourceId: 'src-1',
        channelIds: ['c1', 'c2'],
        excludeUnavailable: false,
        includeDisabled: true,
        timeoutMs: 1500,
        concurrency: 8,
      }).success,
    ).toBe(true);
  });

  it('rejects unknown keys, empty selections and out-of-range tuning', () => {
    expect(StartIptvHealthCheckSchema.safeParse({ url: 'https://e.com/a.m3u' }).success).toBe(false);
    expect(StartIptvHealthCheckSchema.safeParse({ channelIds: [] }).success).toBe(false);
    expect(StartIptvHealthCheckSchema.safeParse({ timeoutMs: 100 }).success).toBe(false);
    expect(StartIptvHealthCheckSchema.safeParse({ concurrency: 0 }).success).toBe(false);
  });
});

describe('IptvHealthCheckJobSchema', () => {
  const job = {
    id: 'job-1',
    sourceId: null,
    sourceName: null,
    status: 'running',
    excludeUnavailable: true,
    total: 10,
    checked: 4,
    online: 3,
    offline: 1,
    excluded: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
    error: null,
  };

  it('accepts a realistic snapshot', () => {
    expect(IptvHealthCheckJobSchema.safeParse(job).success).toBe(true);
  });

  it('rejects an unknown lifecycle status', () => {
    expect(IptvHealthCheckJobSchema.safeParse({ ...job, status: 'paused' }).success).toBe(false);
  });

  it('rejects negative counters', () => {
    expect(IptvHealthCheckJobSchema.safeParse({ ...job, excluded: -1 }).success).toBe(false);
  });
});

describe('IptvChannelSchema health fields', () => {
  const channel = {
    id: 'ch-1',
    sourceId: 'src-1',
    externalId: 'cctv-1',
    name: 'CCTV-1',
    url: 'https://e.com/cctv1.m3u8',
    isEnabled: true,
  };

  it('keeps health fields optional for an unverified channel', () => {
    const parsed = IptvChannelSchema.parse(channel);
    expect(parsed.healthStatus).toBeUndefined();
    expect(parsed.latencyMs).toBeUndefined();
    expect(parsed.bitrateKbps).toBeUndefined();
  });

  it('accepts a verified channel', () => {
    expect(
      IptvChannelSchema.safeParse({
        ...channel,
        healthStatus: 'online',
        latencyMs: 82,
        lastCheckedAt: '2026-01-01T00:00:00.000Z',
        lastCheckError: null,
      }).success,
    ).toBe(true);
  });

  it('accepts a bitrate in kbps, or null when it is not known yet', () => {
    expect(IptvChannelSchema.safeParse({ ...channel, bitrateKbps: 4850 }).success).toBe(true);
    expect(IptvChannelSchema.safeParse({ ...channel, bitrateKbps: null }).success).toBe(true);
  });

  it('rejects a bitrate that cannot be a real stream rate', () => {
    // 0 / negative / fractional kbps are all impossible, and an absurd ceiling
    // stops a hostile manifest from poisoning the column.
    expect(IptvChannelSchema.safeParse({ ...channel, bitrateKbps: 0 }).success).toBe(false);
    expect(IptvChannelSchema.safeParse({ ...channel, bitrateKbps: -1200 }).success).toBe(false);
    expect(IptvChannelSchema.safeParse({ ...channel, bitrateKbps: 12.5 }).success).toBe(false);
    expect(IptvChannelSchema.safeParse({ ...channel, bitrateKbps: 1_000_001 }).success).toBe(false);
  });

  it('rejects an unknown health status', () => {
    expect(IptvChannelSchema.safeParse({ ...channel, healthStatus: 'maybe' }).success).toBe(false);
  });
});

describe('ReportIptvChannelBitrateSchema', () => {
  it('accepts a positive integer kbps figure', () => {
    expect(ReportIptvChannelBitrateSchema.safeParse({ bitrateKbps: 4850 }).success).toBe(true);
    expect(ReportIptvChannelBitrateSchema.safeParse({ bitrateKbps: 1 }).success).toBe(true);
  });

  it('rejects zero, negatives, fractions and unknown keys', () => {
    expect(ReportIptvChannelBitrateSchema.safeParse({ bitrateKbps: 0 }).success).toBe(false);
    expect(ReportIptvChannelBitrateSchema.safeParse({ bitrateKbps: -1 }).success).toBe(false);
    expect(ReportIptvChannelBitrateSchema.safeParse({ bitrateKbps: 1200.5 }).success).toBe(false);
    expect(ReportIptvChannelBitrateSchema.safeParse({}).success).toBe(false);
    // Strict: a client cannot smuggle other columns into this telemetry write.
    expect(
      ReportIptvChannelBitrateSchema.safeParse({ bitrateKbps: 1200, latencyMs: 10 }).success,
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
