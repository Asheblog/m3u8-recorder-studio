import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isAllowedNavigation } from '../src/navigation.js';

describe('isAllowedNavigation', () => {
  const bundleDir = path.resolve('C:\\Apps\\StreamForge\\resources\\web-dist');
  const appIndexPath = path.join(bundleDir, 'index.html');

  it('allows the packaged index and its own assets', () => {
    const options = { appIndexPath };
    expect(isAllowedNavigation(pathToFileURL(appIndexPath).toString(), options)).toBe(true);
    expect(
      isAllowedNavigation(pathToFileURL(path.join(bundleDir, 'assets', 'index-abc.js')).toString(), options),
    ).toBe(true);
  });

  it('refuses to navigate to arbitrary local files', () => {
    const options = { appIndexPath };
    for (const target of [
      'file:///C:/Windows/System32/calc.exe',
      'file:///C:/Users/me/Downloads/payload.html',
      'file:///etc/passwd',
      'file:///C:/Apps/StreamForge/resources/web-dist-extra/index.html',
    ]) {
      expect(isAllowedNavigation(target, options), target).toBe(false);
    }
  });

  it('refuses remote pages in packaged mode', () => {
    expect(isAllowedNavigation('https://evil.example/', { appIndexPath })).toBe(false);
    expect(isAllowedNavigation('about:blank', { appIndexPath })).toBe(false);
  });

  it('allows only the configured dev-server origin in dev mode', () => {
    const options = { appIndexPath, devServerUrl: 'http://localhost:5173' };
    expect(isAllowedNavigation('http://localhost:5173/files', options)).toBe(true);
    expect(isAllowedNavigation('http://127.0.0.1:5173/', options)).toBe(false);
    expect(isAllowedNavigation('https://evil.example/', options)).toBe(false);
  });

  it('denies malformed targets', () => {
    expect(isAllowedNavigation('not a url', { appIndexPath })).toBe(false);
  });
});
