// ---------------------------------------------------------------------------
// OpenProject time write-through: retry and take-back.
//
// A push appends the sheet row first and logs OpenProject time second, and the
// second step can fail on its own (network, a 422 on a closed package). The
// entry is already `pushed` by then, so a plain re-run of `push` never selects it
// again and its minutes stayed on the sheet only. `syncOpenProjectTime` is the
// missing retry: it finds pushed entries that carry a task but have no
// recorded OpenProject time entry (PushLog is the ledger) and writes them.
//
// `retractOpenProjectTime` is the other half: a voided sheet row must not leave
// its hours on the work package.
// ---------------------------------------------------------------------------

import { loadConfig } from '@hours/config';
import { clockStartInstant } from '@hours/core';
import {
  createTimeEntry,
  deleteTimeEntry,
  getWorkPackage,
} from '@hours/connector-openproject';
import { listEntries, listOpenProjectTimeEntries, logPush, type StoredEntry } from '@hours/lib-db';

export interface OpenProjectSyncResult {
  /** Pushed entries with a task and no OpenProject time entry yet. */
  pending: StoredEntry[];
  written: { entryId: string; timeEntryId: string }[];
  failures: { entryId: string; message: string }[];
  warnings: string[];
}

export interface SyncOptions {
  /** Report what would be written; touch nothing. */
  dryRun?: boolean;
  /** Limit to one local day, YYYY-MM-DD. */
  day?: string;
  /** Limit to these entry ids. */
  entryIds?: readonly string[];
}

export async function syncOpenProjectTime(opts: SyncOptions = {}): Promise<OpenProjectSyncResult> {
  const cfg = loadConfig();
  const { url, apiKey } = cfg.openproject;
  const result: OpenProjectSyncResult = { pending: [], written: [], failures: [], warnings: [] };
  if (!url || !apiKey) {
    result.warnings.push('OpenProject is not configured — nothing to sync');
    return result;
  }

  const pushed = await listEntries({ status: 'pushed', ...(opts.day ? { day: opts.day } : {}) });
  const only = opts.entryIds ? new Set(opts.entryIds) : null;
  const withTask = pushed.filter((e) => e.taskId !== undefined && (!only || only.has(e.id)));
  // Without the ledger we cannot prove what already landed, and a guess would
  // double-log minutes — so a read failure here propagates instead of degrading.
  const prior = await listOpenProjectTimeEntries(withTask.map((e) => e.id));
  result.pending = withTask.filter((e) => !prior.has(e.id));
  if (opts.dryRun) return result;

  // Cached per task: a day of entries on one package should cost one lookup.
  const projectOfTask = new Map<string, string | null>();
  for (const e of result.pending) {
    if (e.taskId === undefined) continue;

    // A work package filed under a different project than the entry's is almost
    // always a mistyped ref. Warn rather than block: a package can legitimately
    // live in a child project of the mapped one.
    try {
      if (!projectOfTask.has(e.taskId)) {
        projectOfTask.set(e.taskId, (await getWorkPackage({ url, apiKey, id: e.taskId })).projectIdentifier);
      }
      const expected = cfg.openproject.projects?.[e.projectKey];
      const actual = projectOfTask.get(e.taskId);
      if (expected && actual && actual !== expected) {
        result.warnings.push(
          `#${e.taskId} belongs to OpenProject project "${actual}", but ${e.projectKey} maps to "${expected}" (entry ${e.id.slice(-6)})`,
        );
      }
    } catch {
      // The write below reports a missing package with a better message.
    }

    try {
      const te = await createTimeEntry({
        url,
        apiKey,
        workPackage: e.taskId,
        minutes: e.minutes,
        spentOn: e.day,
        startTime: clockStartInstant(e.day, e.ranges[0]?.startMin ?? cfg.workday.startMin),
        ...(e.description ? { comment: e.description } : {}),
      });
      result.written.push({ entryId: e.id, timeEntryId: te.id });
      // Logged one at a time: if the process dies mid-batch, what already landed
      // is on the ledger and a re-run will not write it twice.
      await logPush({
        projectKey: e.projectKey,
        sheetTab: 'openproject-sync',
        entryIds: [e.id],
        minutes: 0,
        ok: true,
        openProjectTimeEntries: [{ entryId: e.id, timeEntryId: te.id }],
      });
    } catch (err) {
      result.failures.push({ entryId: e.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/**
 * Delete the OpenProject time entry this tool logged for `entryId`, if any.
 * Returns what happened as a one-line message for the caller to print; never
 * throws, because it runs after a void that already succeeded on the sheet.
 */
export async function retractOpenProjectTime(entryId: string): Promise<string | null> {
  try {
    const { url, apiKey } = loadConfig().openproject;
    const timeEntryId = (await listOpenProjectTimeEntries([entryId])).get(entryId);
    if (timeEntryId === undefined) return null;
    if (!url || !apiKey) {
      return `OpenProject time entry ${timeEntryId} was NOT deleted (OpenProject not configured) — remove it by hand`;
    }
    const removed = await deleteTimeEntry({ url, apiKey, id: timeEntryId });
    return removed
      ? `deleted OpenProject time entry ${timeEntryId}`
      : `OpenProject time entry ${timeEntryId} was already gone`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `could not delete the OpenProject time entry: ${message} — remove it by hand`;
  }
}
