/**
 * Token persistence.
 *
 * Two modes, selected once during bootstrap:
 *
 * - `local` (browser): the session lives in `localStorage` so a reload does not
 *   force a re-login.
 * - `memory` (Electron desktop): **nothing** is written to `localStorage`,
 *   `sessionStorage` or IndexedDB. The authoritative copy is the main process'
 *   DPAPI/Keychain vault, and the renderer merely mirrors it in memory.
 *   `desktopBridge` subscribes via {@link onTokensPersist} and pushes every
 *   update through `saveTokens()`.
 */

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
}

export type TokenPersistence = 'local' | 'memory';

const ACCESS_KEY = 'streamforge.auth.access';
const REFRESH_KEY = 'streamforge.auth.refresh';

type PersistListener = (tokens: SessionTokens | null) => void;

const persistListeners = new Set<PersistListener>();

let mode: TokenPersistence = 'local';
let memoryTokens: SessionTokens | null = null;
let hydrated = false;

/** Safe wrapper: `localStorage` throws in some privacy modes / sandboxed frames. */
function readStorage(key: string): string | null {
  if (mode === 'memory') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  if (mode === 'memory') return;
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable — keep the in-memory copy only */
  }
}

function hydrate(): void {
  if (hydrated) return;
  hydrated = true;
  const accessToken = readStorage(ACCESS_KEY);
  const refreshToken = readStorage(REFRESH_KEY);
  if (accessToken !== null && accessToken !== '' && refreshToken !== null && refreshToken !== '') {
    memoryTokens = { accessToken, refreshToken };
  }
}

/**
 * Choose the persistence backend. Called once by the bootstrap sequence.
 *
 * Switching to `memory` also purges anything a previous browser session may
 * have left in `localStorage`, so a desktop install can never inherit a plain
 * text token from an earlier web deployment on the same origin.
 */
export function setTokenPersistence(next: TokenPersistence): void {
  if (next === mode) return;
  hydrate();
  const carried = memoryTokens;
  mode = next;
  if (next === 'memory') {
    try {
      window.localStorage.removeItem(ACCESS_KEY);
      window.localStorage.removeItem(REFRESH_KEY);
    } catch {
      /* ignore */
    }
  }
  // Re-apply whatever was already in memory so an early refresh cannot be lost.
  if (carried !== null) setTokens(carried);
}

export function getTokenPersistence(): TokenPersistence {
  return mode;
}

export function getTokens(): SessionTokens | null {
  hydrate();
  return memoryTokens;
}

export function getAccessToken(): string | null {
  return getTokens()?.accessToken ?? null;
}

export function getRefreshToken(): string | null {
  return getTokens()?.refreshToken ?? null;
}

/**
 * Replace the stored session. Passing `null` clears it.
 *
 * Listeners are notified *after* the in-memory copy is updated, so a listener
 * that reads {@link getTokens} observes the new value.
 */
export function setTokens(tokens: SessionTokens | null): void {
  hydrate();
  memoryTokens =
    tokens === null ? null : { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };

  writeStorage(ACCESS_KEY, memoryTokens?.accessToken ?? null);
  writeStorage(REFRESH_KEY, memoryTokens?.refreshToken ?? null);

  for (const listener of Array.from(persistListeners)) {
    try {
      listener(memoryTokens);
    } catch {
      /* ignore listener failures */
    }
  }
}

export function clearTokens(): void {
  setTokens(null);
}

/** Mirror token writes elsewhere (desktop DPAPI vault). Returns unsubscribe. */
export function onTokensPersist(listener: PersistListener): () => void {
  persistListeners.add(listener);
  return () => {
    persistListeners.delete(listener);
  };
}

/** Test helper. */
export function __resetTokensForTests(): void {
  mode = 'local';
  memoryTokens = null;
  hydrated = true;
  try {
    window.localStorage.removeItem(ACCESS_KEY);
    window.localStorage.removeItem(REFRESH_KEY);
  } catch {
    /* ignore */
  }
  persistListeners.clear();
}
