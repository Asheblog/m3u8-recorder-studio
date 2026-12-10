import { spawn } from 'node:child_process';
import type { FastifyPluginAsync } from 'fastify';
import type { HealthDependency, HealthResponse, HealthStatus } from '@m3u8-studio/shared';

import type { AppContext } from '../context.js';

/**
 * `GET /api/health` — public readiness probe.
 *
 * Deliberately unauthenticated (1Panel / Docker HEALTHCHECK needs it) but says
 * nothing sensitive: no paths, no versions beyond the app's own, no user data.
 * Both external binaries are probed with `<bin> --version` and a 3 s timeout.
 */

interface ProbeResult {
  readonly available: boolean;
  readonly version: string | null;
  readonly latencyMs: number;
  readonly error: string | null;
}

async function probeBinary(binary: string, args: readonly string[], timeoutMs = 3000): Promise<ProbeResult> {
  const startedAt = process.hrtime.bigint();
  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    const finish = (result: ProbeResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let stdout = '';
    let stderr = '';

    let child;
    try {
      child = spawn(binary, [...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      finish({
        available: false,
        version: null,
        latencyMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
        error: (error as Error).message,
      });
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish({
        available: false,
        version: null,
        latencyMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
        error: `probe timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref?.();

    // A missing binary emits 'error'; without this listener Node would crash.
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      finish({
        available: false,
        version: null,
        latencyMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
        error:
          error.code === 'ENOENT'
            ? `"${binary}" was not found in PATH`
            : `${error.code ?? 'ERROR'}: ${error.message}`,
      });
    });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      const output = `${stdout}\n${stderr}`.trim();
      const version = /(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?)/.exec(output)?.[1] ?? null;
      finish({
        available: code === 0 || output.length > 0,
        version,
        latencyMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
        error: output.length === 0 ? `exited with code ${String(code)} and no output` : null,
      });
    });
  });
}

const healthRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (fastify, opts) => {
  const { ctx } = opts;
  const startedAt = Date.now();

  fastify.get('/health', async (_request, reply) => {
    const recorderArgs = [...ctx.env.recorderArgs];
    const ffmpegArgs = [...ctx.env.ffmpegArgs];

    const [recorder, ffmpeg] = await Promise.all([
      probeBinary(ctx.env.recorderBin, [...recorderArgs, '--version']),
      probeBinary(ctx.env.ffmpegBin, [...ffmpegArgs, '-version']),
    ]);

    const dependencies: HealthDependency[] = [
      {
        name: 'N_m3u8DL-RE',
        status: recorder.available ? 'ok' : 'error',
        latencyMs: Math.round(recorder.latencyMs),
        message: recorder.available
          ? (`${ctx.env.recorderBin} ${recorder.version ?? ''}`.trim())
          : (recorder.error ?? 'unavailable'),
      },
      {
        name: 'ffmpeg',
        status: ffmpeg.available ? 'ok' : 'error',
        latencyMs: Math.round(ffmpeg.latencyMs),
        message: ffmpeg.available
          ? (`${ctx.env.ffmpegBin} ${ffmpeg.version ?? ''}`.trim())
          : (ffmpeg.error ?? 'unavailable'),
      },
      {
        name: 'sqlite',
        status: 'ok',
        latencyMs: null,
        message: `schema v${ctx.dbh.schemaVersion}`,
      },
    ];

    let status: HealthStatus = 'ok';
    if (!recorder.available || !ffmpeg.available) status = 'degraded';

    // A DB problem is fatal; verifying here makes the probe actually meaningful.
    try {
      ctx.dbh.sqlite.prepare('SELECT 1 AS ok').get();
    } catch {
      status = 'error';
      dependencies.push({
        name: 'database',
        status: 'error',
        latencyMs: null,
        message: 'SQLite query failed',
      });
    }

    const body: HealthResponse = {
      status,
      version: ctx.version,
      uptimeSeconds: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
      timestamp: new Date().toISOString(),
      runtime: `node ${process.version}`,
      dependencies,
    };

    return reply
      .code(status === 'error' ? 503 : 200)
      .header('cache-control', 'no-store')
      .send(body);
  });
};

export default healthRoutes;
