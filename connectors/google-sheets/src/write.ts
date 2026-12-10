// ---------------------------------------------------------------------------
// Appending rows, and — for `void_entry` alone, with explicit operator sign-off
// — editing one already there.
//
// Everything except `voidRowInPlace` is append-only, bounded to the tab's data
// columns, never an update or delete, and re-reads the tab first to refuse
// duplicates. There is no "sync" here — a row that is wrong after a push gets
// fixed in the sheet by a human, and `hours pull` will show the difference.
//
// `voidRowInPlace` is the one deliberate exception. A notes-only correction row
// left the sheet's own Hours sum wrong until a human read the note and did the
// arithmetic by hand — not what voiding a duplicate is supposed to buy. It
// edits exactly two cells on the row the entry was originally pushed to
// (found through the entry's own stored `sheetRange`, never by re-matching
// content), zeroing Hours and prefixing Notes, and touches nothing else in the
// tab — no row insertion or deletion, so nothing shifts and no other row's
// position or `sheetRange` pointer is disturbed.
// ---------------------------------------------------------------------------

import { isActivity, toSheetRow, type Entry } from '@hours/core';
import { getSheets } from './client.js';
import { appendRange, buildRowCells, colLetter, quoteTab, type TabLayout } from './layout.js';
import { minutesFor, readTab, sameSheetDate, sheetDateWithYear, type ExistingRow } from './read.js';

export interface AppendResult {
  /** The A1 range the API reports the rows landed in. */
  updatedRange: string;
  rowCount: number;
  minutes: number;
}

export interface DuplicateWarning {
  entryIndex: number;
  message: string;
}

/**
 * Look for rows already in the sheet that this push would duplicate.
 *
 * Matching on person + date + activity + duration, since that combination is
 * what a re-run of the same reconstruction would produce. Returns warnings, not
 * errors: a genuine second Client Meeting of the same length on the same day is
 * possible, just worth a confirmation.
 */
export function findDuplicates(
  entries: readonly Entry[],
  existing: readonly ExistingRow[],
): DuplicateWarning[] {
  const out: DuplicateWarning[] = [];
  entries.forEach((e, i) => {
    const row = toSheetRow(e);
    // Compared against the entry's full day, not the bare "M/D" that gets
    // written: the tab holds rows from previous years, and 2/26/25 is not a
    // duplicate of an entry for 2/26/26.
    const day = sheetDateWithYear(e.day);
    const hit = existing.find(
      (r) =>
        r.person.toLowerCase() === e.person.toLowerCase() &&
        sameSheetDate(r.dateText, day) &&
        r.activity.toLowerCase() === e.activity.toLowerCase() &&
        r.minutes === e.minutes,
    );
    if (hit) {
      out.push({
        entryIndex: i,
        message: `row ${hit.sheetRow} already logs ${row.date} ${e.person} ${e.activity} ${row.hours}`,
      });
    }
  });
  return out;
}

export interface PushOptions {
  spreadsheetId: string;
  tabTitle: string;
  entries: readonly Entry[];
  /**
   * Value for the tab's Project column, when it has one — every entry in one
   * call shares a tab (and, per the caller's own grouping, a single
   * `projectKey`), so one label covers the whole batch. `buildRowCells`
   * ignores it on a tab with no Project column.
   */
  projectLabel?: string;
  /** Append even when a matching row already exists. */
  allowDuplicates?: boolean;
  /**
   * A tab already read by the caller, reused instead of re-reading it.
   *
   * Only for previews: a caller that needs the tab for something else (the
   * contract-hours ceiling) would otherwise pay a second round trip for the
   * same bytes. `pushEntries` deliberately never passes this — the append
   * target and the duplicate check must come from a fresh read.
   */
  tab?: { layout: TabLayout; rows: readonly ExistingRow[] };
}

export interface PushPreview {
  layout: TabLayout;
  cells: string[][];
  duplicates: DuplicateWarning[];
  /** Minutes this person already has on the affected days. */
  existingByDay: Map<string, number>;
  minutes: number;
  /** Highest sheet row holding real data — the append goes right below it. */
  lastRealRow: number;
}

