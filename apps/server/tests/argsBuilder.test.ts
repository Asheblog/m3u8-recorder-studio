import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  buildRecorderArgs,
  formatCommandForLog,
  isInternalEgressProxy,
  redactArgs,
} from '../src/engine/argsBuilder.js';

/**
 * `argsBuilder` is the firewall between a user payload and the recorder CLI.
 * These tests pin the sandbox invariants: the server-chosen directories always
 * win, and nothing from the request body can become an extra flag.
 */

const SAVE_DIR = path.resolve('/srv/downloads/user-1/task-1');
const TMP_DIR = path.resolve('/srv/temp/user-1/task-1');

const baseInput = {
  url: 'https://example.com/live/index.m3u8',
  saveDir: SAVE_DIR,
  tmpDir: TMP_DIR,
  saveName: 'My Show 01',
  options: {},
  ffmpegBin: '/usr/bin/ffmpeg',
};

describe('buildRecorderArgs', () => {
  it('locks --save-dir and --tmp-dir to the server-provided sandbox', () => {
    const { args } = buildRecorderArgs(baseInput);
    const saveDirIndex = args.indexOf('--save-dir');
    const tmpDirIndex = args.indexOf('--tmp-dir');

    expect(saveDirIndex).toBeGreaterThan(-1);
    expect(tmpDirIndex).toBeGreaterThan(-1);
    expect(args[saveDirIndex + 1]).toBe(SAVE_DIR);
    expect(args[tmpDirIndex + 1]).toBe(TMP_DIR);
  });

  it('emits exactly one --save-dir / --tmp-dir even when options try to add more', () => {
    // `RecordingOptionsSchema` strips these before we ever get here, but the
    // builder must also be immune to a caller that bypasses validation.
    const hostile = {
      ...baseInput,
      options: {
        saveName: 'x',
        'save-dir': '/etc',
        saveDir: '/etc',
        'tmp-dir': '/etc',
      } as never,
    };
    const { args } = buildRecorderArgs(hostile);
    expect(args.filter((arg) => arg === '--save-dir')).toHaveLength(1);
    expect(args.filter((arg) => arg === '--tmp-dir')).toHaveLength(1);
    expect(args).not.toContain('/etc');
  });

  it('maps every whitelisted option to its documented flag', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      options: {
        saveName: 'show',
        threadCount: 8,
        downloadRetryCount: 3,
        maxSpeed: '10M',
        muxFormat: 'mp4',
        liveRealTimeMerge: true,
        liveRecordLimit: '01:30:00',
        headers: { Referer: 'https://example.com/', 'User-Agent': 'M3U8Studio/1.0' },
        customProxy: 'socks5://127.0.0.1:1080',
        adKeyword: 'AD',
        autoSelect: true,
      },
    });

    expect(args).toContain('--thread-count');
    expect(args[args.indexOf('--thread-count') + 1]).toBe('8');
    expect(args[args.indexOf('--download-retry-count') + 1]).toBe('3');
    expect(args[args.indexOf('--max-speed') + 1]).toBe('10M');
    expect(args).toContain('--live-real-time-merge');
    expect(args[args.indexOf('--live-record-limit') + 1]).toBe('01:30:00');
    expect(args[args.indexOf('--ad-keyword') + 1]).toBe('AD');
    expect(args).toContain('--auto-select');
    expect(args[args.indexOf('--custom-proxy') + 1]).toBe('socks5://127.0.0.1:1080');
    expect(args.filter((arg) => arg === '--header')).toHaveLength(2);
    expect(args).toContain('Referer: https://example.com/');
    expect(args).toContain('--mux-after-done');
  });

  it('uses binary-merge (no ffmpeg) for the ts container', () => {
    const { args, muxFormat, expectedFileName } = buildRecorderArgs({
      ...baseInput,
      options: { muxFormat: 'ts' },
    });
    expect(muxFormat).toBe('ts');
    expect(args).toContain('--binary-merge');
    expect(args).not.toContain('--mux-after-done');
    expect(expectedFileName).toMatch(/\.ts$/);
  });

  /* -------------------------------------------------------------------- */
  /* Stream selection (headless safety + quality)                         */
  /* -------------------------------------------------------------------- */

  it('always emits --auto-select by default so a detached recorder never waits for input', () => {
    // The child runs with `stdio: ['ignore', ...]`: an interactive variant menu
    // would block forever. `--auto-select` is therefore unconditional unless an
    // explicit variant/policy replaces it.
    const { args } = buildRecorderArgs({ ...baseInput, options: {} });
    expect(args).toContain('--auto-select');
    expect(args).not.toContain('--select-video');
  });

  it('maps qualityPolicy "worst" to an explicit filter instead of --auto-select', () => {
    const { args } = buildRecorderArgs({ ...baseInput, options: { qualityPolicy: 'worst' } });
    expect(args[args.indexOf('--select-video') + 1]).toBe('worst');
    // Without this, `DoFilterKeep(audios, null)` drops every separate audio track.
    expect(args[args.indexOf('--select-audio') + 1]).toBe('best');
    // The two flags are mutually exclusive: `--auto-select` would win.
    expect(args).not.toContain('--auto-select');
  });

  it('maps an explicit variant to a resolution filter', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      options: {
        selectedVariant: { resolution: '1280x720', bandwidth: 3_220_000, label: '720p · 3.22 Mbps' },
      },
    });
    // A resolution alone is unambiguous here, so the bitrate is not pinned.
    expect(args[args.indexOf('--select-video') + 1]).toBe('res=^1280x720$:for=best');
    expect(args[args.indexOf('--select-audio') + 1]).toBe('best');
    expect(args).not.toContain('--auto-select');
  });

  it('pins the bitrate in kilobits when the resolution is ambiguous', () => {
    // `bwMin`/`bwMax` are compared against `BANDWIDTH` after a *1000 multiply in
    // `CommandInvoker.ParseStreamFilter`, so bps here would match nothing.
    const { args } = buildRecorderArgs({
      ...baseInput,
      options: {
        selectedVariant: { resolution: '960x540', bandwidth: 1_192_000, matchBandwidth: true },
      },
    });
    const filter = args[args.indexOf('--select-video') + 1] ?? '';
    expect(filter).toContain('res=^960x540$');
    expect(filter).toContain('bwMin=1168');
    expect(filter).toContain('bwMax=1216');
    expect(filter).toContain('for=best');
    expect(filter).not.toContain('1192000');
  });

  it('requires only the bitrate when the manifest declares no resolution', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      options: { selectedVariant: { bandwidth: 2_560_000 } },
    });
    const filter = args[args.indexOf('--select-video') + 1] ?? '';
    expect(filter).not.toContain('res=');
    expect(filter).toContain('bwMin=2509');
    expect(filter).toContain('bwMax=2611');
  });

  it('rejects a variant whose resolution bypassed the schema', () => {
    expect(() =>
      buildRecorderArgs({
        ...baseInput,
        options: { selectedVariant: { resolution: '1920;rm -rf /' } as never },
      }),
    ).toThrow(/resolution/);
  });

  it('rejects a variant that carries neither resolution nor bandwidth', () => {
    expect(() =>
      buildRecorderArgs({ ...baseInput, options: { selectedVariant: {} as never } }),
    ).toThrow(/resolution or bandwidth/);
  });

  it('treats qualityPolicy "best" like the default', () => {
    const { args } = buildRecorderArgs({ ...baseInput, options: { qualityPolicy: 'best' } });
    expect(args).toContain('--auto-select');
    expect(args).not.toContain('--select-video');
  });

  /* -------------------------------------------------------------------- */
  /* ffmpeg wiring (production regression: `ffmpeg not found`)            */
  /* -------------------------------------------------------------------- */

  it('passes --mux-after-done without the bogus muxer_bin key and an absolute ffmpeg path', () => {
    const { args } = buildRecorderArgs({ ...baseInput, ffmpegBin: '/usr/bin/ffmpeg' });
    const muxValue = args[args.indexOf('--mux-after-done') + 1] ?? '';
    expect(muxValue).toBe('format=mp4:muxer=ffmpeg');
    expect(muxValue).not.toContain('muxer_bin');
    expect(args[args.indexOf('--ffmpeg-binary-path') + 1]).toBe('/usr/bin/ffmpeg');
  });

  it('omits --ffmpeg-binary-path for a bare binary name so the engine resolves it from PATH', () => {
    // `N_m3u8DL-RE` validates the flag with File.Exists (no PATH search), so a bare
    // `ffmpeg` used to abort every MP4 recording with FileNotFoundException.
    const { args } = buildRecorderArgs({ ...baseInput, ffmpegBin: 'ffmpeg' });
    expect(args[args.indexOf('--mux-after-done') + 1]).toBe('format=mp4:muxer=ffmpeg');
    expect(args).not.toContain('--ffmpeg-binary-path');
  });

  /* -------------------------------------------------------------------- */
  /* Live recording (regression: NO_OUTPUT on a capped live stream)        */
  /* -------------------------------------------------------------------- */

  it('implies --live-real-time-merge whenever a live record limit is set', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      options: { liveRecordLimit: '00:00:10' },
    });
    expect(args).toContain('--live-record-limit');
    expect(args).toContain('--live-real-time-merge');
    // Segments are merged as they arrive, so they must not be kept around.
    expect(args[args.indexOf('--live-keep-segments') + 1]).toBe('false');
  });

  it('honours an explicit liveRealTimeMerge:false opt-out', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      options: { liveRecordLimit: '00:00:10', liveRealTimeMerge: false },
    });
    expect(args).not.toContain('--live-real-time-merge');
  });

  it('strips path separators and traversal from saveName', () => {
    const { args, expectedFileName } = buildRecorderArgs({
      ...baseInput,
      saveName: '../../etc/pa$$wd:..',
    });
    const saveName = args[args.indexOf('--save-name') + 1] ?? '';
    expect(saveName).not.toContain('/');
    expect(saveName).not.toContain('\\');
    expect(saveName).not.toContain('..');
    expect(saveName).not.toContain(':');
    expect(expectedFileName.startsWith(saveName)).toBe(true);
  });

  it('rejects an option-injection attempt through saveName', () => {
    // A save name that starts with "-" would be parsed by the child's own argument
    // parser as a flag, so it is refused outright.
    expect(() => buildRecorderArgs({ ...baseInput, saveName: '--ffmpeg-binary-path' })).toThrow(
      /must not start with/,
    );
  });

  it('resolves the sandbox directories to absolute paths', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      saveDir: 'relative/dir',
      tmpDir: 'relative/tmp',
    });
    const saveDir = args[args.indexOf('--save-dir') + 1] ?? '';
    const tmpDir = args[args.indexOf('--tmp-dir') + 1] ?? '';
    expect(path.isAbsolute(saveDir)).toBe(true);
    expect(path.isAbsolute(tmpDir)).toBe(true);
  });

  it('rejects an invalid maxSpeed that bypassed the schema', () => {
    expect(() =>
      buildRecorderArgs({
        ...baseInput,
        options: { maxSpeed: '10M; rm -rf /' },
      }),
    ).toThrow(/maxSpeed/);
  });

  it('rejects an invalid liveRecordLimit that bypassed the schema', () => {
    expect(() =>
      buildRecorderArgs({
        ...baseInput,
        options: { liveRecordLimit: '01:99:99' },
      }),
    ).toThrow(/liveRecordLimit/);
  });

  it('deletes intermediate segments unless live-keep was requested with real-time merge', () => {
    const plain = buildRecorderArgs({ ...baseInput, options: {} });
    expect(plain.args).toContain('--del-after-done');

    const keepIgnored = buildRecorderArgs({ ...baseInput, options: { liveKeepSegments: true } });
    expect(keepIgnored.args).toContain('--del-after-done');

    const keepApplied = buildRecorderArgs({
      ...baseInput,
      options: { liveKeepSegments: true, liveRealTimeMerge: true },
    });
    expect(keepApplied.args).not.toContain('--del-after-done');
  });

  it('clamps out-of-range numeric options instead of forwarding them', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      options: { threadCount: 999, downloadRetryCount: -5 },
    });
    expect(args[args.indexOf('--thread-count') + 1]).toBe('32');
    expect(args[args.indexOf('--download-retry-count') + 1]).toBe('0');
  });

  /* -------------------------------------------------------------------- */
  /* Server-forced egress proxy (SSRF isolation)                          */
  /* -------------------------------------------------------------------- */

  it('always emits the server-forced proxy when one is supplied', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      forcedProxyUrl: 'http://127.0.0.1:41234',
    });
    expect(args.filter((arg) => arg === '--custom-proxy')).toHaveLength(1);
    expect(args[args.indexOf('--custom-proxy') + 1]).toBe('http://127.0.0.1:41234');
  });

  it('lets the server-forced proxy win over a user-supplied one (single --custom-proxy)', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      options: { customProxy: 'socks5://127.0.0.1:1080' },
      forcedProxyUrl: 'http://127.0.0.1:41234',
    });
    // Two proxies would be ambiguous, and the child must not be able to pick the
    // user's one: the filter is the only permitted egress.
    expect(args.filter((arg) => arg === '--custom-proxy')).toHaveLength(1);
    expect(args[args.indexOf('--custom-proxy') + 1]).toBe('http://127.0.0.1:41234');
    expect(args).not.toContain('socks5://127.0.0.1:1080');
  });

  it.each([
    ['http://10.0.0.1:3128'],
    ['socks5://127.0.0.1:1080'],
    ['https://127.0.0.1:8443'],
    ['not a url'],
  ])('refuses to treat %s as the forced proxy', (forcedProxyUrl) => {
    expect(() => buildRecorderArgs({ ...baseInput, forcedProxyUrl })).toThrow(/egress proxy/);
  });

  it('treats an empty forced proxy as absent', () => {
    const { args } = buildRecorderArgs({
      ...baseInput,
      options: { customProxy: 'socks5://127.0.0.1:1080' },
      forcedProxyUrl: '   ',
    });
    expect(args[args.indexOf('--custom-proxy') + 1]).toBe('socks5://127.0.0.1:1080');
  });
});

