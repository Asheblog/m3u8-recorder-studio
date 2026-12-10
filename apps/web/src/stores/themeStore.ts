/**
 * `themeStore` — StreamForge's 3-state theme authority.
 *
 * The user picks `light | dark | system`; `system` follows
 * `prefers-color-scheme` live. Whatever is picked, the *resolved* theme is what
 * lands on `<html data-theme>` so `tokens.css` can flip every colour with zero
 * React re-renders of the component tree.
 *
 * The initial value is applied by the inline anti-flash script in `index.html`
 * before first paint; this store simply adopts whatever that script decided so
 * the two can never disagree.
 */

import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

/** Must match the key used by the inline script in `index.html`. */
export const THEME_STORAGE_KEY = 'streamforge.theme';

const DARK_QUERY = '(prefers-color-scheme: dark)';

function readStoredMode(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    /* storage unavailable */
  }
  return 'dark';
}

function writeStoredMode(mode: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    /* storage unavailable — the in-memory store still works */
  }
}

function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  try {
    return window.matchMedia(DARK_QUERY).matches;
  } catch {
    return true;
  }
}

/** Pure resolver — exported for tests and for the inline-script parity check. */
export function resolveTheme(mode: ThemeMode, prefersDark: boolean = systemPrefersDark()): ResolvedTheme {
  if (mode === 'system') return prefersDark ? 'dark' : 'light';
  return mode;
}

function applyToDocument(resolved: ResolvedTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (root.getAttribute('data-theme') !== resolved) {
    root.setAttribute('data-theme', resolved);
  }
  // Keeps native form controls / scrollbars in the right shade.
  root.style.colorScheme = resolved;

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta !== null) {
    meta.setAttribute('content', resolved === 'dark' ? '#080b10' : '#f4f6fb');
  }
}

/* -------------------------------------------------------------------------- */
/* Store                                                                      */
/* -------------------------------------------------------------------------- */

export interface ThemeState {
  /** What the user chose. */
  mode: ThemeMode;
  /** What is actually rendered (`mode` with `system` resolved). */
  resolved: ResolvedTheme;
  /** `true` when the OS currently asks for dark, regardless of `mode`. */
  systemPrefersDark: boolean;

  setMode: (mode: ThemeMode) => void;
  /** Flip dark ⇄ light; a `system` mode is frozen to its current resolution. */
  toggle: () => void;
  /** Adopt the current `prefers-color-scheme` value (used by the media listener). */
  syncSystem: (prefersDark: boolean) => void;
}

const initialMode = readStoredMode();
const initialPrefersDark = systemPrefersDark();

export const useThemeStore = create<ThemeState>((set, get) => ({
  mode: initialMode,
  resolved: resolveTheme(initialMode, initialPrefersDark),
  systemPrefersDark: initialPrefersDark,

  setMode: (mode) => {
    const prefersDark = systemPrefersDark();
    const resolved = resolveTheme(mode, prefersDark);
    writeStoredMode(mode);
    applyToDocument(resolved);
    set({ mode, resolved, systemPrefersDark: prefersDark });
  },

  toggle: () => {
    const { resolved } = get();
    // Toggling from `system` pins an explicit choice — that is what users
    // expect from a physical switch, and it keeps the pill's state honest.
    get().setMode(resolved === 'dark' ? 'light' : 'dark');
  },

  syncSystem: (prefersDark) => {
    const { mode, resolved } = get();
    const nextResolved = resolveTheme(mode, prefersDark);
    if (mode !== 'system') {
      // Still track the OS value so the settings popover can label it.
      if (resolved !== nextResolved || get().systemPrefersDark !== prefersDark) {
        set({ systemPrefersDark: prefersDark });
      }
      return;
    }
    applyToDocument(nextResolved);
    set({ resolved: nextResolved, systemPrefersDark: prefersDark });
  },
}));

/** Apply the store's current value to the document (called once at boot). */
export function initTheme(): void {
  const { mode, resolved } = useThemeStore.getState();
  // Re-derive instead of trusting the snapshot: `index.html` may have run with
  // a different media state (e.g. a desktop window moved between monitors).
  const prefersDark = systemPrefersDark();
  const nextResolved = resolveTheme(mode, prefersDark);
  applyToDocument(nextResolved);
  if (nextResolved !== resolved || prefersDark !== useThemeStore.getState().systemPrefersDark) {
    useThemeStore.setState({ resolved: nextResolved, systemPrefersDark: prefersDark });
  }
}

/**
 * Subscribe to OS theme changes. Returns a cleanup function.
 *
 * `MediaQueryList.addEventListener` is the modern API; the `addListener`
 * fallback keeps older Electron/Chromium shells working.
 */
export function watchSystemTheme(): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => undefined;
  }
  let query: MediaQueryList;
  try {
    query = window.matchMedia(DARK_QUERY);
  } catch {
    return () => undefined;
  }

  const handler = (event: MediaQueryListEvent | MediaQueryList): void => {
    useThemeStore.getState().syncSystem(event.matches);
  };

  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', handler);
    return () => query.removeEventListener('change', handler);
  }
  // Legacy fallback (Safari < 14, old Chromium).
  const legacy = query as MediaQueryList & {
    addListener?: (cb: (e: MediaQueryListEvent) => void) => void;
    removeListener?: (cb: (e: MediaQueryListEvent) => void) => void;
  };
  legacy.addListener?.(handler);
  return () => legacy.removeListener?.(handler);
}

/** Test helper: reset to a known state without touching `document`. */
export function __resetThemeForTests(mode: ThemeMode = 'dark'): void {
  const resolved = resolveTheme(mode, true);
  useThemeStore.setState({ mode, resolved, systemPrefersDark: true });
}
