/**
 * Average-bitrate display (Plan A + Plan B) regression suite.
 *
 * Two properties are locked down here:
 *
 * 1. **The number is measured, never fetched.** Playback already downloads the
 *    segments, so the readout must come from those; the pure helpers are tested
 *    directly, including the guards that stop a broken manifest from claiming an
 *    absurd rate.
 * 2. **A stale figure is never presented as current.** An offline channel keeps
 *    its old row in SQLite, and the UI must not show it as if it were live.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { IptvChannel, IptvSource } from '@m3u8-studio/shared';

import { IptvPage } from '@/pages/IptvPage';
import { iptvApi, tasksApi } from '@/lib/api';
import {
  computeAverageBitrateKbps,
  HlsPlayer,
} from '@/components/iptv/HlsPlayer';
import { formatBitrateKbps } from '@/components/iptv/ChannelLogo';
import { __resetTokensForTests } from '@/lib/tokenStore';
import { __resetAuthForTests, useAuthStore } from '@/stores/authStore';
import { __resetUiForTests } from '@/stores/uiStore';
import { stubMatchMedia } from './setup';

const hlsMock = vi.hoisted(() => ({
  listeners: new Map<string, (event: string, data: unknown) => void>(),
}));

vi.mock('hls.js', () => ({
  default: class {
    static isSupported = () => true;
    static Events = {
      MANIFEST_PARSED: 'manifest', LEVEL_SWITCHED: 'level', FRAG_LOADED: 'fragment', ERROR: 'error',
    };
    levels = [{ bitrate: 2_400_000, height: 480 }, { bitrate: 6_500_000, height: 1080 }];
    currentLevel = -1;
    firstLevel = 0;
    on = (event: string, handler: (event: string, data: unknown) => void) => {
      hlsMock.listeners.set(event, handler);
    };
    loadSource = () => {};
    attachMedia = () => {};
    destroy = () => hlsMock.listeners.clear();
  },
}));

function emitHls(event: string, data?: unknown): void {
  act(() => hlsMock.listeners.get(event)?.(event, data));
}

function loadFragment(level: number, sn: number, bytes: number): void {
  emitHls('fragment', {
    frag: { level, sn, type: 'main', duration: 4 }, part: null, payload: new ArrayBuffer(bytes),
  });
}

const NOW = '2026-12-14T12:00:00.000Z';

const SOURCE: IptvSource = {
  id: 'source-bitrate',
  name: '码率测试订阅源',
  type: 'm3u',
  isEnabled: true,
  channelCount: 3,
  disabledChannelCount: 0,
  syncStatus: 'success',
  createdAt: NOW,
  updatedAt: NOW,
};

const ONLINE: IptvChannel = {
  id: 'ch-online',
  sourceId: SOURCE.id,
  externalId: 'online',
  name: 'CCTV-1 综合高清',
  url: 'https://example.com/live/online.m3u8',
  groupTitle: '央视',
  isEnabled: true,
  healthStatus: 'online',
  latencyMs: 142,
  bitrateKbps: 4850,
};

const OFFLINE: IptvChannel = {
  id: 'ch-offline',
  sourceId: SOURCE.id,
  externalId: 'offline',
  name: 'CCTV-5 体育频道',
  url: 'https://example.com/live/offline.m3u8',
  groupTitle: '央视',
  isEnabled: true,
  healthStatus: 'offline',
  latencyMs: null,
  // The DB keeps the last measured rate for reference; the row must not show it.
  bitrateKbps: 2400,
};

const UNVERIFIED: IptvChannel = {
  id: 'ch-unknown',
  sourceId: SOURCE.id,
  externalId: 'unknown',
  name: '地方台 未验源',
  url: 'https://example.com/live/unknown.m3u8',
  groupTitle: '地方',
  isEnabled: true,
  healthStatus: 'unknown',
  latencyMs: null,
  bitrateKbps: null,
};

const CHANNELS = [ONLINE, OFFLINE, UNVERIFIED];
const STREAM_URL = 'https://server.example/api/iptv/stream-proxy?channelId=ch-online&ticket=t';

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <IptvPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function stubBaseApi(): void {
  vi.spyOn(iptvApi, 'listSources').mockResolvedValue([SOURCE]);
  vi.spyOn(iptvApi, 'myAccess').mockResolvedValue({
    allowAllSources: true,
    sourceIds: [],
    speedLimitKbps: null,
  });
  vi.spyOn(iptvApi, 'listChannels').mockResolvedValue(CHANNELS);
  vi.spyOn(iptvApi, 'listChannelGroups').mockResolvedValue({
    groups: ['央视', '地方'],
    total: CHANNELS.length,
  });
  vi.spyOn(iptvApi, 'getHealthCheck').mockResolvedValue({ job: null });
  vi.spyOn(iptvApi, 'streamProxyUrl').mockResolvedValue(STREAM_URL);
  vi.spyOn(tasksApi, 'probeStream').mockResolvedValue({
    kind: 'single',
    hasSeparateAudio: false,
    variants: [],
  });
  vi.spyOn(iptvApi, 'reportChannelBitrate').mockImplementation(async (id, bitrateKbps) => ({
    ...ONLINE,
    id,
    bitrateKbps,
  }));
}

beforeEach(() => {
  hlsMock.listeners.clear();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  __resetTokensForTests();
  __resetAuthForTests();
  __resetUiForTests();
  useAuthStore.setState({
    status: 'authenticated',
    user: {
      id: 'user-admin',
      username: 'admin',
      role: 'admin',
      status: 'approved',
      groupId: null,
      groupName: null,
      storageUsedBytes: 0,
      storageQuotaBytes: 0,
      isActive: true,
      createdAt: NOW,
      updatedAt: NOW,
    },
  });
  stubMatchMedia(true);
  window.localStorage.removeItem('streamforge.iptv.viewMode');
  stubBaseApi();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

describe('computeAverageBitrateKbps', () => {
  it('sums both sides before dividing, so a short segment cannot skew the rate', () => {
    // 3 MB over 6 s and 0.5 MB over 1 s -> 3.5 MB / 7 s = 4000 kbps, not the
    // 5333 kbps a per-segment average would produce.
    expect(
      computeAverageBitrateKbps([
        { bytes: 3_000_000, duration: 6 },
        { bytes: 500_000, duration: 1 },
      ]),
    ).toBe(4000);
  });

  it('ignores stubs, zero durations and absurd live windows', () => {
    expect(computeAverageBitrateKbps([{ bytes: 200, duration: 6 }])).toBeNull();
    expect(computeAverageBitrateKbps([{ bytes: 3_000_000, duration: 0 }])).toBeNull();
    expect(computeAverageBitrateKbps([{ bytes: 3_000_000, duration: 7200 }])).toBeNull();
    expect(computeAverageBitrateKbps([{ bytes: Number.NaN, duration: 6 }])).toBeNull();
    expect(computeAverageBitrateKbps([])).toBeNull();
  });

  it('refuses a rate outside the plausible window', () => {
    // 10 bytes over an hour is noise, not a 0 kbps stream.
    expect(computeAverageBitrateKbps([{ bytes: 600, duration: 3600 }])).toBeNull();
  });
});

describe('HlsPlayer bitrate events', () => {
  it('uses the loaded samples of the playing level, not peak or prefetched levels', async () => {
    const onLiveBitrateChange = vi.fn();
    const onChannelBitrateDetected = vi.fn();
    render(<HlsPlayer src={STREAM_URL} title="测试频道" onLiveBitrateChange={onLiveBitrateChange}
      onChannelBitrateDetected={onChannelBitrateDetected} />);
    await waitFor(() => expect(hlsMock.listeners.has('fragment')).toBe(true));
    emitHls('manifest');
    expect(onChannelBitrateDetected).not.toHaveBeenCalled();
    emitHls('level', { level: 0 });
    expect(onLiveBitrateChange).toHaveBeenLastCalledWith(null);

    loadFragment(0, 1, 600_000);
    expect(onLiveBitrateChange).toHaveBeenLastCalledWith(1200);
    loadFragment(1, 2, 2_000_000);
    expect(onLiveBitrateChange).toHaveBeenLastCalledWith(1200);
    emitHls('level', { level: 1 });
    expect(onLiveBitrateChange).toHaveBeenLastCalledWith(4000);
    loadFragment(1, 3, 2_000_000);
    loadFragment(1, 4, 2_000_000);
    loadFragment(1, 5, 2_000_000);
    expect(onChannelBitrateDetected).toHaveBeenCalledTimes(1);
    expect(onChannelBitrateDetected).toHaveBeenCalledWith(4000);
  });
});

describe('formatBitrateKbps', () => {
  it('renders kbps in both the compact and the full form', () => {
    expect(formatBitrateKbps(4850)).toBe('4850 kbps');
    expect(formatBitrateKbps(4850, true)).toBe('4850kbps');
    expect(formatBitrateKbps(4850.4)).toBe('4850 kbps');
  });

  it('renders nothing when the rate is unknown', () => {
    expect(formatBitrateKbps(null)).toBeNull();
    expect(formatBitrateKbps(undefined)).toBeNull();
    expect(formatBitrateKbps(0)).toBeNull();
    expect(formatBitrateKbps(-1200)).toBeNull();
    expect(formatBitrateKbps(Number.NaN)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Channel browser rendering                                                  */
