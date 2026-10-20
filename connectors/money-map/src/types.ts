// ---------------------------------------------------------------------------
// money-map response models.
//
// Field names are camelCased from the API's snake_case; money stays integer
// cents end to end (the API's own convention — a float would reintroduce the
// rounding the connector exists to avoid). Absent or malformed optional fields
// map to null rather than throwing: the dashboard tolerates missing columns, so
// the client does too.
// ---------------------------------------------------------------------------

/** One linked account (bank, card). Ids are namespaced, e.g. "simplefin:<mbr>:ACT-…". */
export interface Account {
  id: string;
  connector: string;
  institution: string;
  name: string;
  currency: string;
  /** Current balance in cents; null when the account reported none. */
  balanceCents: number | null;
  availableBalanceCents: number | null;
  /** ISO-8601 instant the balance was observed. */
  balanceAsOf: string | null;
  txnCount: number;
}

/** One month of cash-flow totals. */
export interface MonthSummaryRow {
  /** YYYY-MM. */
  month: string;
  inflowCents: number;
  outflowCents: number;
  reimbCents: number;
  netCents: number;
  txns: number;
}

/** One category's totals, optionally scoped to a month. */
export interface CategorySummaryRow {
  category: string;
  /** "expense" | "income" | "reimbursement". */
  kind: string;
  inflowCents: number;
  outflowCents: number;
  netCents: number;
  txns: number;
}

/** One detected recurring charge (subscription or bill). */
export interface RecurringStream {
  merchant: string;
  /** Signed amount in cents per occurrence (outflows are negative). */
  amountCents: number;
  /** "monthly" | "weekly" | "biweekly" | "annual" | … */
  cadence: string;
  intervalDays: number | null;
  occurrences: number;
  /** 0–1: how regular the cadence has been. */
  regularity: number | null;
  first: string | null;
  last: string | null;
  nextExpected: string | null;
  /** Normalised per-month cost in cents (positive). */
  monthlyCents: number;
  category: string;
  accountId: string | null;
  superseded: boolean;
  lapsed: boolean;
  renamedFrom: string | null;
}

export interface RecurringReport {
  /** Number of streams still charging. */
  active: number;
  monthlyCents: number;
  yearlyCents: number;
  streams: RecurringStream[];
}

/** One transaction. */
export interface Transaction {
  accountId: string;
  txnId: string;
  /** ISO-8601 instant posted. */
  posted: string | null;
  /** Signed cents; outflows negative. */
  amountCents: number;
  description: string;
  pending: boolean;
  category: string | null;
  kind: string | null;
  mcc: string | null;
}

export interface TransactionList {
  /** Total matching rows on the server, before the limit. */
  total: number;
  rows: Transaction[];
}

/** A grouped run of uncategorized charges, for cleanup. */
export interface UncategorizedGroup {
  description: string;
  mcc: string | null;
  providerCategory: string | null;
  n: number;
  totalCents: number;
}
