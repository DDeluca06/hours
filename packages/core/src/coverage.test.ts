import { describe, expect, it } from 'vitest';
import { taskAttribution, taskCoverage, type TaskAttribution } from './coverage.js';
import type { Entry } from './entries.js';

function entry(over: Partial<Entry>): Entry {
  return {
    day: '2026-10-12',
    person: 'p',
    projectKey: 'north10',
    minutes: 60,
    activity: 'Development',
    ranges: [],
    status: 'draft',
    ...over,
  };
}

describe('taskCoverage', () => {
  it('splits minutes by whether a task is attached', () => {
    const c = taskCoverage([
      entry({ taskId: '136', minutes: 60 }),
      entry({ minutes: 30 }),
      entry({ day: '2026-10-13', minutes: 90 }),
    ]);
    expect(c.totalMinutes).toBe(180);
    expect(c.taskMinutes).toBe(60);
    expect(c.ratio).toBeCloseTo(1 / 3);
    expect(c.byDay).toMatchObject([
      { day: '2026-10-12', totalMinutes: 90, taskMinutes: 60, unknownMinutes: 60 },
      { day: '2026-10-13', totalMinutes: 90, taskMinutes: 0, unknownMinutes: 0 },
    ]);
    expect(c.untasked.map((e) => e.minutes)).toEqual([90, 30]);
  });

  it('ignores voided entries and treats an empty set as fully covered', () => {
    expect(taskCoverage([entry({ status: 'voided' })]).ratio).toBe(1);
    expect(taskCoverage([]).untasked).toEqual([]);
  });

  it('accounts for every on-WP minute in a bucket, excluding voided entries', () => {
    const c = taskCoverage([
      entry({ taskId: '5', minutes: 10, provenance: 'reason; task #5 via refs' }),
      entry({ taskId: '5', minutes: 20, provenance: 'task #5 declared' }),
      entry({ taskId: '5', minutes: 30, provenance: 'task #5 set manually', day: '2026-10-13' }),
      entry({ taskId: '5', minutes: 40, day: '2026-10-13' }),
      entry({ taskId: '5', minutes: 90, provenance: 'task #5 branch', status: 'voided' }),
      entry({ minutes: 15 }),
    ]);
    expect(c).toMatchObject({
      totalMinutes: 115, taskMinutes: 100,
      detectedMinutes: 10, declaredMinutes: 20, manualMinutes: 30, unknownMinutes: 40,
    });
    expect(c.byDay).toMatchObject([
      { detectedMinutes: 10, declaredMinutes: 20, manualMinutes: 0, unknownMinutes: 0 },
      { detectedMinutes: 0, declaredMinutes: 0, manualMinutes: 30, unknownMinutes: 40 },
    ]);
    for (const count of [c, ...c.byDay]) {
      expect(count.detectedMinutes + count.declaredMinutes + count.manualMinutes + count.unknownMinutes)
        .toBe(count.taskMinutes);
    }
  });
});

describe('taskAttribution', () => {
  it.each<[string, TaskAttribution]>([
    ['inferred; task #5 via refs', 'detected'],
    ['inferred, task #5 via refs', 'detected'],
    ['timer; task #5 branch', 'detected'],
    ['task #5 declared', 'declared'],
    ['timer via MCP; task #5 declared', 'declared'],
    ['inferred, task #3 via refs; task #5 set manually', 'manual'],
    ['task #3 declared', 'manual'],
    ['timer via MCP', 'unknown'],
    ['logged via MCP', 'unknown'],
    ['', 'unknown'],
    ['note mentions task #5 set manually', 'unknown'],
    ['note; task #5 set manually, then continued', 'unknown'],
    ['note; task #5 set manually ', 'unknown'],
    ['inferred, task #5 via refs; task cleared manually', 'unknown'],
  ])('classifies "%s" as %s', (provenance, expected) => {
    expect(taskAttribution({ taskId: '5', provenance })).toBe(expected);
  });

  it('returns none after a task is cleared', () => {
    expect(taskAttribution({ provenance: 'task #5 via refs; task cleared manually' })).toBe('none');
  });
});
