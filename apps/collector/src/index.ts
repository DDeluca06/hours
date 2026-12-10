// ---------------------------------------------------------------------------
// The collector daemon.
//
// Sweeps on an interval and does nothing else — no inference, no writing to the
// sheet. Keeping it this boring is the point: it can crash, be killed, or miss a
// day, and the worst outcome is that `hours reconstruct` reads slightly sparser
// evidence, because a sweep re-reads history rather than tailing it live.
//
// Run it with `pnpm collect`, or leave it out entirely and rely on
// `hours collect` at the end of the day — the results are identical.
// ---------------------------------------------------------------------------

import { sweep } from './collect.js';
import { writeHeartbeat, type Heartbeat } from './heartbeat.js';

const INTERVAL_MS = Number(process.env['HOURS_COLLECT_INTERVAL_MS'] ?? 10 * 60 * 1000);
// First sweep reaches back a week so a fresh install has something to show.
const FIRST_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

let stopping = false;

// Liveness for `hours doctor`. Best-effort: failing to write it must never
// cost a sweep.
const beat: Heartbeat = {
  pid: process.pid,
  startedAt: new Date().toISOString(),
  intervalMs: INTERVAL_MS,
};

function pulse(): void {
  try {
    writeHeartbeat(beat);
  } catch {
    // unwritable state dir — doctor will report the collector as down
  }
}

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

async function runOnce(lookbackMs: number): Promise<void> {
  try {
    const result = await sweep({ since: new Date(Date.now() - lookbackMs) });
    const detail = Object.entries(result.bySource)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k}=${n}`)
      .join(' ');
    const tasks = result.tasksSynced > 0 ? `, ${result.tasksSynced} tasks cached` : '';
    const spans = result.spansAdvanced > 0 ? `, ${result.spansAdvanced} spans extended` : '';
    const evidence = result.taskEvidenceSet > 0 ? `, task evidence set: ${result.taskEvidenceSet}` : '';
    log(
      `swept ${result.scanned} signals, ${result.recorded} new${detail ? ` (${detail})` : ''}${spans}${evidence}${tasks}`,
    );
    for (const w of result.warnings) log(`  warning: ${w}`);
    beat.lastSweepOk = true;
    delete beat.lastSweepError;
  } catch (err) {
    // Never exit on a failed sweep — a transient git lock or a mid-write
    // transcript must not take the daemon down for the rest of the day.
    const message = err instanceof Error ? err.message : String(err);
    log(`sweep failed: ${message}`);
    beat.lastSweepOk = false;
    beat.lastSweepError = message;
  }
  beat.lastSweepAt = new Date().toISOString();
  pulse();
}

async function main(): Promise<void> {
  log(`collector starting, sweeping every ${Math.round(INTERVAL_MS / 60000)} min`);
  pulse();
  await runOnce(FIRST_LOOKBACK_MS);

  // Overlap the lookback with the interval so a sweep that starts late cannot
  // leave a gap.
  const lookback = INTERVAL_MS * 3;

  while (!stopping) {
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
    if (stopping) break;
    await runOnce(lookback);
  }
  log('collector stopped');
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (stopping) process.exit(0);
    stopping = true;
    log(`${sig} received, finishing current sweep`);
  });
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
