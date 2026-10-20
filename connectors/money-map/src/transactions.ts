// ---------------------------------------------------------------------------
// Transactions: GET /api/transactions?limit=N[&month=YYYY-MM].
//
// Newest first, with the server's own matching total above the returned page —
// so a caller can say "50 of 1,546". `pending` arrives as 0/1 and is surfaced
// as a boolean. The limit is clamped here rather than trusted: the dashboard
// passes 50, and an unbounded read would pull the whole history.
// ---------------------------------------------------------------------------

import { getJson, type MoneyMapConnection } from './client.js';
import { asArray, asBool, asIntOr, asRecord, asString } from './coerce.js';
import type { Transaction, TransactionList } from './types.js';

export const DEFAULT_TXN_LIMIT = 50;
export const MAX_TXN_LIMIT = 500;

export interface ListTransactionsOptions {
  /** 1–500, default 50. */
  limit?: number;
  /** YYYY-MM to scope to one month. */
  month?: string;
}

/** List recent transactions, newest first. */
export async function listTransactions(
  conn: MoneyMapConnection,
  opts: ListTransactionsOptions = {},
): Promise<TransactionList> {
  const qs = new URLSearchParams({ limit: String(clampLimit(opts.limit)) });
  if (opts.month) qs.set('month', opts.month);
  const data = await getJson(conn, `/api/transactions?${qs.toString()}`);
  const rec = asRecord(data);
  return {
    total: asIntOr(rec['total'], 0),
    rows: asArray(rec['rows']).map(toTransaction),
  };
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_TXN_LIMIT;
  if (!Number.isFinite(limit)) return DEFAULT_TXN_LIMIT;
  return Math.min(MAX_TXN_LIMIT, Math.max(1, Math.trunc(limit)));
}

function toTransaction(raw: unknown): Transaction {
  const t = asRecord(raw);
  return {
    accountId: asString(t['account_id']) ?? '',
    txnId: asString(t['txn_id']) ?? '',
    posted: asString(t['posted']),
    amountCents: asIntOr(t['amount_cents'], 0),
    description: asString(t['description']) ?? '',
    pending: asBool(t['pending']),
    category: asString(t['category']),
    kind: asString(t['kind']),
    mcc: asString(t['mcc']),
  };
}
