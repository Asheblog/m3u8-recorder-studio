/**
 * Display formatting helpers shared by server logs, the web UI and the desktop
 * client. All functions are pure and dependency free.
 */

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

/**
 * Format a byte count using binary (1024) units.
 *
 * - `0` -> `0 B`
 * - `1023` -> `1023 B`
 * - `1024` -> `1 KB`
 * - `1_572_864` -> `1.5 MB`
 *
 * @param bytes        Byte count. Negative / non-finite values collapse to `0 B`.
 * @param fractionDigits Digits shown after the decimal point (0-4, default 1).
 */
export function formatBytes(bytes: number, fractionDigits = 1): string {
  const digits = Math.min(4, Math.max(0, Math.trunc(fractionDigits)));
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';

  let value = Math.trunc(bytes);
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  const unit = BYTE_UNITS[unitIndex] ?? 'B';
  if (unitIndex === 0) return `${Math.trunc(value)} B`;

  const rounded = Number(value.toFixed(digits));
  return `${rounded} ${unit}`;
}

/**
 * Format a duration in seconds as `HH:MM:SS` (`MM:SS` when below one hour).
 *
 * Negative / non-finite input yields `00:00`.
 */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';

  const total = Math.trunc(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  const pad = (n: number): string => n.toString().padStart(2, '0');
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

/** Query keys whose values are always considered sensitive. */
const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'accesstoken',
  'refreshtoken',
  'auth',
  'authorization',
  'apikey',
  'api_key',
  'key',
  'secret',
  'password',
  'passwd',
  'pwd',
  'sig',
  'signature',
  'ticket',
  'session',
  'sessionid',
  'session_id',
  'code',
]);

/** `?user=1&token=abcd` -> `?user=1&token=***` (also masks `user:pass@`). */
const MASK = '***';

function maskUserInfo(value: string): string {
  // scheme://user:pass@host -> scheme://***@host
  return value.replace(/(\/\/)([^/@\s]+)@/g, `$1${MASK}@`);
}

/**
 * Mask the sensitive parts of a URL before it is logged or rendered.
 *
 * - userinfo (`user:password@`) is replaced with `***`
 * - common secret query parameter values are replaced with `***`
 * - any `key=value` inside the fragment is masked as well
 *
 * Non-URL input is returned unchanged (after CRLF stripping) so the helper is
 * always safe to call on arbitrary strings.
 */
export function maskUrl(url: string, mask = MASK): string {
  if (typeof url !== 'string' || url.length === 0) return '';
  const safe = url.replace(/[\r\n]/g, '');

  let parsed: URL | undefined;
  try {
    parsed = new URL(safe);
  } catch {
    parsed = undefined;
  }

  if (parsed === undefined) {
    // Not a parseable URL: still strip a potential userinfo block.
    return maskUserInfo(safe);
  }

  // Mask userinfo without mutating the rest of the URL.
  const hasUserInfo = parsed.username !== '' || parsed.password !== '';
  if (hasUserInfo) {
    parsed.username = mask;
    parsed.password = '';
  }

  let query = parsed.search;
  if (query.length > 1) {
    const params = new URLSearchParams(query);
    let changed = false;
    for (const key of Array.from(params.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        params.set(key, mask);
        changed = true;
      }
    }
    if (changed) {
      query = `?${params.toString()}`;
    }
  }

  const path = parsed.pathname;
  const hash = parsed.hash.length > 1 ? `#${maskUrlParameters(parsed.hash.slice(1), mask)}` : '';

  return `${parsed.protocol}//${parsed.host}${path}${query}${hash}`;
}

function maskUrlParameters(queryString: string, mask: string): string {
  const params = new URLSearchParams(queryString);
  let changed = false;
  for (const key of Array.from(params.keys())) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      params.set(key, mask);
      changed = true;
    }
  }
  return changed ? params.toString() : queryString;
}

/** Matches `key=value` / `key: value` / `"key": "value"` assignment pairs. */
const LOG_ASSIGNMENT_RE =
  /(["']?)([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|apikey|api_key|cookie|session|signature|sig|key)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&"']+)/gi;

/**
 * Matches a whole `Authorization:` header in one pass so an auth *scheme*
 * (`Bearer`, `Basic`, ...) survives as readable context while the credential is
 * replaced by a single mask — instead of `Authorization: *** ***`.
 */
const LOG_AUTHORIZATION_RE =
  /\b(authorization\s*[:=]\s*)(?:(Bearer|Basic|Digest|Token|ApiKey)\s+)?[^\r\n,;&"']+/gi;

/** Matches bare `Bearer <token>` occurrences (e.g. inside a curl command). */
const LOG_AUTH_HEADER_RE = /\b(Bearer|Basic|Digest|Token|ApiKey)\s+[A-Za-z0-9\-._~+/=]{8,}/gi;

/** Matches bare URLs inside a log line. */
const LOG_URL_RE = /\bhttps?:\/\/[^\s"'<>\\]+/gi;

/** Matches a bare JWT. */
const LOG_JWT_RE = /\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

/**
 * Sanitise one log line: mask credentials, tokens and URL secrets so the line
 * can safely be forwarded to clients / persisted / shown in the UI.
 *
 * Always returns a single line (CR/LF are collapsed to spaces).
 */
export function maskLogLine(line: string, mask = MASK): string {
  if (typeof line !== 'string' || line.length === 0) return '';
  let out = line.replace(/[\r\n]+/g, ' ');

  out = out.replace(LOG_URL_RE, (url) => maskUrl(url, mask));
  out = out.replace(LOG_JWT_RE, mask);
  out = out.replace(LOG_AUTHORIZATION_RE, (_m, prefix: string, scheme?: string) =>
    scheme === undefined ? `${prefix}${mask}` : `${prefix}${scheme} ${mask}`,
  );
  out = out.replace(LOG_AUTH_HEADER_RE, (_m, scheme: string) => `${scheme} ${mask}`);
  out = out.replace(LOG_ASSIGNMENT_RE, (_m, quote: string, prefix: string) => {
    // Preserve a single quote character so `'key':'value'` stays readable.
    const safeQuote = quote === '"' || quote === "'" ? quote : '';
    return `${safeQuote}${prefix.replace(/^["']/, '')}${mask}`;
  });

  return out;
}
