import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MoneyMapConnection } from './client.js';
import { listAccounts } from './accounts.js';
import { categorySummary, monthSummary } from './summary.js';
import { listRecurring } from './recurring.js';
import { listTransactions } from './transactions.js';
import { listUncategorized } from './uncategorized.js';

const CONN: MoneyMapConnection = { url: 'https://money.example', user: 'mili', password: 'secret' };

function stubFetch(body: unknown): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function calledUrl(fn: ReturnType<typeof vi.fn>): string {
  return String(fn.mock.calls.at(-1)?.[0]);
}

describe('listAccounts', () => {
  it('maps accounts and keeps absent fields null', async () => {
    stubFetch({
      accounts: [
        {
          id: 'simplefin:mbr:ACT-1',
          connector: 'simplefin',
          institution: 'Police and Fire FCU',
          name: 'CHECKING (0004)',
          currency: 'USD',
          balance_cents: 85109,
          balance_as_of: '2026-10-15T00:26:38+00:00',
          txn_count: 860,
        },
      ],
    });
    const [a] = await listAccounts(CONN);
    expect(a).toMatchObject({
      institution: 'Police and Fire FCU',
      balanceCents: 85109,
      availableBalanceCents: null,
      txnCount: 860,
    });
  });

  it('treats a non-list payload as no accounts', async () => {
    stubFetch({ accounts: null });
    expect(await listAccounts(CONN)).toEqual([]);
  });
});

describe('summaries', () => {
  it('maps month rows', async () => {
    stubFetch({
      by: 'month',
      rows: [
        { month: '2026-09', inflow_cents: 0, outflow_cents: 29628, reimb_cents: 0, net_cents: -29628, txns: 16 },
      ],
    });
    const [m] = await monthSummary(CONN);
    expect(m).toEqual({
      month: '2026-09',
      inflowCents: 0,
      outflowCents: 29628,
      reimbCents: 0,
      netCents: -29628,
      txns: 16,
    });
  });

  it('scopes categorySummary to a month when given one', async () => {
    const fetchMock = stubFetch({ by: 'category', rows: [] });
    await categorySummary(CONN, '2026-09');
    expect(calledUrl(fetchMock)).toContain('by=category');
    expect(calledUrl(fetchMock)).toContain('month=2026-09');
  });

  it('omits the month param when scoping all history', async () => {
    const fetchMock = stubFetch({ by: 'category', rows: [] });
    await categorySummary(CONN);
    expect(calledUrl(fetchMock)).not.toContain('month=');
  });
});

describe('listRecurring', () => {
  it('maps totals and streams', async () => {
    stubFetch({
      active: 8,
      monthly_cents: 9353,
      yearly_cents: 112236,
      streams: [
        {
          merchant: 'OPENCODE',
          amount_cents: -1000,
          cadence: 'monthly',
          interval_days: 30,
          occurrences: 8,
          regularity: 1.0,
          first: '2026-02-26',
          last: '2026-09-26',
          next_expected: '2026-10-26',
          monthly_cents: 1000,
          category: 'AI',
          account_id: 'simplefin:mbr:ACT-1',
          superseded: false,
          lapsed: false,
          renamed_from: 'ANOMALY',
        },
      ],
    });
    const out = await listRecurring(CONN);
    expect(out.monthlyCents).toBe(9353);
    expect(out.streams[0]).toMatchObject({
      merchant: 'OPENCODE',
      amountCents: -1000,
      nextExpected: '2026-10-26',
      renamedFrom: 'ANOMALY',
      lapsed: false,
    });
  });
});

describe('listTransactions', () => {
  it('defaults the limit to 50 and surfaces the server total', async () => {
    const fetchMock = stubFetch({ total: 1546, rows: [{ amount_cents: 1000, pending: 0, description: 'd' }] });
    const out = await listTransactions(CONN);
    expect(calledUrl(fetchMock)).toContain('limit=50');
    expect(out.total).toBe(1546);
    expect(out.rows[0]).toMatchObject({ amountCents: 1000, pending: false, description: 'd' });
  });

  it('clamps an oversized limit to the server-agnostic ceiling', async () => {
    const fetchMock = stubFetch({ total: 0, rows: [] });
    await listTransactions(CONN, { limit: 9999 });
    expect(calledUrl(fetchMock)).toContain('limit=500');
  });

  it('scopes to a month when given one', async () => {
    const fetchMock = stubFetch({ total: 0, rows: [] });
    await listTransactions(CONN, { month: '2026-10' });
    expect(calledUrl(fetchMock)).toContain('month=2026-10');
  });
});

describe('listUncategorized', () => {
  it('maps grouped rows', async () => {
    stubFetch({ rows: [{ description: 'POLAR* NAHCROF', mcc: '', n: 1, total_cents: -540 }] });
    const [g] = await listUncategorized(CONN, { limit: 3 });
    expect(g).toMatchObject({ description: 'POLAR* NAHCROF', n: 1, totalCents: -540, mcc: null });
  });
});
