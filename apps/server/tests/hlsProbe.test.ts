import { describe, expect, it, vi } from 'vitest';
import { ProbeStreamResponseSchema } from '@m3u8-studio/shared';

import {
  formatBitrate,
  parseAttributeList,
  parseHlsMasterVariants,
  parseResolution,
  probeHlsVariants,
  selectVariantForPolicy,
} from '../src/services/hlsProbe.js';
import { SsrfError } from '../src/security/ssrf.js';

/**
 * `hlsProbe` is what lets the UI offer real qualities instead of guessing from a
 * channel name. Every fixture below is trimmed from a manifest that the five
 * built-in subscriptions actually served, so the edge cases are the ones we saw
 * in production rather than invented ones.
 */

/** A master playlist, one `#EXT-X-STREAM-INF` per variant. */
function master(entries: Array<{ attrs: string; uri: string }>): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
  for (const entry of entries) {
    lines.push(`#EXT-X-STREAM-INF:${entry.attrs}`, entry.uri);
  }
  return lines.join('\n');
}

describe('parseAttributeList', () => {
  it('keeps commas that are inside a quoted attribute', () => {
    const attributes = parseAttributeList(
      'BANDWIDTH=2187200,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=50.000',
    );
    expect(attributes.CODECS).toBe('avc1.4d401f,mp4a.40.2');
    expect(attributes.BANDWIDTH).toBe('2187200');
    expect(attributes.RESOLUTION).toBe('1280x720');
    expect(attributes['FRAME-RATE']).toBe('50.000');
  });
});

describe('parseResolution', () => {
  it('parses WxH and normalises the separator', () => {
    expect(parseResolution('1920x1080')).toEqual({ width: 1920, height: 1080, resolution: '1920x1080' });
    expect(parseResolution('1280*720')).toEqual({ width: 1280, height: 720, resolution: '1280x720' });
  });

  it('rejects absent and malformed values', () => {
    expect(parseResolution(undefined)).toBeNull();
    expect(parseResolution('1080')).toBeNull();
    expect(parseResolution('0x0')).toBeNull();
  });
});

describe('formatBitrate', () => {
  it('uses Mbps above one megabit and kbps below', () => {
    expect(formatBitrate(6_764_800)).toBe('6.76 Mbps');
    expect(formatBitrate(12_000_000)).toBe('12.0 Mbps');
    expect(formatBitrate(435_200)).toBe('435 kbps');
    expect(formatBitrate(null)).toBeNull();
  });
});

