// ---------------------------------------------------------------------------
// Collector liveness.
//
// The daemon writes a small JSON file after startup and after every sweep, so
// "is it settled?" is a file read instead of a guess. Without it an agent that
// restarted the unit had nothing to poll and slept for minutes at a time.
//
// `evaluateHeartbeat` is pure: the clock and pid check are passed in.
// ---------------------------------------------------------------------------

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface Heartbeat {
  pid: number;
  startedAt: string;
  /** Last sweep attempt that finished, successful or not. Absent until the first one ends. */
  lastSweepAt?: string;
  lastSweepOk?: boolean;
  lastSweepError?: string;
  intervalMs: number;
}

export function heartbeatPath(): string {
  const override = process.env['HOURS_HEARTBEAT_FILE'];
  if (override) return override;
  const state = process.env['XDG_STATE_HOME'] ?? join(homedir(), '.local', 'state');
  return join(state, 'hours', 'collector-heartbeat.json');
}

export function writeHeartbeat(beat: Heartbeat, path = heartbeatPath()): void {
  // Rename into place so a reader never sees a half-written file.
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(beat));
  renameSync(tmp, path);
}

export function readHeartbeat(path = heartbeatPath()): Heartbeat | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<Heartbeat>;
    if (typeof parsed.pid !== 'number' || typeof parsed.startedAt !== 'string') return null;
    if (typeof parsed.intervalMs !== 'number') return null;
    return parsed as Heartbeat;
  } catch {
    return null;
  }
}

export type CollectorState = 'ready' | 'starting' | 'stale' | 'down';

export interface CollectorStatus {
  state: CollectorState;
  detail: string;
}

/**
 * ready    — process alive and a sweep finished within two intervals
 * starting — process alive, first sweep (up to a week of lookback) not done yet
 * stale    — process alive but no sweep finished for over two intervals
 * down     — no heartbeat, or its pid is gone
 */
export function evaluateHeartbeat(
  beat: Heartbeat | null,
  now: Date,
  pidAlive: (pid: number) => boolean,
): CollectorStatus {
  if (!beat) return { state: 'down', detail: 'no heartbeat file — the collector has never run here' };
  if (!pidAlive(beat.pid)) return { state: 'down', detail: `pid ${beat.pid} is not running` };
  if (!beat.lastSweepAt) return { state: 'starting', detail: 'first sweep has not finished yet' };
  const ageMs = now.getTime() - new Date(beat.lastSweepAt).getTime();
  const mins = Math.round(ageMs / 60_000);
  if (ageMs > beat.intervalMs * 2) {
    return { state: 'stale', detail: `last sweep finished ${mins} min ago (interval ${Math.round(beat.intervalMs / 60_000)} min)` };
  }
  const result = beat.lastSweepOk === false ? ` but failed: ${beat.lastSweepError ?? 'unknown error'}` : '';
  return { state: 'ready', detail: `last sweep finished ${mins} min ago${result}` };
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
