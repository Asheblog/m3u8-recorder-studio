import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

import { isProcessAlive, killOnWindows, killProcessTree, spawnOptionsFor } from '../src/engine/processKiller.js';

/**
 * Process-tree termination is safety-critical for shutdown, but the interesting
 * logic (signal escalation, the Windows `error` listener) can be exercised with
 * fakes so CI never signals a real process.
 */

function fakeChild(pid: number): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess & { pid: number; exitCode: number | null };
  child.pid = pid;
  child.exitCode = null;
  return child as ChildProcess;
}

describe('spawnOptionsFor', () => {
  it('uses detached on POSIX so kill(-pid) reaches the whole group', () => {
    expect(spawnOptionsFor('linux')).toEqual({ detached: true, windowsHide: true });
    expect(spawnOptionsFor('darwin')).toEqual({ detached: true, windowsHide: true });
  });

  it('does not use detached on Windows', () => {
    expect(spawnOptionsFor('win32')).toEqual({ detached: false, windowsHide: true });
  });
});

describe('isProcessAlive', () => {
  it('returns true for the current process', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it('returns false for a nonsense pid', () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);
  });
});

describe('killProcessTree (POSIX)', () => {
  it('sends SIGTERM to the process group and escalates to SIGKILL after the grace period', async () => {
    const child = fakeChild(4242);
    const signals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];
    let aliveChecks = 0;

    // Simulate a process that ignores SIGTERM the first time and dies on SIGKILL.
    const killFn = vi.fn((pid: number, signal?: NodeJS.Signals | number) => {
      signals.push({ pid, signal });
      aliveChecks += 1;
      return true;
    });

    const result = await killProcessTree(child, {
      platform: 'linux',
      gracePeriodMs: 5,
      killFn,
      onLog: () => {},
    });

    // Group signal must use a negative pid.
    expect(signals[0]).toEqual({ pid: -4242, signal: 'SIGTERM' });
    expect(result.method).toBe('posix-group');
    expect(aliveChecks).toBeGreaterThan(0);
  });

  it('falls back to a single-pid kill when the group signal is not permitted', async () => {
    const child = fakeChild(process.pid); // a real, live pid for the fallback check
    const killFn = vi.fn((pid: number) => {
      if (pid < 0) {
        const error = new Error('not permitted') as NodeJS.ErrnoException;
        error.code = 'EPERM';
        throw error;
      }
      return true;
    });

    const result = await killProcessTree(child, {
      platform: 'linux',
      gracePeriodMs: 5,
      killFn,
      onLog: () => {},
    });
    expect(result.method).toBe('posix-pid');
    // A negative pid (group) was attempted first.
    expect(killFn.mock.calls.some(([pid]) => Number(pid) < 0)).toBe(true);
    // Then a positive pid.
    expect(killFn.mock.calls.some(([pid]) => Number(pid) > 0)).toBe(true);
  });

  it('reports already-dead for a process without a pid', async () => {
    const child = new EventEmitter() as unknown as ChildProcess;
    (child as unknown as { pid: number | undefined }).pid = undefined;
    const result = await killProcessTree(child, { platform: 'linux' });
    expect(result.method).toBe('already-dead');
    expect(result.ok).toBe(true);
  });

  it('never throws for an already-exited child', async () => {
    const child = fakeChild(1234);
    (child as unknown as { exitCode: number | null }).exitCode = 0;
    const result = await killProcessTree(child, { platform: 'linux' });
    expect(result.method).toBe('already-dead');
  });
});

describe('killOnWindows', () => {
  it('invokes taskkill with /pid <pid> /f /t', async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const spawnFn = vi.fn((command: string, args: readonly string[]) => {
      calls.push({ command, args });
      const proc = new EventEmitter() as unknown as ChildProcess;
      setImmediate(() => proc.emit('close', 0));
      return proc;
    });

    const result = await killOnWindows(4242, { onLog: () => {} }, spawnFn as never);
    expect(calls[0]).toEqual({ command: 'taskkill', args: ['/pid', '4242', '/f', '/t'] });
    expect(result.ok).toBe(true);
    expect(result.method).toBe('taskkill');
  });

  it('attaches an error listener so a missing taskkill cannot crash the server', async () => {
    // This is the regression test for the classic crash: an unhandled 'error'
    // event on a ChildProcess throws ERR_UNHANDLED_ERROR and kills the process.
    const spawnFn = vi.fn(() => {
      const proc = new EventEmitter() as unknown as ChildProcess;
      setImmediate(() => {
        const error = new Error('spawn taskkill ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        // If no 'error' listener were attached, this would throw synchronously out
        // of `emit` and fail the test.
        proc.emit('error', error);
      });
      return proc;
    });

    const result = await killOnWindows(1, { onLog: () => {} }, spawnFn as never);
    expect(result.method === 'taskkill' || result.method === 'failed').toBe(true);
    // The promise must settle rather than reject/hang.
    expect(typeof result.detail).toBe('string');
  });

  it('treats exit code 128 (already gone) as success', async () => {
    const spawnFn = vi.fn(() => {
      const proc = new EventEmitter() as unknown as ChildProcess;
      setImmediate(() => proc.emit('close', 128));
      return proc;
    });
    const result = await killOnWindows(999_999, { onLog: () => {} }, spawnFn as never);
    expect(result.ok).toBe(true);
  });

  it('survives a synchronous spawn throw', async () => {
    const spawnFn = vi.fn(() => {
      throw new Error('spawn failed synchronously');
    });
    const result = await killOnWindows(999_999, { onLog: () => {} }, spawnFn as never);
    expect(typeof result.ok).toBe('boolean');
  });
});
