/**
 * Navigation policy for the main window.
 *
 * Electron-free on purpose so the rule can be unit-tested without a display
 * server. A renderer must never be able to navigate the shell to an arbitrary
 * `file://` path (e.g. a downloaded HTML payload) or to a foreign origin.
 *
 * - Packaged: only files inside the bundled `web-dist` directory may be loaded.
 * - Development: only the configured Vite dev-server origin may be loaded.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface NavigationPolicy {
  /** Absolute path of the packaged `web-dist/index.html`. */
  appIndexPath: string;
  /** Vite dev-server URL; when set, navigation is limited to its origin. */
  devServerUrl?: string;
}

export function isAllowedNavigation(target: string, policy: NavigationPolicy): boolean {
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return false;
  }

  if (policy.devServerUrl !== undefined) {
    let dev: URL;
    try {
      dev = new URL(policy.devServerUrl);
    } catch {
      return false;
    }
    return parsed.protocol === dev.protocol && parsed.host === dev.host;
  }

  if (parsed.protocol !== 'file:') return false;

  let targetPath: string;
  try {
    targetPath = path.resolve(fileURLToPath(parsed));
  } catch {
    return false;
  }

  const bundleDir = path.resolve(path.dirname(policy.appIndexPath));
  const relative = path.relative(bundleDir, targetPath);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false;

  // Windows paths are case-insensitive; `path.relative` already resolved the
  // canonical spelling, so the check above is sufficient on every platform.
  return true;
}
