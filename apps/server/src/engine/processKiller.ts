import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/**
 * Cross-platform process-tree termination.
 *
 * `N_m3u8DL-RE` spawns `ffmpeg` as a grandchild. Killing only the direct child
 * leaves ffmpeg running, holding the output file open and swallowing CPU — so we
 * must terminate the whole tree.
 *
 * POSIX: the child is spawned with `detached: true`, which puts it in its own
 * process group whose pgid equals its pid. `process.kill(-pid, 'SIGTERM')` then
 * signals the entire group, with a `SIGKILL` escalation after a grace period.
 *
 * Windows: there are no process groups we can signal, so `taskkill /pid <pid> /f /t`
 * is used instead. `taskkill` is itself a spawned process and can emit an `'error'`
 * event (e.g. ENOENT on a stripped Windows image) — an unhandled `'error'` event on
 * a ChildProcess throws an uncaught exception and takes the whole server down, so
 * a listener is mandatory.
 */

export interface KillOptions {
  /** Milliseconds between SIGTERM and SIGKILL on POSIX (default 5000). */
  readonly gracePeriodMs?: number;
  /** Called with a human readable description of what happened. */
  readonly onLog?: (message: string) => void;
  /** Platform override, for tests. */
  readonly platform?: NodeJS.Platform;
  /** Spawn override, for tests. */
  readonly spawnFn?: typeof spawn;
  /** Signal override, for tests. */
  readonly killFn?: (pid: number, signal?: NodeJS.Signals | number) => boolean;
}

export interface KillResult {
  readonly ok: boolean;
  readonly method: 'posix-group' | 'posix-pid' | 'taskkill' | 'already-dead' | 'failed';
  readonly detail: string;
}

/** True when the process exists and we may signal it. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 performs the permission/existence check without delivering.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sleepSync(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Terminate a child process **and its descendants**.
 *
 * Always resolves; never throws — a shutdown path must not fail.
 */
