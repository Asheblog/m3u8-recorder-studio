import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { IptvHealthCheckJob, IptvSource } from '@m3u8-studio/shared';
import { afterEach, expect, it, vi } from 'vitest';

import { AdminIptvSourcesTab } from '@/components/admin/AdminIptvSourcesTab';
import { iptvAdminApi, iptvApi } from '@/lib/api';

const now = '2026-12-14T12:00:00.000Z';
const source: IptvSource = {
  id: 'source', name: '城市体育频道与本地新闻直播订阅源', type: 'm3u', isEnabled: true,
  channelCount: 2, disabledChannelCount: 0, createdAt: now, updatedAt: now,
};
const running: IptvHealthCheckJob = {
  id: 'sweep', sourceId: source.id, sourceName: source.name, status: 'running',
  excludeUnavailable: true, total: 2, checked: 0, online: 0, offline: 0, excluded: 0,
  startedAt: now, finishedAt: null, error: null,
};

function renderAdmin(job: IptvHealthCheckJob) {
  vi.spyOn(iptvApi, 'getHealthCheck').mockResolvedValue({ job });
  vi.spyOn(iptvAdminApi, 'list').mockResolvedValue([source]);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"iptvEnabled":true}', {
    headers: { 'content-type': 'application/json' },
  })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AdminIptvSourcesTab /></QueryClientProvider>);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('refreshes the source counts when the admin tab observes the sweep finish', async () => {
  renderAdmin(running);
  await screen.findByText(source.name, { selector: 'p[title]' });
  vi.mocked(iptvAdminApi.list).mockResolvedValue([{ ...source, channelCount: 1, disabledChannelCount: 1 }]);
  vi.mocked(iptvApi.getHealthCheck).mockResolvedValue({ job: {
    ...running, status: 'completed', checked: 2, online: 1, offline: 1, excluded: 1, finishedAt: now,
  } });

  expect(await screen.findByRole('button', { name: '恢复已排除的 1 个频道' }, { timeout: 2500 })).toBeEnabled();
  expect(screen.getByText('验证完成')).toBeInTheDocument();
});

it('lets the admin stop the sweep from the same tab', async () => {
  renderAdmin(running);
  vi.spyOn(iptvApi, 'cancelHealthCheck').mockResolvedValue({ ...running, status: 'cancelled', finishedAt: now });
  fireEvent.click(await screen.findByRole('button', { name: '停止验证' }));
  expect(await screen.findByText('验证已停止')).toBeInTheDocument();
});

it('shows the failure rather than silently removing the sweep', async () => {
  renderAdmin({ ...running, status: 'failed', finishedAt: now, error: '保存频道结果失败' });
  expect(await screen.findByText('验证失败')).toBeInTheDocument();
  expect(screen.getByText('保存频道结果失败')).toBeInTheDocument();
});
