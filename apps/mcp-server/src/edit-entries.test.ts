import { describe, expect, it } from 'vitest';
import type { StoredEntry } from '@hours/lib-db';
import { applyEntryEdits, type EditDeps, type EntryPatchShape } from './edit-entries.js';

function entry(id: string, startMin = 600): StoredEntry {
  return { id, ranges: [{ startMin, endMin: startMin + 30 }], status: 'draft' } as unknown as StoredEntry;
}

function deps(entries: StoredEntry[], calls: [string, EntryPatchShape][] = []): EditDeps {
  return {
    listEntries: async () => entries,
    updateEntry: async (id, patch) => {
      if (id === 'cpushed000') throw new Error(`entry ${id} is already in the sheet`);
      calls.push([id, patch]);
      return { ...(entries.find((e) => e.id === id) as StoredEntry) };
    },
    checkTaskId: async (t) => (t === '136' ? null : `task #${t} is not in the local cache`),
    validDay: (d) => /^\d{4}-\d{2}-\d{2}$/.test(d),
  };
}

describe('applyEntryEdits', () => {
  const all = [entry('caaaaa111111'), entry('cbbbbb222222'), entry('cpushed000'), entry('cdup1x333333'), entry('cdup2x333333')];

  it('applies every valid item in one call', async () => {
    const calls: [string, EntryPatchShape][] = [];
    const out = await applyEntryEdits(deps(all, calls), [
      { id: 'caaaaa111111', minutes: 45, note: 'a' },
      { id: '222222', activity: 'Development', taskId: '136' },
    ]);
    expect(out.every((o) => o.ok)).toBe(true);
    expect(calls[0]?.[1]).toMatchObject({ minutes: 45, description: 'a', ranges: [{ startMin: 600, endMin: 645 }] });
    expect(calls[1]?.[0]).toBe('cbbbbb222222');
  });

  it('reports failures per item without blocking the rest', async () => {
    const calls: [string, EntryPatchShape][] = [];
    const out = await applyEntryEdits(deps(all, calls), [
      { id: 'nope' },
      { id: 'caaaaa111111', activity: 'not-an-activity' },
      { id: 'cbbbbb222222', day: 'yesterday' },
      { id: 'cbbbbb222222', minutes: 0 },
      { id: 'cbbbbb222222', taskId: '999' },
      { id: 'x333333' },
      { id: 'cpushed000', note: 'x' },
      { id: 'cbbbbb222222', note: 'good' },
    ]);
    expect(out.map((o) => o.ok)).toEqual([false, false, false, false, false, false, false, true]);
    const errors = out.flatMap((o) => (o.ok ? [] : [o.error]));
    expect(errors[0]).toContain('no entry matching');
    expect(errors[1]).toContain('not a sheet activity');
    expect(errors[2]).toContain('YYYY-MM-DD');
    expect(errors[3]).toContain('positive integer');
    expect(errors[4]).toContain('not in the local cache');
    expect(errors[5]).toContain('matches 2 entries');
    expect(errors[6]).toContain('already in the sheet');
    expect(calls).toHaveLength(1);
  });

  it('detaches a task with an empty string', async () => {
    const calls: [string, EntryPatchShape][] = [];
    await applyEntryEdits(deps(all, calls), [{ id: 'caaaaa111111', taskId: '' }]);
    expect(calls[0]?.[1].taskId).toBeNull();
  });
});