describe('parseHlsMasterVariants', () => {
  it('sorts variants highest-to-lowest and keeps codecs intact', () => {
    // `Angel TV Chinese (720p)` as served by iptv-org.
    const playlist = master([
      { attrs: 'BANDWIDTH=435200,RESOLUTION=426x240', uri: '240.m3u8' },
      { attrs: 'BANDWIDTH=2187200,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"', uri: '720.m3u8' },
      { attrs: 'BANDWIDTH=1090400,RESOLUTION=900x360', uri: '360.m3u8' },
      { attrs: 'BANDWIDTH=1640400,RESOLUTION=854x480', uri: '480.m3u8' },
    ]);

    const parsed = parseHlsMasterVariants(playlist);

    expect(parsed.isMaster).toBe(true);
    expect(parsed.hasSeparateAudio).toBe(false);
    expect(parsed.variants.map((variant) => variant.height)).toEqual([720, 480, 360, 240]);
    expect(parsed.variants[0]?.codecs).toBe('avc1.4d401f,mp4a.40.2');
    expect(parsed.variants[0]?.label).toContain('720p');
    expect(parsed.variants[0]?.label).toContain('2.19 Mbps');
  });

  it('collapses identical duplicates (CCTV-9 lists 1080p three times)', () => {
    const playlist = master([
      { attrs: 'BANDWIDTH=1821600,RESOLUTION=854x480', uri: 'a.m3u8' },
      { attrs: 'BANDWIDTH=2657600,RESOLUTION=1280x720', uri: 'b.m3u8' },
      { attrs: 'BANDWIDTH=4716800,RESOLUTION=1920x1080', uri: 'c1.m3u8' },
      { attrs: 'BANDWIDTH=4716800,RESOLUTION=1920x1080', uri: 'c2.m3u8' },
      { attrs: 'BANDWIDTH=4716800,RESOLUTION=1920x1080', uri: 'c3.m3u8' },
    ]);

    const parsed = parseHlsMasterVariants(playlist);

    expect(parsed.variants).toHaveLength(3);
    expect(parsed.variants.map((variant) => variant.height)).toEqual([1080, 720, 480]);
    expect(parsed.variants.every((variant) => variant.duplicateResolution === false)).toBe(true);
  });

  it('flags one resolution served at two bitrates (CCTV-4 Europe)', () => {
    const playlist = master([
      { attrs: 'BANDWIDTH=692000,RESOLUTION=640x360', uri: 'a.m3u8' },
      { attrs: 'BANDWIDTH=1192000,RESOLUTION=960x540', uri: 'b.m3u8' },
      { attrs: 'BANDWIDTH=3192000,RESOLUTION=960x540', uri: 'c.m3u8' },
      { attrs: 'BANDWIDTH=5192000,RESOLUTION=1280x720', uri: 'd.m3u8' },
    ]);

    const parsed = parseHlsMasterVariants(playlist);

    const fiftyFourties = parsed.variants.filter((variant) => variant.resolution === '960x540');
    expect(fiftyFourties).toHaveLength(2);
    // The higher bitrate sorts first, and both must advertise the ambiguity.
    expect(fiftyFourties[0]?.bandwidth).toBe(3_192_000);
    expect(fiftyFourties.every((variant) => variant.duplicateResolution)).toBe(true);
    expect(parsed.variants.find((variant) => variant.resolution === '1280x720')?.duplicateResolution)
      .toBe(false);
  });

  it('uses the same average bandwidth as the recorder when both HLS attributes are present', () => {
    const playlist = master([
      { attrs: 'BANDWIDTH=1800000,AVERAGE-BANDWIDTH=1192300,RESOLUTION=960x540', uri: 'low.m3u8' },
      { attrs: 'BANDWIDTH=2200000,AVERAGE-BANDWIDTH=1206800,RESOLUTION=960x540', uri: 'high.m3u8' },
    ]);

    expect(parseHlsMasterVariants(playlist).variants.map((variant) => variant.bandwidth)).toEqual([
      1_206_800, 1_192_300,
    ]);
  });

  it('detects standalone audio renditions (BabyFirst)', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=6960000,RESOLUTION=1920x1080,AUDIO="aud"',
      '1080.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3220000,RESOLUTION=1280x720,AUDIO="aud"',
      '720.m3u8',
    ].join('\n');

    const parsed = parseHlsMasterVariants(playlist);

    expect(parsed.hasSeparateAudio).toBe(true);
    expect(parsed.variants).toHaveLength(2);
  });

  it('drops a resolution-less audio stub once real video variants exist (CGNTV)', () => {
    const playlist = master([
      { attrs: 'BANDWIDTH=211612', uri: 'audio.m3u8' },
      { attrs: 'BANDWIDTH=1195515,RESOLUTION=640x360', uri: '360.m3u8' },
      { attrs: 'BANDWIDTH=6766623,RESOLUTION=1920x1080', uri: '1080.m3u8' },
    ]);

    const parsed = parseHlsMasterVariants(playlist);

    expect(parsed.variants).toHaveLength(2);
    expect(parsed.variants.every((variant) => variant.resolution !== null)).toBe(true);
    // The 211 kbps stub must never be offered as the "lowest quality".
    expect(parsed.variants.some((variant) => variant.bandwidth === 211_612)).toBe(false);
  });

  it('counts a stream only if its declaration has a playlist URI', () => {
    const playlist = master([{ attrs: 'BANDWIDTH=3000000,RESOLUTION=1280x720', uri: 'video.m3u8' }]);
    const parsed = parseHlsMasterVariants(playlist + '\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360');
    expect(parsed.variants.map((variant) => variant.height)).toEqual([720]);
  });

  it('keeps video declared by CODECS without a resolution and excludes explicit audio-only entries', () => {
    const playlist = master([
      { attrs: 'BANDWIDTH=3000000,RESOLUTION=1280x720', uri: '720.m3u8' },
      { attrs: 'BANDWIDTH=1000000,CODECS="avc1.4d401e,mp4a.40.2"', uri: 'video.m3u8' },
      { attrs: 'BANDWIDTH=200000,CODECS="mp4a.40.2"', uri: 'audio.m3u8' },
    ]);
    expect(parseHlsMasterVariants(playlist).variants.map((variant) => variant.bandwidth)).toEqual([3_000_000, 1_000_000]);
  });

  it('reports a media playlist as non-master', () => {
    const media = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6.0,',
      'seg-1.ts',
      '#EXTINF:6.0,',
      'seg-2.ts',
    ].join('\n');

    expect(parseHlsMasterVariants(media)).toEqual({
      isMaster: false,
      hasSeparateAudio: false,
      variants: [],
    });
  });

  it('offers one choice when only frame rate differs but the recorder filter is identical', () => {
    const playlist = master([
      { attrs: 'BANDWIDTH=3000000,RESOLUTION=1280x720,FRAME-RATE=25', uri: '25.m3u8' },
      { attrs: 'BANDWIDTH=3000000,RESOLUTION=1280x720,FRAME-RATE=50', uri: '50.m3u8' },
    ]);
    const { variants } = parseHlsMasterVariants(playlist);
    expect(variants).toHaveLength(1);
    expect(variants[0]?.frameRate).toBeNull();
  });
});

