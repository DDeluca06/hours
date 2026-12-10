import { expect, it, vi } from 'vitest';
import { listEntries, type StoredEntry } from '@hours/lib-db';
import { parseArgs } from './args.js';
import { cmdCoverage } from './commands.js';

vi.mock('@hours/lib-db', () => ({ listEntries: vi.fn() }));
vi.mock('@hours/collector', () => ({}));

it('prints all four attribution buckets overall and per day', async () => {
  const base: StoredEntry = {
    id: 'entry',
    day: '2026-10-12',
    person: 'D',
    projectKey: 'repo',
    minutes: 30,
    activity: 'Development',
    ranges: [],
    status: 'draft',
    taskId: '5',
    sheetRange: null,
    pushedAt: null,
  };
  vi.mocked(listEntries).mockResolvedValue([
    { ...base, provenance: 'task #5 branch' },
    { ...base, minutes: 45, provenance: 'task #5 declared' },
    { ...base, minutes: 60, provenance: 'task #5 set manually' },
    { ...base, minutes: 75 },
  ]);

  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await cmdCoverage(parseArgs(['coverage']));
    const split = 'detected 30m · declared 45m · manual 1h · unknown 1h 15m';
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining(`on a work package (100%) · ${split}`),
      expect.stringContaining(`2026-10-12  3h 30m / 3h 30m · ${split}`),
    ]);
  } finally {
    log.mockRestore();
  }
});
