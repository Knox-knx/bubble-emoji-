/**
 * BUBBLE Emoji Cloud - quota period calculation.
 *
 * All accounts share the same daily reset: 04:00 AM Asia/Kolkata (UTC+05:30).
 *
 * A quota period starts at 04:00 IST each day and runs until the next 04:00 IST.
 * The period_id is the IST calendar date of the most recent 04:00 IST boundary.
 *
 * Example:
 *   - 03:59 IST on 2026-12-23  -> period started 2026-12-22 04:00 IST -> period_id "2026-12-22"
 *   - 04:00 IST on 2026-12-23  -> period started 2026-12-23 04:00 IST -> period_id "2026-12-23"
 *   - 04:01 IST on 2026-12-23  -> period_id "2026-12-23"
 *
 * reset_at = start of period + 24 hours (next 04:00 IST).
 *
 * All computation is done in IST wall-clock time to avoid DST/UTC mistakes.
 * Asia/Kolkata has no DST, offset is a constant +05:30.
 */

const IST_OFFSET_MS = 5 * 60 * 60 * 1000 + 30 * 60 * 1000; // +05:30 = 19_800_000 ms

/** Read a Date's components as if it were an IST wall-clock. */
export function toISTComponents(date: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const t = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: t.getUTCFullYear(),
    month: t.getUTCMonth() + 1,
    day: t.getUTCDate(),
    hour: t.getUTCHours(),
    minute: t.getUTCMinutes(),
  };
}

/** Return a real Date for 00:00 IST on the given IST calendar date. */
function istMidnight(year: number, month: number, day: number): Date {
  // 00:00 IST on (Y,M,D) = (Y,M,D 00:00 UTC) minus 5:30.
  return new Date(Date.UTC(year, month - 1, day, 0, 0) - IST_OFFSET_MS);
}

/** Return a real Date for `hour:minute` IST on the given IST calendar date. */
function istTime(year: number, month: number, day: number, hour: number, minute: number): Date {
  return new Date(Date.UTC(year, month - 1, day, hour, minute) - IST_OFFSET_MS);
}

function formatDateFromDate(date: Date): string {
  const { year, month, day } = toISTComponents(date);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)}`;
}

export interface QuotaPeriodInfo {
  periodId: string;        // "YYYY-MM-DD" in IST
  startAt: Date;           // 04:00 IST that began this period
  resetAt: Date;           // next 04:00 IST
  hoursUntilReset: number;
  secondsUntilReset: number;
}

/** Compute the quota period for the given instant (default: now). */
export function getQuotaPeriod(now?: Date): QuotaPeriodInfo {
  const d = now ?? new Date();
  const ist = toISTComponents(d);

  // Today's 04:00 IST boundary.
  let boundary = istTime(ist.year, ist.month, ist.day, 4, 0);

  if (ist.hour < 4 || (ist.hour === 4 && ist.minute < 0)) {
    // Before today's 04:00 IST -> this period started yesterday at 04:00 IST.
    const yesterday = new Date(istMidnight(ist.year, ist.month, ist.day).getTime());
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const yd = toISTComponents(yesterday);
    boundary = istTime(yd.year, yd.month, yd.day, 4, 0);
  }

  const periodId = formatDateFromDate(boundary);
  const resetAt = new Date(boundary.getTime() + 24 * 60 * 60 * 1000);
  const secondsUntilReset = Math.max(0, (resetAt.getTime() - d.getTime()) / 1000);

  return {
    periodId,
    startAt: boundary,
    resetAt,
    hoursUntilReset: secondsUntilReset / 3600,
    secondsUntilReset,
  };
}

/** Next 04:00 IST after the given instant (used for first-request initialisation). */
export function nextResetAt(now?: Date): Date {
  const info = getQuotaPeriod(now);
  return info.resetAt;
}

export function parseResetAt(iso: string): Date {
  return new Date(iso);
}