/* -------------------------------------------------------------------------- */

describe('channel bitrate in the browser', () => {
  it('shows the rate on the grid card next to the latency', async () => {
    renderPage();

    const browser = await screen.findByRole('region', { name: '频道列表' });
    const card = await within(browser).findByRole('button', { name: new RegExp(`^${ONLINE.name}`) });

    expect(card).toHaveTextContent('142ms');
    expect(card).toHaveTextContent('4850kbps');
    // The full figure stays reachable on hover.
    expect(within(card).getByTitle('平均码率 4850 kbps')).toBeInTheDocument();
  });

  it('never presents an offline channel\u2019s stale rate as current', async () => {
    renderPage();

    const browser = await screen.findByRole('region', { name: '频道列表' });
    const card = await within(browser).findByRole('button', { name: new RegExp(`^${OFFLINE.name}`) });

    expect(card).toHaveTextContent('不可用');
    expect(card).not.toHaveTextContent('2400');
  });

  it('adds no dangling separator when a channel has neither latency nor bitrate', async () => {
    renderPage();

    const browser = await screen.findByRole('region', { name: '频道列表' });
    const card = await within(browser).findByRole('button', { name: new RegExp(`^${UNVERIFIED.name}`) });

    expect(card).toHaveTextContent('地方');
    expect(card.textContent ?? '').not.toContain('·');
  });

  it('renders a dedicated 码率 column in the list view', async () => {
    renderPage();

    const browser = await screen.findByRole('region', { name: '频道列表' });
    fireEvent.click(within(browser).getByRole('button', { name: '列表视图' }));

    const header = await within(browser).findByText('码率');
    expect(header).toBeInTheDocument();

    const row = browser.querySelector(`[data-channel-row="${ONLINE.id}"]`);
    expect(row).not.toBeNull();
    expect(row).toHaveTextContent('4850 kbps');

    const offlineRow = browser.querySelector(`[data-channel-row="${OFFLINE.id}"]`);
    expect(offlineRow).toHaveTextContent('不可用');
    expect(offlineRow).not.toHaveTextContent('2400');
  });
});

