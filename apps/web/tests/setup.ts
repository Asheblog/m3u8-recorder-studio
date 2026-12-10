/**
 * Vitest setup.
 *
 * Provides the tiny slice of browser API that jsdom does not implement but the
 * stores touch: `matchMedia` (theme store) and `queueMicrotask`/clipboard guards.
 */

import '@testing-library/jest-dom/vitest';
import { afterEach, vi } from 'vitest';

/** Minimal `matchMedia` stub whose `matches` can be flipped per test. */
export function stubMatchMedia(initialMatches: boolean): {
  setMatches: (matches: boolean) => void;
  restore: () => void;
} {
  let matches = initialMatches;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  const query = {
    get matches() {
      return matches;
    },
    media: '(prefers-color-scheme: dark)',
    onchange: null,
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.delete(listener);
    },
    addListener: (listener: (event: MediaQueryListEvent) => void) => listeners.add(listener),
    removeListener: (listener: (event: MediaQueryListEvent) => void) => listeners.delete(listener),
    dispatchEvent: () => true,
  };

  const original = window.matchMedia;
  window.matchMedia = ((_media: string) => query) as unknown as typeof window.matchMedia;

  return {
    setMatches(next: boolean) {
      matches = next;
      const event = { matches: next, media: query.media } as MediaQueryListEvent;
      for (const listener of listeners) listener(event);
    },
    restore() {
      window.matchMedia = original;
    },
  };
}

afterEach(() => {
  // jsdom keeps the DOM between files in the same worker; reset the attributes
  // the theme store owns so tests stay order-independent.
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.style.colorScheme = '';
  vi.restoreAllMocks();
});
