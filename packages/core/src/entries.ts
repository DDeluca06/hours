// ---------------------------------------------------------------------------
// Blocks → sheet rows.
//
// An Entry is one row of the Hours sheet, in the sheet's own conventions: Date
// as "8/12", Hours as a "h:mm:ss" duration, Activity from the fixed taxonomy,
// Notes carrying the clock ranges plus a short description. Entries carry a
// status so nothing reaches the shared sheet without review — draft → approved
// → pushed, one direction only.
// ---------------------------------------------------------------------------

import { formatClockRanges, formatMinutesAsDuration, type ClockRange } from './duration.js';
import type { InferredBlock } from './blocks.js';
import { isActivity, type Activity } from './taxonomy.js';
import { appendTaskMarker } from './task-provenance.js';
import { formatSheetDate, localDayKey } from './workday.js';

export type EntryStatus = 'draft' | 'approved' | 'pushed' | 'voided';

export interface Entry {
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  /** Who the row is for — matches the sheet's Person column. */
  person: string;
  projectKey: string;
  minutes: number;
  activity: Activity;
  /** Clock ranges the minutes came from; may be empty for a manual bulk log. */
  ranges: ClockRange[];
  /** Free text appended after the ranges, behind a " | ". */
  description?: string;
  status: EntryStatus;
  /** Inference reasoning and task attribution history. Never pushed. */
  provenance?: string;
  /**
   * sourceIds of the signals this entry was inferred from. Kept so a discarded
   * draft can hand its signals back to the pool rather than burying that time.
   * Absent on a manually logged entry.
   */
  signalIds?: string[];
  /**
   * OpenProject work package id (e.g. "136") the minutes were logged against.
   * Optional: not every entry belongs to a task.
   */
  taskId?: string;
  /**
   * Why a `pushed` entry was struck (`pushed → voided`, the only transition
   * into this status). Required whenever `status === 'voided'`; absent
   * otherwise. The row itself is never deleted — this is the audit trail.
   */
  voidReason?: string;
  /**
   * Id of the entry that already covers this one's work, when voiding because
   * it duplicates another entry rather than because it was simply wrong.
   */
  supersededBy?: string;
}

/**
 * The columns the writer appends, in sheet order. `project` is only ever
 * written on a tab that has a Project column (currently just "Inc Ops");
 * `buildRowCells` drops it on every other tab the same way it already drops
 * `notes` on a tab with no Notes column.
 */
export interface SheetRow {
  date: string;
  person: string;
  hours: string;
  activity: string;
  project: string;
  notes: string;
}

export function entryFromBlock(
  block: InferredBlock,
  day: string,
  person: string,
  projectKey: string,
): Entry {
  const entry: Entry = {
    day,
    person,
    projectKey,
    minutes: block.minutes,
    activity: block.activity,
    ranges: [{ startMin: block.startMin, endMin: block.endMin }],
    status: 'draft',
    provenance: `${block.reason} [${block.signalIds.length} signal(s), confidence ${block.confidence.toFixed(2)}]`,
    signalIds: [...block.signalIds],
  };
  const description = summarizeSubjects(block.subjects);
  if (description) entry.description = description;
  if (block.taskId !== undefined) {
    // The sheet never sees provenance (Notes come from ranges + description),
    // so the mention is for the reviewer alone: it names where the task link
    // came from, so "why is this on #136?" is answerable at review time.
    entry.taskId = block.taskId;
    entry.provenance = appendTaskMarker(entry.provenance, block.taskId, 'refs');
  }
  return entry;
}

/**
 * Subjects that describe the harness session, not the work: raw prompts
 * ("Let's ..."), interrupted-marker lines, and continuation headers. They are
 * the most common subject on agent-driven days and say nothing about what was
 * done, so they never make it into a Notes cell. When every subject is chatter
 * the description is left undefined and the review step asks for one instead.
 */
const CHATTER: RegExp[] = [/^let'?s\b/i, /^\[request /i, /^this session is being continued/i];

/**
 * Compress a run's subjects into one short Notes tail.
 *
 * Commit subjects are the best free description of what was actually done, but
 * a wall of them is unreadable in a spreadsheet cell — take the first two, drop
 * the Conventional Commit prefix, and count the rest.
 */
export function summarizeSubjects(subjects: readonly string[], max = 2): string | undefined {
  if (subjects.length === 0) return undefined;
  const cleaned = subjects
    .map((s) => s.replace(/^\w+(?:\([^)]*\))?!?:\s*/, '').trim())
    .filter(Boolean)
    .filter((s) => !CHATTER.some((re) => re.test(s)));
  if (cleaned.length === 0) return undefined;
  const head = cleaned.slice(0, max).join('; ');
  const rest = cleaned.length - max;
  return rest > 0 ? `${head} (+${rest} more)` : head;
}

/**
 * Render an Entry into the exact cells to append.
 *
 * `projectLabel` is resolved by the caller from the entry's `projectKey`
 * (`ProjectDef.sheetProjectLabel`) — this function stays pure/config-free, so
 * it just places whatever string it's handed. Defaults to `''`, which
 * `buildRowCells` never writes on a tab with no Project column anyway.
 */
export function toSheetRow(
  entry: Entry,
  date = new Date(`${entry.day}T12:00:00`),
  projectLabel = '',
): SheetRow {
  const rangeText = formatClockRanges(entry.ranges);
  // The sheet has no task column; Notes is the only slot, so the ref goes at
  // the front, same as clock ranges. Trimmed: with no range and no
  // description the cell is exactly "[#136]", not "[#136] ".
  const ref = entry.taskId ? `[#${entry.taskId}] ` : '';
  const notes = (ref + [rangeText, entry.description].filter(Boolean).join(' | ')).trim();
  return {
    date: formatSheetDate(date),
    person: entry.person,
    hours: formatMinutesAsDuration(entry.minutes),
    activity: entry.activity,
    project: projectLabel,
    notes,
  };
}

