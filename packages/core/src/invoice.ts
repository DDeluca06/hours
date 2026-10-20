// ---------------------------------------------------------------------------
// Invoice math.
//
// Turns logged minutes into money at a flat hourly rate, and separates our
// hours from everyone else's on the same tab — the two engagements are billed
// off shared spreadsheets that the whole team writes into, so "what is this
// month worth" and "how much of it is ours" are different questions and both
// get asked at invoice time.
//
// Pure, like the rest of this package: the caller supplies rows already read
// from wherever they live. Nothing here knows about Google, SQLite, or which
// rows fell in the month — that filtering happens where the date format is
// known, because only the sheet reader knows that "8/12" may carry no year.
// ---------------------------------------------------------------------------

/** Flat billing rate for both engagements, in dollars per hour. */
export const DEFAULT_RATE_USD_PER_HOUR = 20;

/** One row of billable time, already narrowed to the invoice period. */
export interface BillableRow {
  person: string;
  /** Null is an unparsable Hours cell. Counted nowhere, reported separately. */
  minutes: number | null;
}

export interface InvoiceProjectInput {
  /** Short project key, e.g. "north10". */
  key: string;
  /** Display label — the sheet tab title, normally. */
  label: string;
  rows: readonly BillableRow[];
}

export interface InvoiceInput {
  /** Period label, YYYY-MM. Carried through for display; no math depends on it. */
  month: string;
  rateUsdPerHour: number;
  /** Whose hours count as "ours". Matched case-insensitively. */
  person: string;
  projects: readonly InvoiceProjectInput[];
}

export interface InvoiceLine {
  /** First-seen spelling, so the label matches the sheet the reader will check. */
  person: string;
  minutes: number;
  amountCents: number;
  /** True when this line is the invoicing person. */
  ours: boolean;
}

export interface ProjectInvoice {
  key: string;
  label: string;
  minutes: number;
  amountCents: number;
  oursMinutes: number;
  oursAmountCents: number;
  /** Rows whose Hours cell could not be read, so a gap is visible not silent. */
  unparsedRows: number;
  /** Descending by minutes. */
  byPerson: InvoiceLine[];
}

export interface Invoice {
  month: string;
  rateUsdPerHour: number;
  person: string;
  totalMinutes: number;
  oursMinutes: number;
  othersMinutes: number;
  totalAmountCents: number;
  oursAmountCents: number;
  othersAmountCents: number;
  /** Our minutes as a fraction of the total, 0 when nothing was logged. */
  oursShare: number;
  unparsedRows: number;
  byProject: ProjectInvoice[];
  /** Across all projects, descending by minutes. */
  byPerson: InvoiceLine[];
}

/**
 * Minutes → cents at an hourly rate, rounded half-up.
 *
 * Cents, not dollars, and integers all the way through: an invoice assembled
 * from floating-point dollars lands a cent off its own line items often enough
 * to matter, and the person reading it has no way to tell that from a real
 * disagreement about hours.
 */
export function amountCents(minutes: number, rateUsdPerHour: number): number {
  return Math.round((minutes / 60) * rateUsdPerHour * 100);
}

