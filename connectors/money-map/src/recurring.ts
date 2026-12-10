// ---------------------------------------------------------------------------
// Recurring charges: GET /api/recurring.
//
// The server does the cadence detection; it returns per-stream normalised
// monthly cost plus `active`/`monthly_cents`/`yearly_cents` totals across
// streams that are still charging. `lapsed` and `superseded` streams are the
// off-by-default ones (a cancelled service, or an older stream the same
// merchant replaced) and stay in the list for audit — the caller filters.
// ---------------------------------------------------------------------------

import { getJson, type MoneyMapConnection } from './client.js';
import { asArray, asBool, asIntOr, asNumber, asRecord, asString } from './coerce.js';
import type { RecurringReport, RecurringStream } from './types.js';

/** The recurring-charge report. */
export async function listRecurring(conn: MoneyMapConnection): Promise<RecurringReport> {
  const data = await getJson(conn, '/api/recurring');
  const rec = asRecord(data);
  return {
    active: asIntOr(rec['active'], 0),
    monthlyCents: asIntOr(rec['monthly_cents'], 0),
    yearlyCents: asIntOr(rec['yearly_cents'], 0),
    streams: asArray(rec['streams']).map(toStream),
  };
}

function toStream(raw: unknown): RecurringStream {
  const s = asRecord(raw);
  return {
    merchant: asString(s['merchant']) ?? '',
    amountCents: asIntOr(s['amount_cents'], 0),
    cadence: asString(s['cadence']) ?? '',
    intervalDays: asIntOr(s['interval_days'], 0),
    occurrences: asIntOr(s['occurrences'], 0),
    regularity: asNumber(s['regularity']),
    first: asString(s['first']),
    last: asString(s['last']),
    nextExpected: asString(s['next_expected']),
    monthlyCents: asIntOr(s['monthly_cents'], 0),
    category: asString(s['category']) ?? '',
    accountId: asString(s['account_id']),
    superseded: asBool(s['superseded']),
    lapsed: asBool(s['lapsed']),
    renamedFrom: asString(s['renamed_from']),
  };
}
