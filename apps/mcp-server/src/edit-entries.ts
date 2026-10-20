// ---------------------------------------------------------------------------
// Entry edits, shared by `edit_entry` (one) and `edit_entries` (many).
//
// A day's cleanup used to cost one tool call per entry; a model faced with 36
// of them looped 36 times. The batch tool exists so that is one call, but each
// item is still applied independently: one bad id must not discard the other
// thirty-five, and the caller needs to see exactly which item failed and why.
//
// Dependencies are injected so the validation and partial-failure behaviour is
// testable without a database.
// ---------------------------------------------------------------------------

import { ACTIVITIES, activityListText, type Activity } from '@hours/core';
import type { StoredEntry } from '@hours/lib-db';

export interface EntryEdit {
  id: string;
  note?: string | undefined;
  activity?: string | undefined;
  minutes?: number | undefined;
  day?: string | undefined;
  taskId?: string | undefined;
}

export interface EditDeps {
  listEntries: () => Promise<StoredEntry[]>;
  updateEntry: (id: string, patch: EntryPatchShape) => Promise<StoredEntry>;
  /** Returns a failure message, or null when the task id is usable. */
  checkTaskId: (taskId: string) => Promise<string | null>;
  validDay: (raw: string) => boolean;
}

/** The subset of `updateEntry`'s patch this module produces. */
export interface EntryPatchShape {
  description?: string;
  activity?: Activity;
  minutes?: number;
  ranges?: { startMin: number; endMin: number }[];
  day?: string;
  taskId?: string | null;
}

export type EditOutcome =
  | { ok: true; id: string; entry: StoredEntry }
  | { ok: false; id: string; error: string };

/** Resolve a full or short id; an ambiguous short id is refused, never guessed. */
function resolveEntry(all: readonly StoredEntry[], id: string): StoredEntry | string {
  const exact = all.find((e) => e.id === id);
  if (exact) return exact;
  const matches = all.filter((e) => e.id.endsWith(id));
  if (matches.length > 1) {
    return `"${id}" matches ${matches.length} entries (${matches.map((m) => m.id.slice(-6)).join(', ')})`;
  }
  return matches[0] ?? `no entry matching "${id}"`;
}

/**
 * Apply one edit against an already-loaded entry list. Never throws for a bad
 * item — returns the failure so a batch can carry on.
 */
async function applyOne(
  deps: EditDeps,
  all: readonly StoredEntry[],
  edit: EntryEdit,
): Promise<EditOutcome> {
  const fail = (error: string): EditOutcome => ({ ok: false, id: edit.id, error });
  try {
    if (edit.day !== undefined && !deps.validDay(edit.day)) {
      return fail(`${edit.day} is not a YYYY-MM-DD day`);
    }
    const found = resolveEntry(all, edit.id);
    if (typeof found === 'string') return fail(found);

    const patch: EntryPatchShape = {};
    if (edit.note !== undefined) patch.description = edit.note;
    if (edit.activity !== undefined) {
      if (!ACTIVITIES.includes(edit.activity as Activity)) {
        return fail(
          `"${edit.activity}" is not a sheet activity — choose one of:\n${activityListText()}`,
        );
      }
      patch.activity = edit.activity as Activity;
    }
    if (edit.minutes !== undefined) {
      if (!Number.isInteger(edit.minutes) || edit.minutes <= 0) {
        return fail(`minutes must be a positive integer, got ${edit.minutes}`);
      }
      patch.minutes = edit.minutes;
      // Keep the clock range consistent with the new length, anchored at the
      // original start — otherwise Notes would contradict the Hours column.
      const first = found.ranges[0];
      if (first) {
        patch.ranges = [{ startMin: first.startMin, endMin: first.startMin + edit.minutes }];
      }
    }
    if (edit.day !== undefined) patch.day = edit.day;
    if (edit.taskId !== undefined) {
      if (edit.taskId === '') {
        // Empty string detaches — not every entry belongs to a task.
        patch.taskId = null;
      } else {
        const problem = await deps.checkTaskId(edit.taskId);
        if (problem !== null) return fail(problem);
        patch.taskId = edit.taskId;
      }
    }
    return { ok: true, id: edit.id, entry: await deps.updateEntry(found.id, patch) };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Apply edits in order. Each item is validated and written on its own, so a
 * failure is reported per item and never rolls back or blocks the others. Two
 * items naming the same entry both apply, the later one winning field by field.
 */
export async function applyEntryEdits(
  deps: EditDeps,
  edits: readonly EntryEdit[],
): Promise<EditOutcome[]> {
  // One listing for the whole batch; entries only change via our own writes,
  // and ids do not move, so resolving against the snapshot stays correct.
  const all = await deps.listEntries();
  const outcomes: EditOutcome[] = [];
  for (const edit of edits) outcomes.push(await applyOne(deps, all, edit));
  return outcomes;
}
