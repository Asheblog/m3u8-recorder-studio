/**
 * `IptvPage` regression suite for the desktop workspace redesign.
 *
 * The bug this locks down: every subscription-source row used to render five
 * inline icon buttons (verify / restore / sync / edit / delete). They reserved
 * layout width even while `opacity-0`, so inside the 224px source column the
 * source name collapsed to one character. These tests assert the row now
 * exposes at most one action trigger, that everything else lives in a menu, and
 * that the preview stage only mounts on demand.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { IptvChannel, IptvSource } from '@m3u8-studio/shared';

import { IptvPage } from '@/pages/IptvPage';
import { iptvApi, tasksApi } from '@/lib/api';
import { __resetTokensForTests } from '@/lib/tokenStore';
import { __resetAuthForTests, useAuthStore } from '@/stores/authStore';
import { __resetUiForTests } from '@/stores/uiStore';
import { stubMatchMedia } from './setup';

const NOW = '2026-12-14T12:00:00.000Z';

const SOURCE_A: IptvSource = {
  id: 'source-a',
  name: '城市体育频道与本地新闻直播订阅源',
  type: 'm3u',
  isEnabled: true,
  channelCount: 128,
  disabledChannelCount: 3,
  syncStatus: 'success',
  createdAt: NOW,
  updatedAt: NOW,
};

const SOURCE_B: IptvSource = {
  id: 'source-b',
  name: 'CCTV 央视频道与港澳台综合频道',
  type: 'xtream',
  isEnabled: true,
  channelCount: 64,
  disabledChannelCount: 0,
  syncStatus: 'success',
  createdAt: NOW,
  updatedAt: NOW,
};

const CHANNELS: IptvChannel[] = [
  {
    id: 'ch-1',
    sourceId: SOURCE_A.id,
    externalId: 'cctv1',
    name: 'CCTV-1 综合频道',
    url: 'https://example.com/live/cctv1.m3u8',
    groupTitle: '央视',
    isEnabled: true,
    healthStatus: 'online',
    latencyMs: 142,
  },
  {
    id: 'ch-2',
    sourceId: SOURCE_A.id,
    externalId: 'cctv5',
    name: 'CCTV-5 体育频道',
    url: 'https://example.com/live/cctv5.m3u8',
    groupTitle: '央视',
    isEnabled: true,
    healthStatus: 'offline',
    latencyMs: null,
  },
];

const STREAM_URL = 'https://server.example/api/iptv/stream-proxy?channelId=ch-1&ticket=t';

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

/** Every network read the page performs on first paint. */
function stubBaseApi(): void {
  vi.spyOn(iptvApi, 'listSources').mockResolvedValue([SOURCE_A, SOURCE_B]);
  vi.spyOn(iptvApi, 'myAccess').mockResolvedValue({ allowAllSources: true, sourceIds: [], speedLimitKbps: null });
  vi.spyOn(iptvApi, 'listChannels').mockResolvedValue(CHANNELS);
  vi.spyOn(iptvApi, 'listChannelGroups').mockResolvedValue({ groups: ['央视', '卫视'], total: CHANNELS.length });
  vi.spyOn(iptvApi, 'getHealthCheck').mockResolvedValue({ job: null });
  vi.spyOn(iptvApi, 'streamProxyUrl').mockResolvedValue(STREAM_URL);
  // Fixtures are single-bitrate channels, so the quality probe must answer
  // "nothing to choose" — that keeps recording immediate (and offline in tests).
  vi.spyOn(tasksApi, 'probeStream').mockResolvedValue({
    kind: 'single',
    hasSeparateAudio: false,
    variants: [],
  });
}

/** The desktop rail only: the narrow-window pill strip repeats the same names. */
async function findRail() {
  const rail = await screen.findByRole('complementary', { name: 'IPTV 订阅源' });
  return within(rail);
}

