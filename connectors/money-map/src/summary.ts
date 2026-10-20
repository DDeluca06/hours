// ---------------------------------------------------------------------------
// Summaries: GET /api/summary?by=month | category.
//
// `by` is the only grouping the server supports ("by must be 'month' or
// 'category'"). The month rollup covers all history; the category rollup takes
// an optional `month` scope. Both return rows in the server's own order (the
// dashboard reverses them for display); callers sort explicitly when it
// matters, so nothing here reorders.
// ---------------------------------------------------------------------------

import { getJson, type MoneyMapConnection } from './client.js';
import { asArray, asIntOr, asRecord, asString } from './coerce.js';
import type { CategorySummaryRow, MonthSummaryRow } from './types.js';

/** Month-by-month income / expenses / reimbursements / net, oldest first. */
export async function monthSummary(conn: MoneyMapConnection): Promise<MonthSummaryRow[]> {
  const data = await getJson(conn, '/api/summary?by=month');
  return asArray(asRecord(data)['rows']).map(toMonthRow);
}

/** Category totals, optionally scoped to one YYYY-MM month. */
export async function categorySummary(
  conn: MoneyMapConnection,
  month?: string,
): Promise<CategorySummaryRow[]> {
  const qs = new URLSearchParams({ by: 'category' });
  if (month) qs.set('month', month);
  const data = await getJson(conn, `/api/summary?${qs.toString()}`);
  return asArray(asRecord(data)['rows']).map(toCategoryRow);
}

function toMonthRow(raw: unknown): MonthSummaryRow {
  const r = asRecord(raw);
  return {
    month: asString(r['month']) ?? '',
    inflowCents: asIntOr(r['inflow_cents'], 0),
    outflowCents: asIntOr(r['outflow_cents'], 0),
    reimbCents: asIntOr(r['reimb_cents'], 0),
    netCents: asIntOr(r['net_cents'], 0),
    txns: asIntOr(r['txns'], 0),
  };
}

function toCategoryRow(raw: unknown): CategorySummaryRow {
  const r = asRecord(raw);
  return {
    category: asString(r['category']) ?? '(unnamed)',
    kind: asString(r['kind']) ?? '',
    inflowCents: asIntOr(r['inflow_cents'], 0),
    outflowCents: asIntOr(r['outflow_cents'], 0),
    netCents: asIntOr(r['net_cents'], 0),
    txns: asIntOr(r['txns'], 0),
  };
}
