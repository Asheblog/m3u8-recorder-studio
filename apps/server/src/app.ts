import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';

import type { AppContext } from './context.js';
import { AppError, toErrorBody } from './lib/errors.js';
import { buildRbac } from './security/rbac.js';
import { tryResolveWithin } from './security/paths.js';
import authRoutes from './routes/auth.js';
import healthRoutes from './routes/health.js';
import taskRoutes from './routes/tasks.js';
import fileRoutes from './routes/files.js';
import iptvRoutes from './routes/iptv.js';
import adminRoutes from './routes/admin.js';
import presetRoutes, { taskGroupAliasRoutes } from './routes/presets.js';
import scheduleRoutes from './routes/schedules.js';

/**
 * Fastify application factory.
 *
 * Composition order matters:
 * 1. infrastructure plugins (cookie, cors, rate-limit, websocket),
 * 2. request decorators + RBAC pre-handlers,
 * 3. the single error envelope (installed before routes so route throws use it),
 * 4. route plugins,
 * 5. `/ws` on the same port,
 * 6. optional SPA hosting with an `/api`-aware history fallback.
 */

export const API_PREFIX = '/api';

const isApiPath = (url: string): boolean =>
  url === API_PREFIX || url.startsWith(`${API_PREFIX}/`) || url === '/ws' || url.startsWith('/ws?');

