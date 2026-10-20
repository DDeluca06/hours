// ---------------------------------------------------------------------------
// Uncategorized charges: GET /api/uncategorized?limit=N.
//
// Distinct descriptions the categoriser could not place, grouped with a count
// and a signed total — the cleanup worklist, not a ledger. Descriptions are
// raw bank strings, so they can be long.
// ---------------------------------------------------------------------------

import { getJson, type MoneyMapConnection } from './client.js';
import { asArray, asIntOr, asRecord, asString } from './coerce.js';
import type { UncategorizedGroup } from './types.js';

export const DEFAULT_UNCATEGORIZED_LIMIT = 25;
export const MAX_UNCATEGORIZED_LIMIT = 200;

export interface ListUncategorizedOptions {
  /** 1–200, default 25. */
  limit?: number;
}

/** List grouped uncategorized charges, largest-total first (server order). */
export async function listUncategorized(
  conn: MoneyMapConnection,
  opts: ListUncategorizedOptions = {},
): Promise<UncategorizedGroup[]> {
  const qs = new URLSearchParams({ limit: String(clampLimit(opts.limit)) });
  const data = await getJson(conn, `/api/uncategorized?${qs.toString()}`);
  return asArray(asRecord(data)['rows']).map(toGroup);
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_UNCATEGORIZED_LIMIT;
  if (!Number.isFinite(limit)) return DEFAULT_UNCATEGORIZED_LIMIT;
  return Math.min(MAX_UNCATEGORIZED_LIMIT, Math.max(1, Math.trunc(limit)));
}

function toGroup(raw: unknown): UncategorizedGroup {
  const g = asRecord(raw);
  return {
    description: asString(g['description']) ?? '',
    mcc: asString(g['mcc']),
    providerCategory: asString(g['provider_category']),
    n: asIntOr(g['n'], 0),
    totalCents: asIntOr(g['total_cents'], 0),
  };
}