/**
 * Where the real data ends: the last parsed row (one that has a date and a
 * person). Stray cells parked below — dropdown leftovers, notes — do not count;
 * an append must land right after the data, not after the sheet's last scribble.
 */
export function lastRealRow(rows: readonly ExistingRow[], headerRow: number): number {
  let last = headerRow;
  for (const r of rows) {
    // A dated cell with no person is a dropdown leftover, not data — counting
    // it would drag the append target below the sheet's scribbles.
    if (!r.dateText || !r.person) continue;
    if (r.sheetRow > last) last = r.sheetRow;
  }
  return last;
}

/** Build exactly what would be appended, without appending it. */
export async function previewPush(opts: PushOptions): Promise<PushPreview> {
  for (const e of opts.entries) {
    if (!isActivity(e.activity)) {
      throw new Error(
        `refusing to push "${e.activity}": not one of the sheet's activities, and it would break the tab's pivot table`,
      );
    }
    if (!e.person.trim()) throw new Error('refusing to push a row with no Person');
    if (e.minutes <= 0) throw new Error(`refusing to push a ${e.minutes}-minute row`);
  }

  const { layout, rows } = opts.tab ?? (await readTab(opts.spreadsheetId, opts.tabTitle));
  const cells = opts.entries.map((e) =>
    buildRowCells(layout, toSheetRow(e, undefined, opts.projectLabel)),
  );
  const duplicates = findDuplicates(opts.entries, rows);

  const existingByDay = new Map<string, number>();
  for (const e of opts.entries) {
    // Keyed by the displayed "M/D" but queried with the year, same reason as
    // the duplicate check above.
    const date = toSheetRow(e).date;
    if (!existingByDay.has(date)) {
      existingByDay.set(date, minutesFor(rows, e.person, sheetDateWithYear(e.day)));
    }
  }

  return {
    layout,
    cells,
    duplicates,
    existingByDay,
    minutes: opts.entries.reduce((s, e) => s + e.minutes, 0),
    lastRealRow: lastRealRow(rows, layout.headerRow),
  };
}

/**
 * Append the entries to their tab.
 *
 * `INSERT_ROWS` rather than `OVERWRITE`: overwrite would reuse blank cells below
 * the data block, and several tabs have unrelated content parked down there.
 * `USER_ENTERED` so the Hours strings are stored as real durations the tab's
 * pivot tables can sum, not as text.
 */
/**
 * Pull the 1-indexed row bounds out of an A1 range like `'North10AI'!A132:E132`
 * (single row) or `'North10AI'!A110:E127` (a batch push of several entries in
 * one call — `markPushed` stamps the *whole* append's range onto every entry
 * in the batch, so a batch-pushed entry's own `sheetRange` is not one row).
 * `voidRowInPlace` uses the bounds either directly, when they name one row, or
 * as the search window for content-matching when they don't.
 */
export function rowRangeFromRange(range: string): { start: number; end: number } {
  const m = /![A-Z]+(\d+):[A-Z]+(\d+)$/.exec(range);
  if (!m) throw new Error(`"${range}" is not a row-bounded A1 range`);
  return { start: Number(m[1]), end: Number(m[2]) };
}

export interface VoidInPlaceOptions {
  spreadsheetId: string;
  tabTitle: string;
  /**
   * The entry's own stored `sheetRange` from when it was pushed. Spans one row
   * for a solo push; spans the whole batch's rows when the entry was pushed
   * together with others in one call, in which case `match` finds which row
   * inside that span is actually this entry's.
   */
  sheetRange: string;
  /**
   * Verifies the row `sheetRange` points at is actually this entry's, and
   * locates it elsewhere in the tab if the stored range no longer matches —
   * required even for a single-row range. A solo push's row is not immune to
   * drifting: another push's `INSERT_ROWS` lands wherever *that* push's own
   * `lastRealRow` was at the time, which can be above an earlier entry's row
   * if two pushes race or the tab gets reordered by hand, shifting the
   * earlier entry down without anything updating its stored `sheetRange`.
   */
  match: { day: string; person: string; activity: string; minutes: number };
  voidReason: string;
}

