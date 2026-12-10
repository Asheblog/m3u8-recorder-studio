/**
 * Player selection priority.
 *
 * The reviewed defect: `resolvePlayerExecutable` treated a leftover
 * `customPath` as "truthy ⇒ custom wins" (`if (preferred === 'custom' ||
 * customPath)`), and `main.ts` always forwarded `config.settings.playerPath`.
 * A user who once picked a custom executable and then switched to
 * PotPlayer/mpv/VLC kept launching the old custom binary.
 *
 * `planPlayerResolution` is pure, so the priority rules are asserted directly;
 * `resolvePlayerExecutable` is then checked for the same rule.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  planPlayerResolution,
  resolvePlayerExecutable,
  PlayerLaunchError,
} from '../src/player.js';

/** A real, existing, non-blocked executable *file* (never spawned). */
let tmpDir: string;
let staleExecutable: string;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'streamforge-player-'));
  staleExecutable = path.join(tmpDir, process.platform === 'win32' ? 'stale-custom.exe' : 'stale-custom');
  writeFileSync(staleExecutable, 'not really an executable');
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('planPlayerResolution — playerPath is custom-only', () => {
  it('ignores a residual custom path for mpv', () => {
    const plan = planPlayerResolution('mpv', staleExecutable);
    expect(plan).toEqual({ kind: 'mpv', source: 'detected', customPath: null });
  });

  it('ignores a residual custom path for potplayer and vlc', () => {
    expect(planPlayerResolution('potplayer', staleExecutable)).toEqual({
      kind: 'potplayer',
      source: 'detected',
      customPath: null,
    });
    expect(planPlayerResolution('vlc', staleExecutable)).toEqual({
      kind: 'vlc',
      source: 'detected',
      customPath: null,
    });
  });

  it('uses the path when the user really selected a custom player', () => {
    expect(planPlayerResolution('custom', staleExecutable)).toEqual({
      kind: 'custom',
      source: 'custom',
      customPath: staleExecutable,
    });
  });

  it('refuses an empty custom path instead of guessing another player', () => {
    expect(() => planPlayerResolution('custom', null)).toThrow(PlayerLaunchError);
    expect(() => planPlayerResolution('custom', '   ')).toThrow(/no custom player/i);
  });

  it('honours a path when no kind is supplied at all', () => {
    expect(planPlayerResolution(null, staleExecutable)).toEqual({
      kind: 'custom',
      source: 'custom',
      customPath: staleExecutable,
    });
    expect(planPlayerResolution(undefined, `  ${staleExecutable}  `).kind).toBe('custom');
  });

  it('defaults to PotPlayer when neither kind nor path is supplied', () => {
    expect(planPlayerResolution(null, null)).toEqual({
      kind: 'potplayer',
      source: 'detected',
      customPath: null,
    });
    expect(planPlayerResolution(undefined, '  ').kind).toBe('potplayer');
  });
});

describe('resolvePlayerExecutable — stale custom path never wins', () => {
  it('does not return the residual custom path for mpv', async () => {
    // mpv may or may not be installed on the test machine: either a real mpv is
    // resolved, or the launch fails with "MPV was not found". What must never
    // happen is a fallback to the stale custom executable.
    const outcome = await resolvePlayerExecutable('mpv', staleExecutable).then(
      (value) => ({ resolved: value as string | null, error: null as string | null }),
      (error: Error) => ({ resolved: null, error: error.message }),
    );

    expect(outcome.resolved).not.toBe(staleExecutable);
    if (outcome.resolved !== null) {
      expect(path.basename(outcome.resolved).toLowerCase()).toContain('mpv');
    } else {
      expect(outcome.error).toMatch(/MPV was not found/);
      // The error must name the requested player, never the custom one.
      expect(outcome.error).not.toMatch(/custom player is configured/i);
    }
  });

  it('returns the explicit custom executable when the kind is custom', async () => {
    await expect(resolvePlayerExecutable('custom', staleExecutable)).resolves.toBe(staleExecutable);
  });

  it('rejects a custom executable that is a shell interpreter', async () => {
    const blocked = path.join(tmpDir, process.platform === 'win32' ? 'cmd.exe' : 'bash');
    writeFileSync(blocked, 'x');
    await expect(resolvePlayerExecutable('custom', blocked)).rejects.toThrow(PlayerLaunchError);
  });
});

/* -------------------------------------------------------------------------- */
/* Source-level guard                                                         */
/* -------------------------------------------------------------------------- */

describe('player.ts selection invariants', () => {
  const source = readFileSync(path.join(__dirname, '..', 'src', 'player.ts'), 'utf8');

  it('routes every launch through planPlayerResolution', () => {
    expect(source).toMatch(/export function planPlayerResolution\(/);
    expect(source).toMatch(/const plan = planPlayerResolution\(kind, customPath\)/);
  });

  it('never falls back to a custom path just because one is present', () => {
    // The old bug: `preferred === 'custom' || customPath`.
    expect(source).not.toMatch(/'custom'\s*\|\|\s*customPath/);
  });

  it('main.ts drops playerPath for named players', () => {
    const main = readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toMatch(/playerKind === 'custom' \?/);
  });
});
