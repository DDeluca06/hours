// ---------------------------------------------------------------------------
// Defensive coercion for money-map's JSON.
//
// The dashboard treats a missing column as an empty cell, so the client maps
// absent/mis-typed fields to null (or a documented fallback) instead of
// throwing. A shape change upstream degrades one field, not the whole read.
// ---------------------------------------------------------------------------

export function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
}

export function asString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Integer (cents/count); non-finite or non-numeric → null. */
export function asInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
}

export function asIntOr(v: unknown, fallback: number): number {
  return asInt(v) ?? fallback;
}

/** Any finite number, kept as-is (regularity and friends are fractional). */
export function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function asBool(v: unknown): boolean {
  return v === true || v === 1 || v === '1';
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