/** Media URLs can include credentials and signed upstream URLs. */
function requestLogUrl(url: string): string {
  const path = url.split('?', 1)[0];
  return path === '/api/iptv/stream-proxy' || path === '/api/iptv/image-proxy' ? path : url;
}

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    logger: ctx.env.isTest
      ? false
      : {
          level: ctx.env.logLevel,
          serializers: {
            req: (request: FastifyRequest) => {
              const version = request.headers['accept-version'];
              return {
                method: request.method,
                url: requestLogUrl(request.url),
                version: typeof version === 'string' ? version : undefined,
                host: request.host,
                remoteAddress: request.ip,
                remotePort: request.socket.remotePort,
              };
            },
          },
          redact: {
            paths: [
              'req.headers.authorization',
              'req.headers.cookie',
              'req.headers["sec-websocket-protocol"]',
              'res.headers["set-cookie"]',
            ],
            censor: '***',
          },
        },
    trustProxy: ctx.env.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
  });

  app.decorateRequest('authUser', null);
  app.decorateRequest('authToken', null);

  /* ---------------------------------------------------------------------- */
  /* Infrastructure plugins                                                 */
  /* ---------------------------------------------------------------------- */

  await app.register(cookie);

  await app.register(cors, {
    origin:
      ctx.env.corsOrigins.includes('*') || ctx.env.corsOrigins.length === 0
        ? true
        : ctx.env.corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['X-Total-Count', 'Content-Range', 'Accept-Ranges', 'Content-Disposition'],
    maxAge: 600,
  });

  await app.register(rateLimit, {
    global: true,
    // Tests issue many requests from the same loopback IP; the limiter itself is
    // covered by a dedicated assertion, so it is relaxed (not removed) under test.
    max: ctx.env.isTest ? 100_000 : 900,
    timeWindow: '1 minute',
    keyGenerator: (request) => request.ip,
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: { code: 'RATE_LIMITED', message: 'Too many requests, please slow down' },
    }),
  });

  await app.register(websocket, {
    options: {
      maxPayload: 64 * 1024,
      // Reject an unauthenticated upgrade before any route handler is involved.
      verifyClient: (info, next) => {
        const identity = ctx.hub.authenticate(info.req);
        if (identity === null) {
          next(false, 401, 'Unauthorized');
          return;
        }
        (info.req as unknown as { wsIdentity?: unknown }).wsIdentity = identity;
        next(true);
      },
    },
  });

  /* ---------------------------------------------------------------------- */
  /* RBAC decorators                                                        */
  /* ---------------------------------------------------------------------- */

  const rbac = buildRbac({
    dbh: ctx.dbh,
    tokens: ctx.tokens,
    defaultMaxConcurrentTasks: () => ctx.settings.get().defaultMaxConcurrentTasks,
  });

  app.decorate('requireAuth', rbac.requireAuth);
  app.decorate('requireAdmin', rbac.requireAdmin);
  app.decorate('optionalAuth', rbac.optionalAuth);

  /* ---------------------------------------------------------------------- */
  /* Error envelope                                                         */
  /* ---------------------------------------------------------------------- */

  app.setErrorHandler((error, request, reply) => {
    // WebSocket upgrade failures and client aborts must not be turned into
    // JSON bodies on a hijacked socket.
    if (reply.raw.headersSent) {
      request.log.debug({ err: error }, 'error after headers sent; closing raw socket');
      reply.raw.end();
      return;
    }
    const { statusCode, body } = toErrorBody(error, ctx.env.isProduction);
    if (statusCode >= 500) {
      request.log.error(
        {
          err: error,
          url: requestLogUrl(request.url),
          method: request.method,
          code: error instanceof AppError ? error.code : undefined,
        },
        'request failed',
      );
    } else if (!ctx.env.isTest) {
      request.log.debug({ url: requestLogUrl(request.url), code: body.error.code }, body.error.message);
    }
    void reply.code(statusCode).send(body);
  });

  const staticDir = ctx.env.staticDir;
  const staticRoot =
    staticDir !== null && fs.existsSync(staticDir) ? path.resolve(staticDir) : null;

  const sendSpaIndex = (reply: FastifyReply): FastifyReply => {
    const indexFile = staticRoot === null ? null : path.join(staticRoot, 'index.html');
    if (indexFile !== null && fs.existsSync(indexFile)) {
      // Serve through @fastify/static so Content-Type / Content-Length / ETag are set.
      return reply.code(200).sendFile('index.html');
    }
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  };

  app.setNotFoundHandler((request, reply) => {
    // `/api/*` and `/ws` never fall back to the SPA: an unknown API route must be a
    // JSON 404, not a 200 HTML page.
    if (isApiPath(request.url)) {
      return reply.code(404).send({
        error: { code: 'NOT_FOUND', message: `Route ${request.method} ${request.url} not found` },
      });
    }
    if (staticRoot === null || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    }

    const rawPath = (request.url.split('?')[0] ?? '/').trim();
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      return reply.code(400).send({ error: { code: 'VALIDATION_FAILED', message: 'Malformed URL' } });
    }
    const relative = decoded.replace(/^[/\\]+/, '');
    // Resolve inside the static root, refusing any path that escapes it.
    const candidate = tryResolveWithin(staticRoot, relative);
    if (candidate === null) return sendSpaIndex(reply);

    const segments = path.relative(staticRoot, candidate).split(path.sep);
    const safeRelative = segments.join('/');
    // Reserve the downloads namespace regardless of filesystem casing. Neither
    // it nor hidden paths should fall back to the SPA when no file exists.
    const isDownloads = /^downloads(?:\/|$)/i.test(safeRelative);
    if (isDownloads || segments.some((segment) => segment.startsWith('.'))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    }

    if (fs.existsSync(candidate)) {
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          // Serve via @fastify/static so the correct Content-Type (plus
          // Content-Length / ETag / Last-Modified / HEAD) is sent for .js, .css
          // and other assets. A bare `reply.send(stream)` omits Content-Type,
          // which makes browsers reject ES module scripts.
          return reply.code(200).sendFile(safeRelative);
        }
      } catch {
        /* fall through to the SPA index */
      }
    }
    // SPA history fallback.
    return sendSpaIndex(reply);
  });

  /* ---------------------------------------------------------------------- */
  /* Routes                                                                 */
  /* ---------------------------------------------------------------------- */

  await app.register(healthRoutes, { prefix: API_PREFIX, ctx });
  await app.register(authRoutes, { prefix: `${API_PREFIX}/auth`, ctx });
  await app.register(taskRoutes, { prefix: `${API_PREFIX}/tasks`, ctx });
  await app.register(taskGroupAliasRoutes, { prefix: `${API_PREFIX}/task-groups`, ctx });
  await app.register(presetRoutes, { prefix: `${API_PREFIX}/presets`, ctx });
  await app.register(fileRoutes, { prefix: `${API_PREFIX}/files`, ctx });
  await app.register(iptvRoutes, { prefix: `${API_PREFIX}/iptv`, ctx });
  await app.register(scheduleRoutes, { prefix: `${API_PREFIX}/schedules`, ctx });
  await app.register(adminRoutes, { prefix: `${API_PREFIX}/admin`, ctx });

  // Static assets are served from the root, after the API routes so an API path
  // can never be shadowed by a file with the same name.
  if (staticRoot !== null) {
    await app.register(fastifyStatic, {
      root: staticRoot,
      prefix: '/',
      index: false, // the notFoundHandler owns the `/` -> index.html fallback
      dotfiles: 'deny',
      wildcard: false,
      // `serve: false` disables the automatic route so our notFoundHandler keeps
      // full control (and so `/downloads` can never be reached).
      serve: false,
    });
  }

  /* ---------------------------------------------------------------------- */
  /* WebSocket endpoint (same port)                                         */
  /* ---------------------------------------------------------------------- */

  app.get('/ws', { websocket: true }, (socket, request) => {
    const identity = (
      request.raw as unknown as {
        wsIdentity?: { userId: string; username: string; role: 'admin' | 'user' };
      }
    ).wsIdentity;

    if (identity === undefined) {
      // `verifyClient` already rejected; this is belt and braces.
      try {
        socket.send(
          JSON.stringify({
            type: 'error',
            code: 'unauthorized',
            message: 'Authentication required',
          }),
        );
      } catch {
        /* ignore */
      }
      socket.close(1008, 'Unauthorized');
      return;
    }
    ctx.hub.attach(socket, identity);
  });

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                              */
  /* ---------------------------------------------------------------------- */

  app.addHook('onClose', async () => {
    ctx.hub.closeAll();
    // Abort any in-flight availability sweep: its probes hold sockets and would
    // otherwise outlive the HTTP listener during a rolling restart.
    ctx.iptvHealthChecker.stopAll();
    // Order matters: kill and reap every recording process tree *first*, then close
    // the egress proxy, so an in-flight child request cannot be torn down in the
    // middle of an upstream handshake and leave a socket dangling.
    await ctx.recorder.shutdown();
    await ctx.ssrfProxy?.close();
  });

  return app;
}