/* -------------------------------------------------------------------------- */
/* Preview panel                                                              */
/* -------------------------------------------------------------------------- */

describe('preview bitrate', () => {
  it('shows the stored rate as a badge, labelled as a recorded figure', async () => {
    renderPage();

    const browser = await screen.findByRole('region', { name: '频道列表' });
    fireEvent.click(await within(browser).findByRole('button', { name: new RegExp(`^${ONLINE.name}`) }));

    const preview = await screen.findByRole('region', { name: '直播预览' });
    const badge = await within(preview).findByTitle('最近记录的平均码率');
    expect(badge).toHaveTextContent('4850 kbps');
  });

  it('shows no rate for an offline channel', async () => {
    renderPage();

    const browser = await screen.findByRole('region', { name: '频道列表' });
    fireEvent.click(await within(browser).findByRole('button', { name: new RegExp(`^${OFFLINE.name}`) }));

    const preview = await screen.findByRole('region', { name: '直播预览' });
    expect(within(preview).queryByTitle('最近记录的平均码率')).not.toBeInTheDocument();
    expect(within(preview).getByText('最近验证不可用')).toBeInTheDocument();
  });
});

/* -------------------------------------------------------------------------- */
/* Write-back                                                                 */
/* -------------------------------------------------------------------------- */

describe('bitrate write-back', () => {
  it('does not replace a known channel bitrate when the preview plays a lower rendition', async () => {
    renderPage();
    const browser = await screen.findByRole('region', { name: '频道列表' });
    const card = await within(browser).findByRole('button', { name: new RegExp(`^${ONLINE.name}`) });
    fireEvent.click(card);
    await waitFor(() => expect(hlsMock.listeners.has('fragment')).toBe(true));
    emitHls('manifest');
    emitHls('level', { level: 0 });
    loadFragment(0, 1, 600_000);
    loadFragment(0, 2, 600_000);
    loadFragment(0, 3, 600_000);

    expect(screen.getByTitle('当前播放实测平均码率')).toHaveTextContent('1200 kbps');
    expect(card).toHaveTextContent('4850kbps');
    expect(iptvApi.reportChannelBitrate).not.toHaveBeenCalled();
  });

  it('updates an unknown channel using the accepted value from the server', async () => {
    const report = vi.mocked(iptvApi.reportChannelBitrate);
    report.mockResolvedValueOnce({ ...UNVERIFIED, bitrateKbps: 3600 });
    renderPage();
    const browser = await screen.findByRole('region', { name: '频道列表' });
    const card = await within(browser).findByRole('button', { name: new RegExp(`^${UNVERIFIED.name}`) });
    fireEvent.click(card);
    await waitFor(() => expect(hlsMock.listeners.has('fragment')).toBe(true));
    emitHls('manifest');
    emitHls('level', { level: 0 });
    loadFragment(0, 1, 600_000);
    loadFragment(0, 2, 600_000);
    loadFragment(0, 3, 600_000);

    await waitFor(() => expect(report).toHaveBeenCalledWith(UNVERIFIED.id, 1200));
    await waitFor(() => expect(card).toHaveTextContent('3600kbps'));
    expect(report).toHaveBeenCalledTimes(1);
  });
});
