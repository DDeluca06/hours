// ---------------------------------------------------------------------------
// Accounts: GET /api/accounts.
//
// One row per linked account with its balance. `available_balance_cents` is 0
// on credit lines (the dashboard renders it as "—" there), so it is kept null
// when absent rather than coerced to zero.
// ---------------------------------------------------------------------------

import { getJson, type MoneyMapConnection } from './client.js';
import { asArray, asInt, asIntOr, asRecord, asString } from './coerce.js';
import type { Account } from './types.js';

/** List every linked account. */
export async function listAccounts(conn: MoneyMapConnection): Promise<Account[]> {
  const data = await getJson(conn, '/api/accounts');
  return asArray(asRecord(data)['accounts']).map(toAccount);
}

function toAccount(raw: unknown): Account {
  const a = asRecord(raw);
  return {
    id: asString(a['id']) ?? '',
    connector: asString(a['connector']) ?? '',
    institution: asString(a['institution']) ?? '',
    name: asString(a['name']) ?? '',
    currency: asString(a['currency']) ?? 'USD',
    balanceCents: asInt(a['balance_cents']),
    availableBalanceCents: asInt(a['available_balance_cents']),
    balanceAsOf: asString(a['balance_as_of']),
    txnCount: asIntOr(a['txn_count'], 0),
  };
}
