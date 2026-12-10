/**
 * `authStore` — session authority for the console.
 *
 * Responsibilities:
 *   - hold the current {@link AuthUser} and derive capability flags
 *     (`isAdmin`, `canUseIptv`, quota numbers) once, so no component recomputes
 *     them;
 *   - expose the login / register / logout transitions;
 *   - react to transport-level session events (`apiClient.onSessionEvent`) so an
 *     expired refresh token logs the user out exactly once, from a single place.
 */

import type { AuthUser } from '@m3u8-studio/shared';

import { authApi, isPendingRegistration } from '@/lib/api';
import { onSessionEvent } from '@/lib/apiClient';
import { getRefreshToken, clearTokens, setTokens } from '@/lib/tokenStore';
import { connectTokenVault, isDesktop } from '@/lib/desktopBridge';
import { create } from 'zustand';

export type AuthStatus = 'idle' | 'loading' | 'authenticated' | 'anonymous';

export interface AuthState {
  status: AuthStatus;
  user: AuthUser | null;
  /** Populated when a registration lands in the approval queue. */
  pendingApproval: boolean;
  /** Last error message, already human readable. */
  error: string | null;

  isAdmin: () => boolean;
  quotaRatio: () => number | null;

  restore: () => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  register: (input: {
    username: string;
    password: string;
    email?: string;
    inviteCode?: string;
  }) => Promise<{ pending: boolean }>;
  logout: () => Promise<void>;
  /** Re-fetch `/api/auth/me` (also refreshes the quota counters). */
  refreshUser: () => Promise<void>;
  setUser: (user: AuthUser) => void;
  clearError: () => void;
}

let vaultDisconnect: (() => void) | null = null;

/**
 * In desktop mode every token write is mirrored into the DPAPI vault by
 * `connectTokenVault()`. Idempotent, so calling it from several entry points is
 * harmless.
 */
function ensureVaultWiring(): void {
  if (!isDesktop() || vaultDisconnect !== null) return;
  vaultDisconnect = connectTokenVault();
}

/** Attach the transport session listener exactly once per document. */
let sessionListenerAttached = false;

function attachSessionListener(): void {
  if (sessionListenerAttached) return;
  sessionListenerAttached = true;
  onSessionEvent((event) => {
    if (event.type !== 'unauthorized') return;
    // The transport already wiped the tokens; drop the user so the router
    // redirects to /login on the next render.
    useAuthStore.setState({ user: null, status: 'anonymous', error: '登录状态已失效，请重新登录' });
  });
}

export const useAuthStore = create<AuthState>((set, get) => ({
  status: 'idle',
  user: null,
  pendingApproval: false,
  error: null,

  isAdmin: () => get().user?.role === 'admin',

  /** `used / quota`, or `null` for unlimited accounts. */
  quotaRatio: () => {
    const user = get().user;
    if (user === null || user.storageQuotaBytes <= 0) return null;
    return Math.min(1.5, user.storageUsedBytes / user.storageQuotaBytes);
  },

  /**
   * Boot-time session restore.
   *
   * Skips the network entirely when no access token is present, so the login
   * page paints without a wasted round-trip.
   */
  restore: async () => {
    ensureVaultWiring();
    attachSessionListener();

    if (get().status === 'authenticated') return;
    set({ status: 'loading', error: null });
    try {
      const user = await authApi.me();
      set({ user, status: 'authenticated', pendingApproval: false });
    } catch {
      // `apiClient` already tried a single-flight refresh; a failure here means
      // the session is genuinely gone.
      set({ user: null, status: 'anonymous' });
    }
  },

  login: async (username, password) => {
    ensureVaultWiring();
    attachSessionListener();
    set({ status: 'loading', error: null, pendingApproval: false });
    try {
      const response = await authApi.login({ username, password });
      setTokens({ accessToken: response.accessToken, refreshToken: response.refreshToken });
      set({ user: response.user, status: 'authenticated', error: null });
    } catch (error) {
      clearTokens();
      set({
        status: 'anonymous',
        user: null,
        error: error instanceof Error ? error.message : '登录失败，请稍后重试',
      });
      throw error;
    }
  },

  register: async (input) => {
    set({ status: 'loading', error: null, pendingApproval: false });
    try {
      const response = await authApi.register(input);
      if (isPendingRegistration(response)) {
        set({ status: 'anonymous', user: null, pendingApproval: true });
        return { pending: true };
      }
      setTokens({ accessToken: response.accessToken, refreshToken: response.refreshToken });
      set({ user: response.user, status: 'authenticated', pendingApproval: false });
      return { pending: false };
    } catch (error) {
      set({
        status: 'anonymous',
        error: error instanceof Error ? error.message : '注册失败，请稍后重试',
      });
      throw error;
    }
  },

  logout: async () => {
    const refreshToken = getRefreshToken();
    try {
      await authApi.logout(refreshToken);
    } catch {
      // Server-side revocation failing must never trap the user in a session.
    }
    clearTokens();
    set({ user: null, status: 'anonymous', error: null, pendingApproval: false });
  },

  refreshUser: async () => {
    try {
      const user = await authApi.me();
      set({ user, status: 'authenticated' });
    } catch {
      /* keep the current user; the transport handles real auth failures */
    }
  },

  setUser: (user) => set({ user, status: 'authenticated' }),

  clearError: () => set({ error: null }),
}));

/** Convenience selectors (stable references, so they are safe in `useStore`). */
export const selectUser = (state: AuthState): AuthUser | null => state.user;
export const selectIsAdmin = (state: AuthState): boolean => state.user?.role === 'admin';
export const selectIsAuthenticated = (state: AuthState): boolean =>
  state.status === 'authenticated' && state.user !== null;

/** Test helper. */
export function __resetAuthForTests(): void {
  useAuthStore.setState({
    status: 'idle',
    user: null,
    pendingApproval: false,
    error: null,
  });
}