/** 123456 → "$1,234.56". */
export function formatUsd(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

/** Minutes as decimal hours, the unit an invoice is read in. */
export function billableHours(minutes: number): number {
  return Math.round((minutes / 60) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Invoice periods.
//
// Two cadences actually get billed: a full calendar month, or a semi-monthly
// half (1st–15th, 16th–end of month). Both resolve from the same `YYYY-MM`
// the rest of this module already takes, so a caller never juggles a second
// date format just to say "the first half of August".
// ---------------------------------------------------------------------------

export type InvoicePeriodKind = 'monthly' | 'first-half' | 'second-half';

export interface InvoicePeriod {
  kind: InvoicePeriodKind;
  year: number;
  /** 1-12. */
  month: number;
  startDay: number;
  /** Inclusive. */
  endDay: number;
  /** Human label for the invoice header, e.g. "August 2026" or "August 1-15, 2026". */
  label: string;
  /** Title-case month name for the "MONTH OF:" line, e.g. "August". */
  monthLabel: string;
  /**
   * The date an invoice for this period is issued, matching the team's prior
   * invoices: a first-half invoice goes out the same day the half ends (the
   * 15th); a monthly or second-half invoice — both of which close out a full
   * month — goes out the 1st of the following month.
   */
  issueDateLabel: string;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** Day-of-month count via the "day 0 of next month" trick — leap years included for free. */
function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

/** 1 → "1st", 2 → "2nd", 3 → "3rd", 4 → "4th", 11-13 → "th" even though they end in 1/2/3. */
function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

/** "APRIL 15th, 2026" — month uppercase, day as an ordinal, matching the prior invoices' header style. */
function issueDateLabel(year: number, month: number, day: number): string {
  const name = MONTH_NAMES[month - 1];
  return `${name?.toUpperCase()} ${ordinal(day)}, ${year}`;
}

/** `"2026-08"` + a cadence → the concrete day range and display label an invoice needs. */
export function resolveInvoicePeriod(month: string, kind: InvoicePeriodKind = 'monthly'): InvoicePeriod {
  const m = /^(\d{4})-(\d{2})$/.exec(month.trim());
  if (!m) throw new Error(`${month} is not a YYYY-MM month`);
  const year = Number(m[1]);
  const mon = Number(m[2]);
  const last = daysInMonth(year, mon);
  const name = MONTH_NAMES[mon - 1];
  const monthLabel = name ?? '';

  // The 1st of the following month, year rolling over out of December —
  // shared by 'monthly' and 'second-half', both of which close out a month.
  const nextMonthIssue = mon === 12 ? issueDateLabel(year + 1, 1, 1) : issueDateLabel(year, mon + 1, 1);

  if (kind === 'first-half') {
    return {
      kind, year, month: mon, startDay: 1, endDay: 15,
      label: `${name} 1-15, ${year}`, monthLabel,
      issueDateLabel: issueDateLabel(year, mon, 15),
    };
  }
  if (kind === 'second-half') {
    return {
      kind, year, month: mon, startDay: 16, endDay: last,
      label: `${name} 16-${last}, ${year}`, monthLabel,
      issueDateLabel: nextMonthIssue,
    };
  }
  return {
    kind, year, month: mon, startDay: 1, endDay: last,
    label: `${name} ${year}`, monthLabel,
    issueDateLabel: nextMonthIssue,
  };
}

// ---------------------------------------------------------------------------
// Task invoice — the billing document itself.
//
// `computeInvoice` above reports what the whole team logged; this reports one
// person's hours broken into the line items an actual invoice bills at: one
// row per (project, activity) — "North10 Development", "Internal Data Model"
// — not a per-person total. Kept separate from `computeInvoice` rather than
// folded in because the two answer different questions (team split vs. one
// person's billable tasks) and share only the rate math.
// ---------------------------------------------------------------------------

/** One row of billable time carrying the activity an invoice line groups by. */
export interface BillableTaskRow {
  person: string;
  /** Null is an unparsable Hours cell. Counted nowhere, reported separately. */
  minutes: number | null;
  activity: string;
}

export interface InvoiceProjectTaskInput {
  key: string;
  /** Display label used in the TASK column, e.g. "North10". */
  label: string;
  rows: readonly BillableTaskRow[];
}

export interface TaskInvoiceInput {
  /** Whose hours to bill. Matched case-insensitively. */
  person: string;
  rateUsdPerHour: number;
  projects: readonly InvoiceProjectTaskInput[];
}

export interface TaskLine {
  /** "<project label> <activity>", the invoice's TASK column. */
  label: string;
  minutes: number;
  amountCents: number;
}

export interface TaskInvoice {
  person: string;
  rateUsdPerHour: number;
  totalMinutes: number;
  totalAmountCents: number;
  /** Rows for the invoiced person whose Hours cell could not be read. */
  unparsedRows: number;
  /**
   * One line per (project, activity) that has minutes. Project order matches
   * the input; activities within a project are in first-seen order — the same
   * grouping a real invoice uses, not an alphabetical resort.
   */
  lines: TaskLine[];
}

/**
 * Fold one person's rows into invoice line items.
 *
 * Every line's money is its own minutes at the rate, and the total is the sum
 * of the lines — same discipline as `computeInvoice`, for the same reason: an
 * invoice whose total disagrees with its own rows is the one thing guaranteed
 * to get it sent back.
 */
export function computeTaskInvoice(input: TaskInvoiceInput): TaskInvoice {
  const who = input.person.trim().toLowerCase();
  const rate = input.rateUsdPerHour;
  const lines: TaskLine[] = [];
  let unparsedRows = 0;

  for (const project of input.projects) {
    const activities = new Map<string, number>();
    for (const row of project.rows) {
      if (row.person.trim().toLowerCase() !== who) continue;
      if (row.minutes === null) {
        unparsedRows += 1;
        continue;
      }
      const activity = row.activity.trim() || '(uncategorized)';
      activities.set(activity, (activities.get(activity) ?? 0) + row.minutes);
    }
    for (const [activity, minutes] of activities) {
      lines.push({ label: `${project.label} ${activity}`, minutes, amountCents: amountCents(minutes, rate) });
    }
  }

  return {
    person: input.person.trim(),
    rateUsdPerHour: rate,
    totalMinutes: lines.reduce((s, l) => s + l.minutes, 0),
    totalAmountCents: lines.reduce((s, l) => s + l.amountCents, 0),
    unparsedRows,
    lines,
  };
}

function foldPeople(rows: readonly BillableRow[]): {
  people: Map<string, { label: string; minutes: number }>;
  unparsedRows: number;
} {
  const people = new Map<string, { label: string; minutes: number }>();
  let unparsedRows = 0;
  for (const row of rows) {
    const label = row.person.trim();
    if (row.minutes === null) {
      // A blank spacing row carries neither; only a named row is a real gap.
      if (label) unparsedRows += 1;
      continue;
    }
    if (!label) continue;
    // The sheet holds casing duplicates (Kristian/kristian). Fold them, but
    // keep the first spelling as the label so the line matches the sheet.
    const key = label.toLowerCase();
    const seen = people.get(key);
    if (seen) seen.minutes += row.minutes;
    else people.set(key, { label, minutes: row.minutes });
  }
  return { people, unparsedRows };
}

function toLines(
  people: ReadonlyMap<string, { label: string; minutes: number }>,
  rateUsdPerHour: number,
  ourKey: string,
): InvoiceLine[] {
  return [...people.entries()]
    .map(([key, v]) => ({
      person: v.label,
      minutes: v.minutes,
      amountCents: amountCents(v.minutes, rateUsdPerHour),
      ours: key === ourKey,
    }))
    .sort((a, b) => b.minutes - a.minutes || a.person.localeCompare(b.person));
}

/**
 * Fold billable rows into an invoice.
 *
 * Every money figure is the sum of the per-person lines beneath it rather than
 * a fresh rate multiplication on the folded minutes. Those differ by up to a
 * cent per line, and an invoice whose total does not equal its own rows is the
 * one thing guaranteed to get it sent back.
 */
export function computeInvoice(input: InvoiceInput): Invoice {
  const ourKey = input.person.trim().toLowerCase();
  const rate = input.rateUsdPerHour;

  const byProject: ProjectInvoice[] = [];
  const overall = new Map<string, { label: string; minutes: number }>();

  for (const project of input.projects) {
    const { people, unparsedRows } = foldPeople(project.rows);
    for (const [key, v] of people) {
      const seen = overall.get(key);
      if (seen) seen.minutes += v.minutes;
      else overall.set(key, { label: v.label, minutes: v.minutes });
    }

    const lines = toLines(people, rate, ourKey);
    const ours = lines.filter((l) => l.ours);
    byProject.push({
      key: project.key,
      label: project.label,
      minutes: lines.reduce((s, l) => s + l.minutes, 0),
      amountCents: lines.reduce((s, l) => s + l.amountCents, 0),
      oursMinutes: ours.reduce((s, l) => s + l.minutes, 0),
      oursAmountCents: ours.reduce((s, l) => s + l.amountCents, 0),
      unparsedRows,
      byPerson: lines,
    });
  }

  const byPerson = toLines(overall, rate, ourKey);
  const totalMinutes = byPerson.reduce((s, l) => s + l.minutes, 0);
  const totalAmountCents = byPerson.reduce((s, l) => s + l.amountCents, 0);
  // Ours is summed per project, not from the folded line: the per-project
  // figures are what get invoiced against each contract, so the headline has
  // to be their sum or the two halves of the report disagree.
  const oursMinutes = byProject.reduce((s, p) => s + p.oursMinutes, 0);
  const oursAmountCents = byProject.reduce((s, p) => s + p.oursAmountCents, 0);

  return {
    month: input.month,
    rateUsdPerHour: rate,
    person: input.person.trim(),
    totalMinutes,
    oursMinutes,
    othersMinutes: totalMinutes - oursMinutes,
    totalAmountCents,
    oursAmountCents,
    othersAmountCents: totalAmountCents - oursAmountCents,
    oursShare: totalMinutes === 0 ? 0 : oursMinutes / totalMinutes,
    unparsedRows: byProject.reduce((s, p) => s + p.unparsedRows, 0),
    byProject,
    byPerson,
  };
}
