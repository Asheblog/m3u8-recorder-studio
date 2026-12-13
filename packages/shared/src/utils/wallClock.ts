const MINUTE_MS = 60_000;

/** Wall-clock fields of an instant, as seen in `timezone`. */
interface WallClock {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  /** 0 = Sunday .. 6 = Saturday (matches the shared `WeekdaySchema`). */
  weekday: number;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Read the wall clock in `timezone`.
 *
 * `Intl.DateTimeFormat` has no direct "give me the UTC offset" API, so the offset
 * is derived by formatting the same instant as if it were UTC and comparing the
 * two — this is the standard, DST-correct technique.
 */
export function wallClockIn(timestamp: Date, timezone: string): WallClock {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  const parts = formatter.formatToParts(timestamp);
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  const hour = Number(pick('hour'));
  return {
    year: Number(pick('year')),
    month: Number(pick('month')),
    day: Number(pick('day')),
    // `hour12: false` can yield "24" at midnight in some ICU versions.
    hour: hour === 24 ? 0 : hour,
    minute: Number(pick('minute')),
    weekday: WEEKDAY_INDEX[pick('weekday')] ?? new Date(timestamp).getUTCDay(),
  };
}

/** Minutes a zone is ahead of UTC at the given instant. */
function zoneOffsetMinutes(timestamp: Date, timezone: string): number {
  const wall = wallClockIn(timestamp, timezone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const truncated = Math.floor(timestamp.getTime() / MINUTE_MS) * MINUTE_MS;
  return Math.round((asUtc - truncated) / MINUTE_MS);
}

/**
 * Convert a wall-clock time in `timezone` back to the matching UTC instant.
 *
 * Two passes: the first estimate may land on the wrong side of a DST boundary, so
 * the offset is re-measured at the estimate and applied once more. A spring
 * gap has no real instant; a repeated autumn wall time runs once.
 */
export function utcFromWallClock(
  wall: { year: number; month: number; day: number; hour: number; minute: number },
  timezone: string,
): Date | null {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const firstOffset = zoneOffsetMinutes(new Date(guess), timezone);
  const adjusted = guess - firstOffset * MINUTE_MS;
  const secondOffset = zoneOffsetMinutes(new Date(adjusted), timezone);
  const candidate = new Date(guess - secondOffset * MINUTE_MS);
  const actual = wallClockIn(candidate, timezone);
  return actual.year === wall.year && actual.month === wall.month && actual.day === wall.day &&
    actual.hour === wall.hour && actual.minute === wall.minute ? candidate : null;
}