describe('selectVariantForPolicy', () => {
  const variants = parseHlsMasterVariants(
    master([
      { attrs: 'BANDWIDTH=1090400,RESOLUTION=900x360', uri: '360.m3u8' },
      { attrs: 'BANDWIDTH=1640400,RESOLUTION=854x480', uri: '480.m3u8' },
      { attrs: 'BANDWIDTH=2657600,RESOLUTION=1280x720', uri: '720.m3u8' },
      { attrs: 'BANDWIDTH=4716800,RESOLUTION=1920x1080', uri: '1080.m3u8' },
    ]),
  ).variants;

  it('needs no filter for best / worst', () => {
    expect(selectVariantForPolicy(variants, 'best')).toBeNull();
    expect(selectVariantForPolicy(variants, 'worst')).toBeNull();
  });

  it('needs no filter when only one variant exists', () => {
    const single = parseHlsMasterVariants(
      master([{ attrs: 'BANDWIDTH=2657600,RESOLUTION=1280x720', uri: '720.m3u8' }]),
    ).variants;
    expect(selectVariantForPolicy(single, 'max_480p')).toBeNull();
  });

  it('picks the highest variant within each cap', () => {
    expect(selectVariantForPolicy(variants, 'max_1080p')).toBeNull();
    expect(selectVariantForPolicy(variants, 'max_720p')?.resolution).toBe('1280x720');
    expect(selectVariantForPolicy(variants, 'max_480p')?.resolution).toBe('854x480');
  });

  it('falls back to the smallest variant when everything exceeds the cap', () => {
    const highOnly = parseHlsMasterVariants(
      master([
        { attrs: 'BANDWIDTH=2657600,RESOLUTION=1280x720', uri: '720.m3u8' },
        { attrs: 'BANDWIDTH=4716800,RESOLUTION=1920x1080', uri: '1080.m3u8' },
      ]),
    ).variants;
    // Nothing is <= 480p, so the closest achievable match is the 720p variant.
    expect(selectVariantForPolicy(highOnly, 'max_480p')?.resolution).toBe('1280x720');
  });

  it('pins the bitrate when two variants share a resolution', () => {
    const sameResolution = parseHlsMasterVariants(
      master([
        { attrs: 'BANDWIDTH=1192000,RESOLUTION=960x540', uri: 'low.m3u8' },
        { attrs: 'BANDWIDTH=3192000,RESOLUTION=960x540', uri: 'high.m3u8' },
        { attrs: 'BANDWIDTH=5192000,RESOLUTION=1280x720', uri: '720.m3u8' },
      ]),
    ).variants;

    const chosen = selectVariantForPolicy(sameResolution, 'max_480p');
    // 720p is the only variant <= ... no: cap 480p excludes everything, so the
    // smallest variant wins — and it is ambiguous, so the bitrate is pinned too.
    expect(chosen?.resolution).toBe('960x540');
    expect(chosen?.bandwidth).toBe(1_192_000);
    expect(chosen?.matchBandwidth).toBe(true);
  });
});

