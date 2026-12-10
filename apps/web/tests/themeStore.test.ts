import { beforeEach, describe, expect, it } from 'vitest';

import {
  THEME_STORAGE_KEY,
  __resetThemeForTests,
  initTheme,
  resolveTheme,
  useThemeStore,
  watchSystemTheme,
} from '@/stores/themeStore';
import { stubMatchMedia } from './setup';

function currentThemeAttr(): string | null {
  return document.documentElement.getAttribute('data-theme');
}

describe('resolveTheme', () => {
  it('passes explicit modes through unchanged', () => {
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
  });

  it('follows the system preference in system mode', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
  });
});

describe('theme store', () => {
  beforeEach(() => {
    __resetThemeForTests('dark');
    window.localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
  });

  it('exposes the default dark mode', () => {
    const state = useThemeStore.getState();
    expect(state.mode).toBe('dark');
    expect(state.resolved).toBe('dark');
  });

  it('applies the resolved theme to <html data-theme>', () => {
    useThemeStore.getState().setMode('light');
    expect(currentThemeAttr()).toBe('light');
    expect(document.documentElement.style.colorScheme).toBe('light');

    useThemeStore.getState().setMode('dark');
    expect(currentThemeAttr()).toBe('dark');
    expect(document.documentElement.style.colorScheme).toBe('dark');
  });

  it('persists the chosen mode in localStorage', () => {
    useThemeStore.getState().setMode('system');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');
  });

  it('resolves system mode against the OS preference', () => {
    const matchMedia = stubMatchMedia(false);
    // The OS listener is installed by the app root; mirror that here.
    const unsubscribe = watchSystemTheme();
    try {
      useThemeStore.getState().setMode('system');
      expect(useThemeStore.getState().resolved).toBe('light');
      expect(currentThemeAttr()).toBe('light');

      matchMedia.setMatches(true);
      expect(useThemeStore.getState().resolved).toBe('dark');
      expect(currentThemeAttr()).toBe('dark');
    } finally {
      unsubscribe();
      matchMedia.restore();
    }
  });

  it('does not change the resolved theme when the OS changes in an explicit mode', () => {
    const matchMedia = stubMatchMedia(true);
    try {
      useThemeStore.getState().setMode('light');
      matchMedia.setMatches(true);

      const state = useThemeStore.getState();
      expect(state.mode).toBe('light');
      expect(state.resolved).toBe('light');
      // The OS value is still tracked so the popover can describe it.
      expect(state.systemPrefersDark).toBe(true);
    } finally {
      matchMedia.restore();
    }
  });

  it('toggle pins an explicit mode instead of leaving system selected', () => {
    const matchMedia = stubMatchMedia(true);
    try {
      useThemeStore.getState().setMode('system');
      expect(useThemeStore.getState().mode).toBe('system');

      useThemeStore.getState().toggle();
      const state = useThemeStore.getState();
      expect(state.mode).toBe('light');
      expect(state.resolved).toBe('light');
      expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    } finally {
      matchMedia.restore();
    }
  });

  it('initTheme re-derives from matchMedia rather than trusting the snapshot', () => {
    const matchMedia = stubMatchMedia(false);
    try {
      __resetThemeForTests('system');
      initTheme();
      expect(useThemeStore.getState().resolved).toBe('light');
      expect(currentThemeAttr()).toBe('light');
    } finally {
      matchMedia.restore();
    }
  });

  it('watchSystemTheme unsubscribes cleanly', () => {
    const matchMedia = stubMatchMedia(true);
    try {
      useThemeStore.getState().setMode('system');
      const unsubscribe = watchSystemTheme();

      matchMedia.setMatches(false);
      expect(useThemeStore.getState().resolved).toBe('light');

      unsubscribe();
      matchMedia.setMatches(true);
      // No further updates after unsubscribe.
      expect(useThemeStore.getState().resolved).toBe('light');
    } finally {
      matchMedia.restore();
    }
  });
});
