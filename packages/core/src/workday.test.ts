import { describe, expect, it } from 'vitest';
import { clockStartInstant } from './workday.js';

describe('clockStartInstant', () => {
  it('round-trips the local wall-clock time on the given day', () => {
    // The point of the helper: OpenProject reads a naive datetime string as
    // UTC, so the instant must carry the machine's offset. Parse it back and
    // the local clock has to match what was asked for.
    const d = new Date(clockStartInstant('2026-09-30', 10 * 60 + 45));
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate()]).toEqual([2026, 9, 30]);
    expect([d.getHours(), d.getMinutes()]).toEqual([10, 45]);
  });
});
