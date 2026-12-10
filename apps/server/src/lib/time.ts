/** Small time helpers. Every timestamp in the DB is an ISO-8601 UTC string. */

export function nowIso(): string {
  return new Date().toISOString();
}

export function toIso(value: Date | string | number | null | undefined): string {
  if (value === null || value === undefined) return nowIso();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? nowIso() : parsed.toISOString();
  }
  return nowIso();
}

export function isoOrNull(value: Date | string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const iso = toIso(value);
  return iso;
}

export function addSecondsIso(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

export function isExpired(isoTimestamp: string | null | undefined): boolean {
  if (!isoTimestamp) return false;
  const time = Date.parse(isoTimestamp);
  if (Number.isNaN(time)) return true;
  return time <= Date.now();
}