/** What an entry with no work package costs; see `validateEntries`. */
export type TaskPolicy = 'off' | 'warn' | 'error';

export interface ValidationIssue {
  severity: 'error' | 'warning';
  message: string;
}

/**
 * Check an entry set before it can be pushed.
 *
 * Errors block the push; warnings are printed and require an explicit
 * confirmation. The distinction matters because a legitimately long day is a
 * warning, but an unknown activity would quietly break the tab's pivot table
 * and so is an error.
 */
export function validateEntries(
  entries: readonly Entry[],
  opts: {
    contractHoursRemaining?: number;
    maxDayMinutes?: number;
    /**
     * What an entry with no work package costs. 'off' for a project that is not
     * in OpenProject at all; 'warn' or 'error' where every hour must be
     * attributed — a task-less push logs nothing to OpenProject.
     */
    taskPolicy?: TaskPolicy | ((projectKey: string) => TaskPolicy);
  } = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const maxDay = opts.maxDayMinutes ?? 10 * 60;
  // A voided entry keeps its row for the audit trail, but it never counts
  // toward totals, sanity-limit warnings, or overlap checks — that's the
  // whole point of voiding rather than deleting it.
  entries = entries.filter((e) => e.status !== 'voided');

  for (const e of entries) {
    if (!isActivity(e.activity)) {
      issues.push({
        severity: 'error',
        message: `"${e.activity}" is not one of the sheet's activities — it would break the tab's pivot table`,
      });
    }
    if (e.minutes <= 0) {
      issues.push({ severity: 'error', message: `${e.day} ${e.activity}: non-positive duration` });
    }
    if (!e.person.trim()) {
      issues.push({ severity: 'error', message: `${e.day} ${e.activity}: missing person` });
    }
    if (e.minutes % 15 !== 0) {
      issues.push({
        severity: 'warning',
        message: `${e.day} ${e.activity}: ${e.minutes}m is not a multiple of 15, unlike every existing row`,
      });
    }
  }

  const policyOf = (key: string): TaskPolicy =>
    typeof opts.taskPolicy === 'function' ? opts.taskPolicy(key) : (opts.taskPolicy ?? 'off');
  for (const level of ['error', 'warn'] as const) {
    const bare = entries.filter((e) => !e.taskId && policyOf(e.projectKey) === level);
    if (bare.length === 0) continue;
    const minutes = bare.reduce((s, e) => s + e.minutes, 0);
    issues.push({
      severity: level === 'error' ? 'error' : 'warning',
      message: `${bare.length} entr${bare.length === 1 ? 'y has' : 'ies have'} no work package (${(minutes / 60).toFixed(2)}h) — nothing will be logged to OpenProject for ${bare.length === 1 ? 'it' : 'them'}; attach one with edit_entry/--task first`,
    });
  }

  const byDayPerson = new Map<string, number>();
  for (const e of entries) {
    const k = `${e.day}|${e.person}`;
    byDayPerson.set(k, (byDayPerson.get(k) ?? 0) + e.minutes);
  }
  for (const [k, mins] of byDayPerson) {
    if (mins > maxDay) {
      const [day, person] = k.split('|');
      issues.push({
        severity: 'warning',
        message: `${person} logs ${(mins / 60).toFixed(2)}h on ${day} — over the ${maxDay / 60}h sanity limit`,
      });
    }
  }

  const overlaps = findOverlaps(entries);
  for (const o of overlaps) {
    issues.push({ severity: 'warning', message: o });
  }

  if (opts.contractHoursRemaining !== undefined) {
    const total = entries.reduce((s, e) => s + e.minutes, 0) / 60;
    if (total > opts.contractHoursRemaining) {
      issues.push({
        severity: 'warning',
        message: `pushing ${total.toFixed(2)}h exceeds the ${opts.contractHoursRemaining.toFixed(2)}h left on the contract`,
      });
    }
  }

  return issues;
}

/** Same person, same day, overlapping clock ranges — usually a double-log. */
function findOverlaps(entries: readonly Entry[]): string[] {
  const out: string[] = [];
  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    const k = `${e.day}|${e.person}`;
    const g = groups.get(k);
    if (g) g.push(e);
    else groups.set(k, [e]);
  }
  for (const [k, group] of groups) {
    const flat = group.flatMap((e) => e.ranges.map((r) => ({ r, e })));
    flat.sort((a, b) => a.r.startMin - b.r.startMin);
    for (let i = 1; i < flat.length; i++) {
      const prev = flat[i - 1];
      const cur = flat[i];
      if (prev && cur && cur.r.startMin < prev.r.endMin) {
        const minutes = Math.min(prev.r.endMin, cur.r.endMin) - cur.r.startMin;
        // Cross-project overlap is named as what it is. Two per-project timers
        // left running together bill the same wall-clock minutes to both
        // contracts, and each one measures from its own start so neither can
        // notice; this line is the last place before the sheet where someone can.
        const across =
          prev.e.projectKey === cur.e.projectKey
            ? ''
            : ` — the same ${minutes}m is billed to both ${prev.e.projectKey} and ${cur.e.projectKey}`;
        out.push(
          `${k.replace('|', ' ')}: "${prev.e.activity}" and "${cur.e.activity}" overlap by ${minutes}m${across}`,
        );
      }
    }
  }
  return out;
}

export { localDayKey };
