// ---------------------------------------------------------------------------
// Workday shape and rounding.
//
// The team is in the office 9 AM–3 PM, and every existing row in the sheet is a
// multiple of 15 minutes. Both facts are policy, not physics, so they live here
// as one configurable object rather than as magic numbers sprinkled through the
// inference code.
// ---------------------------------------------------------------------------

export interface WorkdayPolicy {
  /** Start of the tracked window, minutes from midnight. Default 9:00. */
  startMin: number;
  /** End of the tracked window, minutes from midnight. Default 15:00. */
  endMin: number;
  /** Rounding granularity for pushed durations, in minutes. Default 15. */
  roundToMin: number;
  /** Blocks shorter than this after rounding are dropped. Default 15. */
  minBlockMin: number;
  /** Idle gap that splits one block into two, in minutes. Default 25. */
  gapMin: number;
}

export const DEFAULT_WORKDAY: WorkdayPolicy = {
  startMin: 9 * 60,
  endMin: 15 * 60,
  roundToMin: 15,
  minBlockMin: 15,
  gapMin: 25,
};

/** Round to the nearest multiple, with .5 going up. */
export function roundTo(minutes: number, granularity: number): number {
  if (granularity <= 0) return Math.round(minutes);
  return Math.round(minutes / granularity) * granularity;
}

/** Minutes from midnight for a Date, in local time. */
export function minutesFromMidnight(d: Date): number {
  return d.getHours() * 60 + d.getMinutes();
}

/** Local calendar day as YYYY-MM-DD — never use toISOString(), it shifts to UTC. */
export function localDayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * An instant for OpenProject's required `startTime`: the local wall-clock
 * `minutesFromMidnight` on `day`, as a UTC ISO-8601 instant.
 *
 * OpenProject 17.8 rejects a time entry whose startTime is blank, and a naive
 * local datetime string is read as UTC — so the offset must be explicit. The
 * Date constructor applies the machine's zone, which is the user's, so
 * `2026-09-30` + 10:45 comes back as `2026-09-30T14:45:00.000Z` in EDT.
 */
export function clockStartInstant(day: string, minutesFromMidnight: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const hours = Math.floor(minutesFromMidnight / 60);
  const mins = minutesFromMidnight % 60;
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1, hours, mins, 0, 0).toISOString();
}

/** The sheet's Date column convention: "8/12" — no year, no leading zeros. */
export function formatSheetDate(d: Date): string {
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/**
 * Clamp a range into the workday window.
 *
 * Returns null when the range falls entirely outside it. Work genuinely does
 * happen after 3 PM; `allowOutside` exists so the reconstruction step can keep
 * such a block instead of silently deleting evidence of real work.
 */
export function clampToWorkday(
  startMin: number,
  endMin: number,
  policy: WorkdayPolicy = DEFAULT_WORKDAY,
  allowOutside = false,
): { startMin: number; endMin: number } | null {
  if (allowOutside) return { startMin, endMin };
  const s = Math.max(startMin, policy.startMin);
  const e = Math.min(endMin, policy.endMin);
  if (e <= s) return null;
  return { startMin: s, endMin: e };
}