export async function killProcessTree(
  child: ChildProcess | null | undefined,
  options: KillOptions = {},
): Promise<KillResult> {
  const platform = options.platform ?? process.platform;
  const log = options.onLog ?? (() => {});
  const gracePeriodMs = options.gracePeriodMs ?? 5000;
  const killFn = options.killFn ?? ((pid, signal) => process.kill(pid, signal));

  const pid = child?.pid;
  if (pid === undefined || pid === null || pid <= 0) {
    return { ok: true, method: 'already-dead', detail: 'no pid (process never started)' };
  }
  if (child && child.exitCode !== null) {
    return { ok: true, method: 'already-dead', detail: `already exited with code ${child.exitCode}` };
  }

  if (platform === 'win32') {
    return killOnWindows(pid, options, spawnImpl(options));
  }

  // ---- POSIX -------------------------------------------------------------
  // Negative pid => the whole process group (requires detached:true at spawn).
  const groupKill = (signal: NodeJS.Signals): boolean => {
    try {
      killFn(-pid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return false; // already gone
      if (code === 'EPERM') {
        log(`[processKiller] EPERM while signalling group ${pid}, falling back to single pid`);
        return false;
      }
      log(`[processKiller] kill(-${pid}, ${signal}) failed: ${code ?? String(error)}`);
      return false;
    }
  };

  const singleKill = (signal: NodeJS.Signals): boolean => {
    try {
      killFn(pid, signal);
      return true;
    } catch {
      return false;
    }
  };

  const signalledGroup = groupKill('SIGTERM');
  if (!signalledGroup) {
    // The child may not be a group leader (spawned without detached, or already
    // re-parented). Fall back to signalling the pid itself.
    if (!isProcessAlive(pid)) {
      return { ok: true, method: 'already-dead', detail: 'pid no longer alive' };
    }
    singleKill('SIGTERM');
    log(`[processKiller] sent SIGTERM to pid ${pid} (no process group)`);
    await sleepSync(Math.min(gracePeriodMs, 2000));
    if (isProcessAlive(pid)) {
      singleKill('SIGKILL');
      log(`[processKiller] escalated to SIGKILL for pid ${pid}`);
      return { ok: true, method: 'posix-pid', detail: `SIGTERM+SIGKILL to pid ${pid}` };
    }
    return { ok: true, method: 'posix-pid', detail: `SIGTERM to pid ${pid} succeeded` };
  }

  log(`[processKiller] sent SIGTERM to process group ${pid}`);
  await sleepSync(gracePeriodMs);

  if (isProcessAlive(pid)) {
    groupKill('SIGKILL');
    // Give the kernel a moment to reap, then report.
    await sleepSync(200);
    const stillAlive = isProcessAlive(pid);
    log(`[processKiller] escalated to SIGKILL for process group ${pid}`);
    return {
      ok: !stillAlive,
      method: 'posix-group',
      detail: stillAlive
        ? `SIGKILL sent but pid ${pid} is still alive`
        : `SIGTERM timed out, SIGKILL delivered to group ${pid}`,
    };
  }

  return { ok: true, method: 'posix-group', detail: `SIGTERM to group ${pid} succeeded` };
}

function spawnImpl(options: KillOptions): typeof spawn {
  return options.spawnFn ?? spawn;
}

/**
 * Windows termination via `taskkill /pid <pid> /f /t`.
 *
 * `/t` terminates the whole tree, `/f` forces it. An `'error'` listener is attached
 * before any other handler so a missing `taskkill.exe` yields a resolved promise
 * instead of an uncaught exception.
 */
export function killOnWindows(
  pid: number,
  options: KillOptions = {},
  spawnFn: typeof spawn = spawn,
): Promise<KillResult> {
  const log = options.onLog ?? (() => {});

  return new Promise<KillResult>((resolve) => {
    let settled = false;
    const settle = (result: KillResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let taskkill: ChildProcess;
    try {
      taskkill = spawnFn('taskkill', ['/pid', String(pid), '/f', '/t'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch (error) {
      // Synchronous throw (spawn is not supposed to throw, but be defensive).
      log(`[processKiller] failed to spawn taskkill: ${(error as Error).message}`);
      // Last resort: try a plain kill on the pid.
      try {
        process.kill(pid, 'SIGKILL');
        settle({ ok: true, method: 'posix-pid', detail: 'fallback SIGKILL after spawn failure' });
      } catch {
        settle({ ok: false, method: 'failed', detail: (error as Error).message });
      }
      return;
    }

    // MANDATORY: without this listener a spawn failure emits 'error' with no
    // handler and Node throws ERR_UNHANDLED_ERROR, crashing the server.
    taskkill.on('error', (error: NodeJS.ErrnoException) => {
      log(`[processKiller] taskkill error: ${error.code ?? ''} ${error.message}`.trim());
      try {
        process.kill(pid, 'SIGKILL');
        settle({ ok: true, method: 'posix-pid', detail: `taskkill unavailable, SIGKILL sent to ${pid}` });
      } catch {
        settle({ ok: false, method: 'failed', detail: `taskkill error: ${error.message}` });
      }
    });

    taskkill.on('close', (code: number | null) => {
      if (code === 0) {
        log(`[processKiller] taskkill terminated pid ${pid} and its children`);
        settle({ ok: true, method: 'taskkill', detail: `taskkill /pid ${pid} /f /t exited 0` });
        return;
      }
      // taskkill returns 128 when the process is already gone (race is normal).
      if (code === 128 || !isProcessAlive(pid)) {
        settle({ ok: true, method: 'already-dead', detail: `pid ${pid} already terminated` });
        return;
      }
      log(`[processKiller] taskkill exited with ${String(code)} for pid ${pid}`);
      settle({ ok: false, method: 'taskkill', detail: `taskkill exited with ${String(code)}` });
    });
  });
}

/**
 * Spawn options that make {@link killProcessTree} able to signal the whole tree.
 * On POSIX the child must be its own process-group leader (`detached: true`).
 */
export function spawnOptionsFor(platform: NodeJS.Platform = process.platform): {
  detached: boolean;
  windowsHide: boolean;
} {
  return {
    detached: platform !== 'win32',
    windowsHide: true,
  };
}