export interface VoidInPlaceResult {
  /** The single-cell A1 range of the Hours cell that was zeroed. */
  updatedRange: string;
  previousHours: string;
  previousNotes: string;
}

/**
 * Zero a pushed row's Hours cell and prefix its Notes cell with a void marker,
 * in place — the one operation in this file that is not append-only. Reads
 * both cells first so the caller can log what was there, and so a `voidReason`
 * accidentally run twice is visible rather than silently compounding markers
 * (the caller decides what to do about it; this function does not guess).
 *
 * Deliberately narrow even so: only the Hours and Notes cells move, via a
 * `values.batchUpdate` naming those two cells by their own column — never a
 * whole-row write, an insert, or a delete, so no other row's position shifts
 * and the tab's pivot tables never see a different row count.
 */
export async function voidRowInPlace(opts: VoidInPlaceOptions): Promise<VoidInPlaceResult> {
  const { layout, rows } = await readTab(opts.spreadsheetId, opts.tabTitle);
  const { start, end } = rowRangeFromRange(opts.sheetRange);
  const row = locateRow(rows, start, end, opts.match, opts.sheetRange, layout.headerRow);
  if (row <= layout.headerRow) {
    throw new Error(`refusing to edit row ${row} — at or above "${layout.tabTitle}"'s header row`);
  }

  const tab = quoteTab(layout.tabTitle);
  const hoursCell = `${tab}!${colLetter(layout.hoursCol)}${row}`;
  const notesCell = layout.notesCol !== null ? `${tab}!${colLetter(layout.notesCol)}${row}` : null;

  const sheets = getSheets();
  const hoursRead = await sheets.spreadsheets.values.get({
    spreadsheetId: opts.spreadsheetId,
    range: hoursCell,
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const previousHours = hoursRead.data.values?.[0]?.[0] ?? '';

  let previousNotes = '';
  const data: { range: string; values: string[][] }[] = [{ range: hoursCell, values: [['0:00:00']] }];
  if (notesCell) {
    const notesRead = await sheets.spreadsheets.values.get({
      spreadsheetId: opts.spreadsheetId,
      range: notesCell,
      valueRenderOption: 'FORMATTED_VALUE',
    });
    previousNotes = notesRead.data.values?.[0]?.[0] ?? '';
    data.push({ range: notesCell, values: [[`[VOIDED — ${opts.voidReason}] ${previousNotes}`.trim()]] });
  }

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: opts.spreadsheetId,
    requestBody: { valueInputOption: 'USER_ENTERED', data },
  });

  return { updatedRange: hoursCell, previousHours, previousNotes };
}

/**
 * Resolve `sheetRange` to the one real row to edit, always verified against
 * the entry's own day/person/activity/minutes — never by trusting the range
 * alone, single row or not. A stored range can go stale even for a solo
 * push, not just a batch one: another push's `INSERT_ROWS` inserts wherever
 * *that* push's own `lastRealRow` read landed, which shifts every row below
 * it down without touching those rows' already-stored `sheetRange` values.
 *
 * Confirmed against the real sheet, not hypothetical: a 5-row batch stored
 * as `North10AI!A75:E79` turned up unedited, uniquely matching, at rows
 * 86-90 instead — an 11-row shift from other pushes landing above it after
 * the fact. So when the stored window comes up empty, fall back to a search
 * of the whole tab — but never relax the zero-or-one-match rule, since that
 * rule is what makes the fallback safe to widen at all.
 */
function locateRow(
  rows: readonly ExistingRow[],
  start: number,
  end: number,
  match: VoidInPlaceOptions['match'],
  sheetRange: string,
  headerRow: number,
): number {
  try {
    return findRowInBatch(rows, start, end, match, sheetRange);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.startsWith('no row in ')) throw err;
    const last = lastRealRow(rows, headerRow);
    return findRowInBatch(rows, headerRow + 1, last, match, `the whole tab (rows ${headerRow + 1}-${last}, stored range ${sheetRange} did not match)`);
  }
}

/**
 * Find the one row inside a row span that matches an entry's own
 * day/person/activity/minutes. Throws rather than guessing on zero or more
 * than one match — two identical rows for the same entry should not exist,
 * so an ambiguous result means the search window or the match fields are
 * wrong, not that either candidate is safe to pick.
 */