describe('redactArgs', () => {
  it('masks header credentials and proxy URLs', () => {
    const redacted = redactArgs([
      'https://example.com/a.m3u8',
      '--header',
      'Authorization: Bearer super-secret-token',
      '--custom-proxy',
      'http://user:pass@proxy:8080',
    ]);
    expect(redacted).toContain('Authorization: ***');
    expect(redacted).not.toContain('Bearer super-secret-token');
    expect(redacted).toContain('***');
    expect(redacted.join(' ')).not.toContain('user:pass');
  });

  it('keeps non-sensitive flags readable', () => {
    const redacted = redactArgs(['--thread-count', '8', '--save-name', 'show']);
    expect(redacted).toEqual(['--thread-count', '8', '--save-name', 'show']);
  });

  it('quotes arguments that contain spaces in the log line', () => {
    const line = formatCommandForLog('N_m3u8DL-RE', ['--save-name', 'my show']);
    expect(line).toContain('"my show"');
  });

  it('leaves the built-in loopback egress proxy readable (it holds no secret)', () => {
    const line = formatCommandForLog('N_m3u8DL-RE', [
      'https://example.com/a.m3u8',
      '--custom-proxy',
      'http://127.0.0.1:41234',
    ]);
    expect(line).toContain('http://127.0.0.1:41234');
    expect(line).not.toContain('--custom-proxy ***');
  });

  it('still redacts a loopback proxy that carries credentials', () => {
    const redacted = redactArgs(['--custom-proxy', 'http://user:pass@127.0.0.1:41234']);
    expect(redacted).toEqual(['--custom-proxy', '***']);
  });

  it.each([
    ['http://127.0.0.1:41234', true],
    ['http://localhost:41234', true],
    ['http://[::1]:41234', true],
    ['https://127.0.0.1:41234', false],
    ['http://10.0.0.1:41234', false],
    ['http://user:pass@127.0.0.1:41234', false],
    ['nonsense', false],
  ])('isInternalEgressProxy(%s) === %s', (value, expected) => {
    expect(isInternalEgressProxy(value)).toBe(expected);
  });
});
