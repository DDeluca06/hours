// ---------------------------------------------------------------------------
// Work-package coverage.
//
// OpenProject policy is that every work package has its time attributed, so the
// number that matters is how many minutes carry a `taskId` and which entries
// don't. Pure: callers pass whatever entry set they want measured.
// ---------------------------------------------------------------------------

import type { Entry } from './entries.js';

export interface DayCoverage {
  day: string;
  totalMinutes: number;
  taskMinutes: number;
}

export interface TaskCoverage<E extends Entry = Entry> {
  totalMinutes: number;
  taskMinutes: number;
  /** Share of minutes with a task, 0–1; 1 when there are no minutes at all. */
  ratio: number;
  byDay: DayCoverage[];
  /** The entries with no task, newest day first, largest first within a day. */
  untasked: E[];
}

/** Minutes with and without a work package. Voided entries never count. */
export function taskCoverage<E extends Entry>(entries: readonly E[]): TaskCoverage<E> {
  const live = entries.filter((e) => e.status !== 'voided');
  const days = new Map<string, DayCoverage>();
  let totalMinutes = 0;
  let taskMinutes = 0;
  for (const e of live) {
    const d = days.get(e.day) ?? { day: e.day, totalMinutes: 0, taskMinutes: 0 };
    d.totalMinutes += e.minutes;
    totalMinutes += e.minutes;
    if (e.taskId) {
      d.taskMinutes += e.minutes;
      taskMinutes += e.minutes;
    }
    days.set(e.day, d);
  }
  return {
    totalMinutes,
    taskMinutes,
    ratio: totalMinutes === 0 ? 1 : taskMinutes / totalMinutes,
    byDay: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    untasked: live
      .filter((e) => !e.taskId)
      .sort((a, b) => b.day.localeCompare(a.day) || b.minutes - a.minutes),
  };
}
