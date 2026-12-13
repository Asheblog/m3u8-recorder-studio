import { loadEnv, FatalConfigError } from './config/env.js';
import { buildApp } from './app.js';
import { createContext, disposeContextAsync } from './createContext.js';

/**
 * Process entry point.
 *
 * Startup order is deliberate:
 * 1. `loadEnv()` — fails fast (and loudly) on an unsafe production secret;
 * 2. database + migrations + first-run provisioning;
 * 3. boot reconciliation of stale tasks, then the scheduler starts;
 * 4. HTTP listen;
 * 5. signal handlers trigger a graceful shutdown that kills every recording
 *    process tree before the DB is closed.
 */

async function main(): Promise<void> {
  const env = loadEnv();

  const log = (message: string): void => {
    // A plain sink keeps startup logging independent of the Fastify logger.
    process.stdout.write(`${new Date().toISOString()} ${message}\n`);
  };

  let owned: Awaited<ReturnType<typeof createContext>> | null = null;
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`[server] shutting down (${reason})`);

    // Hard deadline: a wedged recorder must not block container termination.
    const deadline = setTimeout(() => {
      log('[server] graceful shutdown timed out; forcing exit');
      process.exit(exitCode === 0 ? 1 : exitCode);
    }, 15_000);
    deadline.unref?.();

    try {
      // Stop the schedule loop first: it must not enqueue a task while the
      // recorder is being torn down.
      owned?.ctx.scheduler.stop();
      // `app.close()` runs the `onClose` hook: recorder trees are killed first,
      // then the recording egress proxy is stopped.
      if (app) await app.close();
    } catch (error) {
      log(`[server] error while closing the HTTP server: ${(error as Error).message}`);
    }
    try {
      // Idempotent second pass: releases the proxy (if the app was never built)
      // and then the DB handle.
      if (owned) await disposeContextAsync(owned);
    } catch (error) {
      log(`[server] error while closing the database: ${(error as Error).message}`);
    }

    clearTimeout(deadline);
    log('[server] shutdown complete');
    process.exit(exitCode);
  };

  try {
    owned = await createContext({ env, log, useProcessSingleton: true });

    if (env.jwtSecretGenerated) {
      log(
        '[config] JWT_SECRET not set: generated an in-process random secret. ' +
          'All tokens become invalid on restart. Set JWT_SECRET for stable sessions.',
      );
    }

    app = await buildApp(owned.ctx);

    await app.listen({ port: env.port, host: env.host });

    log(
      `[server] @m3u8-studio/server ${owned.ctx.version} listening on http://${env.host}:${env.port} ` +
        `(env=${env.nodeEnv}, static=${env.staticDir ?? 'disabled'}, downloads=${env.downloadsDir})`,
    );
    log(`[server] recorder binary: ${env.recorderBin}; ffmpeg: ${env.ffmpegBin}`);
    log(
      owned.ctx.ssrfProxy === null
        ? '[security] recording egress proxy: DISABLED (child processes are not network-isolated)'
        : `[security] recording egress proxy: ${owned.ctx.ssrfProxy.url} ` +
            `(private/LAN targets ${owned.ctx.settings.get().iptvAllowPrivateProxy ? 'ALLOWED' : 'blocked'})`,
    );
    log(`[server] WebSocket endpoint: ws://${env.host}:${env.port}/ws?token=<accessToken>`);

    // Start the 定时录制 loop only after the HTTP listener is up: a trigger that
    // enqueues a task must find a fully initialised context.
    owned.ctx.scheduler.start();
    log('[server] scheduled-recording loop started (15 s tick)');
  } catch (error) {
    if (error instanceof FatalConfigError) {
      // `loadEnv` already printed the full remediation banner.
      process.exit(1);
    }
    log(`[server] startup failed: ${(error as Error).stack ?? String(error)}`);
    process.exit(1);
  }

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }

  // `uncaughtException` / `unhandledRejection` must not leave orphaned recorders.
  process.on('uncaughtException', (error) => {
    log(`[server] uncaught exception: ${error.stack ?? error.message}`);
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    log(`[server] unhandled rejection: ${String(reason)}`);
  });
}

void main();
