import { describe, expect, it } from 'vitest';
import { evaluateHeartbeat, type Heartbeat } from './heartbeat.js';

const now = new Date('2026-10-19T12:00:00Z');
const base: Heartbeat = { pid: 1, startedAt: '2026-10-19T11:00:00Z', intervalMs: 600_000 };
const alive = () => true;

describe('evaluateHeartbeat', () => {
  it('is down without a file or with a dead pid', () => {
    expect(evaluateHeartbeat(null, now, alive).state).toBe('down');
    expect(evaluateHeartbeat(base, now, () => false).state).toBe('down');
  });
  it('is starting before the first sweep ends', () => {
    expect(evaluateHeartbeat(base, now, alive).state).toBe('starting');
  });
  it('is ready within two intervals, even if that sweep failed', () => {
    const ok = evaluateHeartbeat({ ...base, lastSweepAt: '2026-10-19T11:55:00Z', lastSweepOk: true }, now, alive);
    expect(ok.state).toBe('ready');
    const bad = evaluateHeartbeat(
      { ...base, lastSweepAt: '2026-10-19T11:55:00Z', lastSweepOk: false, lastSweepError: 'git lock' },
      now,
      alive,
    );
    expect(bad.state).toBe('ready');
    expect(bad.detail).toContain('git lock');
  });
  it('is stale past two intervals', () => {
    expect(evaluateHeartbeat({ ...base, lastSweepAt: '2026-10-19T11:30:00Z' }, now, alive).state).toBe('stale');
  });
});
