import { describe, expect, it } from 'vitest';
import { taskCoverage } from './coverage.js';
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
    expect(c.byDay).toEqual([
      { day: '2026-10-12', totalMinutes: 90, taskMinutes: 60 },
      { day: '2026-10-13', totalMinutes: 90, taskMinutes: 0 },
    ]);
    expect(c.untasked.map((e) => e.minutes)).toEqual([90, 30]);
  });

  it('ignores voided entries and treats an empty set as fully covered', () => {
    expect(taskCoverage([entry({ status: 'voided' })]).ratio).toBe(1);
    expect(taskCoverage([]).untasked).toEqual([]);
  });
});