describe('probeHlsVariants', () => {
  function response(body: string, contentType = 'application/vnd.apple.mpegurl') {
    return {
      status: 200,
      headers: { 'content-type': contentType },
      body: Buffer.from(body),
      finalUrl: 'https://example.com/live/master.m3u8',
      truncated: false,
    };
  }

  it('reports a multi-variant master', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      response(
        master([
          { attrs: 'BANDWIDTH=1090400,RESOLUTION=900x360', uri: '360.m3u8' },
          { attrs: 'BANDWIDTH=2657600,RESOLUTION=1280x720', uri: '720.m3u8' },
        ]),
      ),
    );

    const result = await probeHlsVariants(
      { url: 'https://example.com/live/master.m3u8', allowPrivate: false },
      fetchFn as never,
    );

    expect(result.kind).toBe('master');
    expect(result.variants).toHaveLength(2);
    expect(result.hasSeparateAudio).toBe(false);
  });

  it('reports a single-variant playlist as single', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      response(master([{ attrs: 'BANDWIDTH=2657600,RESOLUTION=1280x720', uri: '720.m3u8' }])),
    );

    const result = await probeHlsVariants(
      { url: 'https://example.com/live/master.m3u8', allowPrivate: false },
      fetchFn as never,
    );

    expect(result.kind).toBe('single');
  });

  it('returns a bounded, schema-valid list even if the source publishes more than 64 variants', async () => {
    const entries = Array.from({ length: 66 }, (_, index) => ({
      attrs: `BANDWIDTH=${(index + 1) * 100_000},RESOLUTION=1280x720`,
      uri: `variant-${index}.m3u8`,
    }));
    const fetchFn = vi.fn().mockResolvedValue(response(master(entries)));
    const result = await probeHlsVariants({ url: 'https://example.com/live/master.m3u8', allowPrivate: false }, fetchFn);
    expect(ProbeStreamResponseSchema.safeParse(result).success).toBe(true);
    expect(result.variants).toHaveLength(64);
    expect(result.variants[0]?.bandwidth).toBe(6_600_000);
  });

  it('reports a reachable non-HLS body as non_hls', async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'video/mp2t' },
      body: Buffer.from('\u0000\u0000binary'),
      // A `.m3u8` path would be treated as a playlist on the extension alone, so
      // the fixture uses a real segment URL.
      finalUrl: 'https://example.com/live/stream.ts',
      truncated: false,
    });

    const result = await probeHlsVariants(
      { url: 'https://example.com/live/stream.ts', allowPrivate: false },
      fetchFn as never,
    );

    expect(result).toEqual({ kind: 'non_hls', hasSeparateAudio: false, variants: [] });
  });

  it('degrades a transport failure to unreachable instead of throwing', async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error('ECONNRESET'));

    const result = await probeHlsVariants(
      { url: 'https://example.com/live/master.m3u8', allowPrivate: false },
      fetchFn as never,
    );

    expect(result.kind).toBe('unreachable');
    expect(result.reason).toBeTruthy();
  });

  it('does not offer variants from an incomplete response', async () => {
    const manifest = master([
      { attrs: 'BANDWIDTH=3000000,RESOLUTION=1280x720', uri: '720.m3u8' },
      { attrs: 'BANDWIDTH=1000000,RESOLUTION=640x360', uri: '360.m3u8' },
    ]);
    const fetchFn = vi.fn().mockResolvedValue({ ...response(manifest), truncated: true });
    const result = await probeHlsVariants({ url: 'https://example.com/live/master.m3u8', allowPrivate: false }, fetchFn);
    expect(result).toMatchObject({ kind: 'unreachable', variants: [] });
  });

  it('treats DNS failure as unavailable rather than a policy refusal', async () => {
    const url = 'https://example.com/live/master.m3u8';
    const fetchFn = vi.fn().mockRejectedValue(new SsrfError(url, 'DNS lookup failed', 'dns'));
    expect(await probeHlsVariants({ url, allowPrivate: false }, fetchFn)).toMatchObject({ kind: 'unreachable' });
  });

  it('keeps upstream request headers but leaves connection handling to the transport', async () => {
    const url = 'https://example.com/live/master.m3u8';
    const fetchFn = vi.fn().mockResolvedValue(response('#EXTM3U'));
    await probeHlsVariants({ url, allowPrivate: false, headers: { 'User-Agent': 'test-recorder', Connection: 'close' } }, fetchFn);
    expect(fetchFn).toHaveBeenCalledWith(url, expect.objectContaining({
      headers: { 'User-Agent': 'test-recorder' }, originBoundHeaders: true,
    }));
  });

  it('rethrows an SSRF refusal so it cannot hide behind "unreachable"', async () => {
    const fetchFn = vi.fn().mockRejectedValue(
      new SsrfError('http://127.0.0.1/a.m3u8', 'loopback 127.0.0.0/8'),
    );

    await expect(
      probeHlsVariants(
        { url: 'http://127.0.0.1/a.m3u8', allowPrivate: false },
        fetchFn as never,
      ),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it('treats a non-2xx answer as unreachable', async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      status: 503,
      headers: {},
      body: Buffer.alloc(0),
      finalUrl: 'https://example.com/live/master.m3u8',
      truncated: false,
    });

    const result = await probeHlsVariants(
      { url: 'https://example.com/live/master.m3u8', allowPrivate: false },
      fetchFn as never,
    );

    expect(result.kind).toBe('unreachable');
    expect(result.reason).toContain('503');
  });
});
