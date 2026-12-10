/**
 * Smoke test: the whole app tree must mount, render the login screen for an
 * anonymous session, and survive the desktop-vs-web branch without a bridge.
 *
 * This is deliberately shallow (no routing interactions) — its job is to catch
 * render-time crashes and accidental `window.streamForgeDesktop` dereferences,
 * which a pure-logic suite cannot see.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

import { App } from '@/App';
import { __resetTokensForTests } from '@/lib/tokenStore';
import { __resetAuthForTests } from '@/stores/authStore';
import { __resetUiForTests } from '@/stores/uiStore';
import { __resetTerminalForTests } from '@/stores/terminalStore';
import { __resetRuntimeForTests } from '@/lib/runtimeConfig';
import { __resetDesktopBridgeForTests } from '@/lib/desktopBridge';
import { __clearAnsiCache } from '@/lib/ansiParser';
import { stubMatchMedia } from './setup';

describe('App smoke test', () => {
  let matchMedia: ReturnType<typeof stubMatchMedia>;

  beforeEach(() => {
    matchMedia = stubMatchMedia(true);
    __resetTokensForTests();
    __resetAuthForTests();
    __resetUiForTests();
    __resetTerminalForTests();
    __resetRuntimeForTests();
    __resetDesktopBridgeForTests();
    __clearAnsiCache();

    // `/api/auth/me` is the only call an anonymous boot can make.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'unauthorized' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    window.history.pushState({}, '', '/');
  });

  afterEach(() => {
    matchMedia.restore();
    vi.unstubAllGlobals();
  });

  it('renders without a desktop bridge and lands on the login screen', async () => {
    render(<App />);

    await waitFor(
      () => {
        expect(screen.getByRole('heading', { name: '登录控制台' })).toBeInTheDocument();
      },
      { timeout: 5000 },
    );

    // Both auth modes are reachable from the same card.
    expect(screen.getByRole('button', { name: /立即注册/ })).toBeInTheDocument();
    // The 3-state theme control is present on the auth screen.
    expect(screen.getByRole('group', { name: '主题切换' })).toBeInTheDocument();
  });

  it('uses the same-origin configuration when no desktop bridge exists', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByRole('heading', { name: '登录控制台' })).toBeInTheDocument());

    const { getRuntimeServer } = await import('@/lib/runtimeConfig');
    expect(getRuntimeServer().baseUrl).toBe('');
    expect(getRuntimeServer().id).toBeNull();
  });

  it('renders the deep identity panel copy for the login route', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByRole('heading', { name: '登录控制台' })).toBeInTheDocument());

    // Two headings: the brand statement (desktop-only panel) and the card.
    expect(screen.getByText('StreamForge Studio', { selector: 'span' })).toBeInTheDocument();
  });
});