beforeEach(() => {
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

describe('IptvPage desktop workspace', () => {
  it('keeps source rows readable: one menu trigger instead of five inline buttons', async () => {
    renderPage();

    const rail = await findRail();
    const sourceButton = await rail.findByRole('button', { name: new RegExp(`^${SOURCE_A.name}`) });
    expect(sourceButton).toHaveTextContent('128 频道');
    expect(sourceButton).toHaveTextContent('排除 3');

    // Exactly one per-row action trigger; the old inline buttons are gone.
    expect(rail.getAllByRole('button', { name: /^管理订阅源/ })).toHaveLength(2);
    expect(rail.queryByRole('button', { name: /验证 .* 的频道可用性/ })).not.toBeInTheDocument();
    expect(rail.queryByRole('button', { name: /重新同步订阅源/ })).not.toBeInTheDocument();
    expect(rail.queryByRole('button', { name: '编辑订阅源' })).not.toBeInTheDocument();
    expect(rail.queryByRole('button', { name: '删除订阅源' })).not.toBeInTheDocument();
  });

  it('opens the source action menu and restores excluded channels from it', async () => {
    const restore = vi
      .spyOn(iptvApi, 'restoreSourceChannels')
      .mockResolvedValue({ restored: 3, source: { ...SOURCE_A, disabledChannelCount: 0 } });

    renderPage();

    const rail = await findRail();
    fireEvent.click(await rail.findByRole('button', { name: `管理订阅源 ${SOURCE_A.name}` }));

    const menu = await screen.findByRole('menu', { name: `订阅源操作 · ${SOURCE_A.name}` });
    expect(within(menu).getByRole('menuitem', { name: '验证频道可用性' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: '重新同步频道' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: '编辑订阅源' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: '删除订阅源' })).toBeInTheDocument();

    fireEvent.click(within(menu).getByRole('menuitem', { name: /恢复已排除频道/ }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith(SOURCE_A.id));
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
  });

  it('opens the same menu on right-click (Windows habit)', async () => {
    renderPage();

    const rail = await findRail();
    fireEvent.contextMenu(await rail.findByRole('button', { name: new RegExp(`^${SOURCE_B.name}`) }));

    const menu = await screen.findByRole('menu', { name: `订阅源操作 · ${SOURCE_B.name}` });
    expect(within(menu).getByRole('menuitem', { name: '验证频道可用性' })).toBeInTheDocument();
    // Source B excluded nothing, so the restore entry must be absent.
    expect(within(menu).queryByRole('menuitem', { name: /恢复已排除频道/ })).not.toBeInTheDocument();
  });

  it('shows the scoped source strip with quick actions once a source is selected', async () => {
    renderPage();

    const rail = await findRail();
    fireEvent.click(await rail.findByRole('button', { name: new RegExp(`^${SOURCE_A.name}`) }));

    const strip = await screen.findByRole('region', { name: '频道列表' });
    expect(within(strip).getByRole('button', { name: '验源' })).toBeInTheDocument();
    expect(within(strip).getByRole('button', { name: '同步' })).toBeInTheDocument();
    expect(within(strip).getByRole('button', { name: '恢复 3' })).toBeInTheDocument();
    expect(within(strip).getByRole('button', { name: '编辑当前订阅源' })).toBeInTheDocument();
    expect(within(strip).getByRole('button', { name: '删除当前订阅源' })).toBeInTheDocument();
  });

  it('mounts the preview stage only after a channel is chosen, and closes on demand', async () => {
    renderPage();

    const browser = await screen.findByRole('region', { name: '频道列表' });
    await within(browser).findByRole('button', { name: new RegExp(`^${CHANNELS[0]!.name}`) });
    expect(screen.queryByRole('region', { name: '直播预览' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '关闭预览' })).not.toBeInTheDocument();

    fireEvent.click(within(browser).getByRole('button', { name: new RegExp(`^${CHANNELS[0]!.name}`) }));

    const preview = await screen.findByRole('region', { name: '直播预览' });
    expect(within(preview).getByRole('button', { name: '录制此频道' })).toBeInTheDocument();
    expect(within(preview).getByRole('button', { name: '定时录制' })).toBeInTheDocument();
    expect(within(preview).getByRole('button', { name: '复制频道地址' })).toBeInTheDocument();

    fireEvent.click(within(preview).getByRole('button', { name: '关闭预览' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: '直播预览' })).not.toBeInTheDocument());
  });

  it('switches to the list view, remembers it, and records from the selection bar', async () => {
    const record = vi.spyOn(iptvApi, 'recordChannels').mockResolvedValue([
      { id: 'task-1', url: CHANNELS[0]!.url, title: CHANNELS[0]!.name, status: 'queued' } as never,
    ]);

    renderPage();

    const browser = await screen.findByRole('region', { name: '频道列表' });
    fireEvent.click(within(browser).getByRole('button', { name: '列表视图' }));

    await waitFor(() => expect(window.localStorage.getItem('streamforge.iptv.viewMode')).toBe('list'));
    expect(within(browser).getByRole('button', { name: '列表视图' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(within(browser).getByRole('checkbox', { name: `选择 ${CHANNELS[0]!.name}` }));

    expect(await within(browser).findByText('已选 1')).toBeInTheDocument();
    fireEvent.click(within(browser).getByRole('button', { name: '加入录制队列' }));

    await waitFor(() => expect(record).toHaveBeenCalledWith([CHANNELS[0]!.id]));
  });

  it('blocks another record action while a selected channel is being probed', async () => {
    const probe = vi.mocked(tasksApi.probeStream);
    probe.mockReturnValue(new Promise(() => undefined));
    renderPage();

    const browser = await screen.findByRole('region', { name: '频道列表' });
    fireEvent.click(within(browser).getByRole('button', { name: '列表视图' }));
    fireEvent.click(await within(browser).findByRole('checkbox', { name: '选择 ' + CHANNELS[0]!.name }));
    const record = within(browser).getByRole('button', { name: '加入录制队列' });
    fireEvent.click(record);

    expect(probe).toHaveBeenCalledWith({ channelId: CHANNELS[0]!.id });
    expect(record).toBeDisabled();
  });
});
