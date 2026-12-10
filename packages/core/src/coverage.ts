// ---------------------------------------------------------------------------
// Work-package coverage.
//
// OpenProject policy is that every work package has its time attributed, so the
// number that matters is how many minutes carry a `taskId` and which entries
// don't. Pure: callers pass whatever entry set they want measured.
// ---------------------------------------------------------------------------

import { formatMinutesShort } from './duration.js';
import type { Entry } from './entries.js';
import { TASK_MARKERS } from './task-provenance.js';

export type TaskAttribution = 'detected' | 'declared' | 'manual' | 'unknown' | 'none';

const TRAILING_TASK_MARKER = new RegExp(
  `(?:^|; )task #(\\d+) (${TASK_MARKERS.refs}|${TASK_MARKERS.branch}|${TASK_MARKERS.declared}|${TASK_MARKERS.manual})$`,
);
const LEGACY_REFS_MARKER = new RegExp(`, task #(\\d+) ${TASK_MARKERS.refs}$`);

export function taskAttribution(e: Pick<Entry, 'taskId' | 'provenance'>): TaskAttribution {
  if (!e.taskId) return 'none';
  const provenance = e.provenance ?? '';
  const marker = TRAILING_TASK_MARKER.exec(provenance) ?? LEGACY_REFS_MARKER.exec(provenance);
  // Legacy timer/log rows and task-only pushed attaches provide no origin we can trust.
  if (marker === null) return 'unknown';
  if (marker[1] !== e.taskId || marker[2] === TASK_MARKERS.manual) return 'manual';
  return marker[2] === TASK_MARKERS.declared ? 'declared' : 'detected';
}

interface AttributionMinutes {
  detectedMinutes: number;
  declaredMinutes: number;
  manualMinutes: number;
  unknownMinutes: number;
}

function emptyAttributionMinutes(): AttributionMinutes {
  return { detectedMinutes: 0, declaredMinutes: 0, manualMinutes: 0, unknownMinutes: 0 };
}

export function formatTaskAttribution(minutes: AttributionMinutes): string {
  return [
    `detected ${formatMinutesShort(minutes.detectedMinutes)}`,
    `declared ${formatMinutesShort(minutes.declaredMinutes)}`,
    `manual ${formatMinutesShort(minutes.manualMinutes)}`,
    `unknown ${formatMinutesShort(minutes.unknownMinutes)}`,
  ].join(' · ');
}

export interface DayCoverage extends AttributionMinutes {
  day: string;
  totalMinutes: number;
  taskMinutes: number;
}

export interface TaskCoverage<E extends Entry = Entry> extends AttributionMinutes {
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
  const attribution = emptyAttributionMinutes();
  let totalMinutes = 0;
  let taskMinutes = 0;
  for (const e of live) {
    const d = days.get(e.day) ?? {
      day: e.day, totalMinutes: 0, taskMinutes: 0, ...emptyAttributionMinutes(),
    };
    d.totalMinutes += e.minutes;
    totalMinutes += e.minutes;
    const source = taskAttribution(e);
    if (source !== 'none') {
      d.taskMinutes += e.minutes;
      taskMinutes += e.minutes;
      d[`${source}Minutes`] += e.minutes;
      attribution[`${source}Minutes`] += e.minutes;
    }
    days.set(e.day, d);
  }
  return {
    totalMinutes,
    taskMinutes,
    ...attribution,
    ratio: totalMinutes === 0 ? 1 : taskMinutes / totalMinutes,
    byDay: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    untasked: live
      .filter((e) => !e.taskId)
      .sort((a, b) => b.day.localeCompare(a.day) || b.minutes - a.minutes),
  };
}
