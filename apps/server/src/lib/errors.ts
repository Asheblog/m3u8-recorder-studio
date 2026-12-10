/**
 * Canonical application error type.
 *
 * Every route/handler throws {@link AppError} (or a plain `Error`) and the
 * central Fastify error handler in `app.ts` converts it into the single error
 * envelope the web/desktop clients expect:
 *
 * ```json
 * { "error": { "code": "VALIDATION_FAILED", "message": "human readable" } }
 * ```
 */

export const ERROR_CODES = {
  VALIDATION_FAILED: 400,
  INVALID_CREDENTIALS: 401,
  UNAUTHENTICATED: 401,
  INVALID_REFRESH_TOKEN: 401,
  ACCOUNT_PENDING: 403,
  ACCOUNT_REJECTED: 403,
  ACCOUNT_DISABLED: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  QUOTA_EXCEEDED: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  SSRF_BLOCKED: 400,
  UPSTREAM_ERROR: 502,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export interface ErrorBody {
  error: { code: ErrorCode; message: string };
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  /** Extra, non-sensitive context for server-side logs only. */
  readonly context?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, context?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = ERROR_CODES[code] ?? 500;
    this.context = context;
    Error.captureStackTrace?.(this, AppError);
  }

  toBody(): ErrorBody {
    return { error: { code: this.code, message: this.message } };
  }
}

/* -------------------------------------------------------------------------- */
/* Terse constructors                                                         */
/* -------------------------------------------------------------------------- */

export const invalid = (message: string, context?: Record<string, unknown>): AppError =>
  new AppError('VALIDATION_FAILED', message, context);

export const unauthenticated = (message = 'Authentication required'): AppError =>
  new AppError('UNAUTHENTICATED', message);

export const forbidden = (message = 'You do not have permission to perform this action'): AppError =>
  new AppError('FORBIDDEN', message);

export const notFound = (message = 'Resource not found'): AppError =>
  new AppError('NOT_FOUND', message);

export const conflict = (message: string): AppError => new AppError('CONFLICT', message);

export const quotaExceeded = (message: string): AppError => new AppError('QUOTA_EXCEEDED', message);

export const upstreamError = (message: string, context?: Record<string, unknown>): AppError =>
  new AppError('UPSTREAM_ERROR', message, context);

export const ssrfBlocked = (message: string, context?: Record<string, unknown>): AppError =>
  new AppError('SSRF_BLOCKED', message, context);

/**
 * Normalise anything thrown inside the server into the public error envelope.
 * Unknown values never leak their stack/message in production.
 */
export function toErrorBody(error: unknown, isProduction: boolean): { statusCode: number; body: ErrorBody } {
  if (error instanceof AppError) {
    return { statusCode: error.statusCode, body: error.toBody() };
  }

  // Fastify content-type / JSON parse failures carry `statusCode`.
  const maybeStatus = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof maybeStatus === 'number' && maybeStatus >= 400 && maybeStatus < 500) {
    const message =
      maybeStatus === 429
        ? 'Too many requests, please slow down'
        : isProduction
          ? 'Request rejected'
          : String((error as Error)?.message ?? 'Request rejected');
    const code: ErrorCode =
      maybeStatus === 429
        ? 'RATE_LIMITED'
        : maybeStatus === 413
          ? 'QUOTA_EXCEEDED'
          : maybeStatus === 415
            ? 'UNSUPPORTED_MEDIA_TYPE'
            : maybeStatus === 404
              ? 'NOT_FOUND'
              : maybeStatus === 405
                ? 'METHOD_NOT_ALLOWED'
                : maybeStatus === 409
                  ? 'CONFLICT'
                  : maybeStatus === 401
                    ? 'UNAUTHENTICATED'
                    : maybeStatus === 403
                      ? 'FORBIDDEN'
                      : 'VALIDATION_FAILED';
    return { statusCode: maybeStatus, body: { error: { code, message } } };
  }

  const detail = error instanceof Error ? error.message : String(error);
  return {
    statusCode: 500,
    body: {
      error: {
        code: 'INTERNAL_ERROR',
        message: isProduction ? 'Internal server error' : `Internal server error: ${detail}`,
      },
    },
  };
}