export function findRowInBatch(
  rows: readonly ExistingRow[],
  start: number,
  end: number,
  match: { day: string; person: string; activity: string; minutes: number } | undefined,
  sheetRange: string,
): number {
  if (!match) {
    throw new Error(
      `"${sheetRange}" spans rows ${start}-${end} — ` +
        'need day/person/activity/minutes to find which row is this entry\'s',
    );
  }
  const wantDate = sheetDateWithYear(match.day);
  const candidates = rows.filter(
    (r) =>
      r.sheetRow >= start &&
      r.sheetRow <= end &&
      r.person.toLowerCase() === match.person.toLowerCase() &&
      r.activity.toLowerCase() === match.activity.toLowerCase() &&
      r.minutes === match.minutes &&
      sameSheetDate(r.dateText, wantDate),
  );
  if (candidates.length === 1) return (candidates[0] as ExistingRow).sheetRow;
  if (candidates.length === 0) {
    throw new Error(
      `no row in ${sheetRange} matches ${match.day} ${match.person} ${match.activity} ${match.minutes}m — ` +
        'the sheet may already have been hand-edited; check it before retrying',
    );
  }
  throw new Error(
    `${candidates.length} rows in ${sheetRange} match ${match.day} ${match.person} ${match.activity} ${match.minutes}m ` +
      `(rows ${candidates.map((c) => c.sheetRow).join(', ')}) — cannot tell which is this entry's`,
  );
}

/**
 * Blank a row's data cells (no delete, no shift) — for cleaning up a
 * notes-only correction row appended before `void_entry` edited in place.
 * Bounded to `[0, dataWidth)`, same as every append, so this can never reach
 * into a pivot table either. `sheetRange` must name a single row.
 */
export async function clearRow(spreadsheetId: string, tabTitle: string, sheetRange: string): Promise<void> {
  const { layout } = await readTab(spreadsheetId, tabTitle);
  const { start, end } = rowRangeFromRange(sheetRange);
  if (start !== end) throw new Error(`"${sheetRange}" is not a single-row range — refusing to clear a whole batch`);
  if (start <= layout.headerRow) {
    throw new Error(`refusing to clear row ${start} — at or above "${layout.tabTitle}"'s header row`);
  }
  const range = `${quoteTab(layout.tabTitle)}!A${start}:${colLetter(layout.dataWidth - 1)}${start}`;
  await getSheets().spreadsheets.values.clear({ spreadsheetId, range, requestBody: {} });
}

export async function pushEntries(opts: PushOptions): Promise<AppendResult> {
  // `tab` is dropped on purpose: a preview taken before the operator confirmed
  // may be minutes old, and both the append row and the duplicate check have to
  // reflect what is in the sheet at the moment of the write.
  const preview = await previewPush({
    spreadsheetId: opts.spreadsheetId,
    tabTitle: opts.tabTitle,
    entries: opts.entries,
    ...(opts.projectLabel !== undefined ? { projectLabel: opts.projectLabel } : {}),
    ...(opts.allowDuplicates !== undefined ? { allowDuplicates: opts.allowDuplicates } : {}),
  });

  if (preview.duplicates.length > 0 && !opts.allowDuplicates) {
    throw new Error(
      `refusing to push — the sheet already has matching rows:\n  ${preview.duplicates
        .map((d) => d.message)
        .join('\n  ')}\nRe-run with --allow-duplicates if these are genuinely separate.`,
    );
  }

  const range = appendRange(preview.layout, preview.lastRealRow);

  const res = await getSheets().spreadsheets.values.append({
    spreadsheetId: opts.spreadsheetId,
    range,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    includeValuesInResponse: false,
    requestBody: { values: preview.cells },
  });

  const updatedRange = res.data.updates?.updatedRange;
  if (!updatedRange) {
    throw new Error('append returned no updatedRange — treat the push as unconfirmed and check the sheet');
  }

  return {
    updatedRange,
    rowCount: res.data.updates?.updatedRows ?? preview.cells.length,
    minutes: preview.minutes,
  };
}
