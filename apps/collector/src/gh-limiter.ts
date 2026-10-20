// ---------------------------------------------------------------------------
// Rate limiting for `gh` calls.
//
// GitHub's search API allows 30 requests a minute, and a multi-day reconstruct
// costs two searches per day. Agents fire several reconstructs at once, so
// the budget is spent in seconds and the rest of the sweep fails with a
// secondary-rate-limit error. Three defenses, all in-process:
//
//   1. calls are serialized and spaced `minIntervalMs` apart;
//   2. identical calls in flight, or made within `cacheTtlMs`, share one
//      result — concurrent reconstructs of the same day cost one search;
//   3. a rate-limit failure pauses the whole queue (honouring Retry-After
//      when gh reports it) and retries, instead of failing the day.
//
// This cannot see other processes: a CLI and an MCP server each hold their
// own limiter. The spacing is conservative enough that two of them together
// still sit under the search limit.
// ---------------------------------------------------------------------------

const DEFAULT_MIN_INTERVAL_MS = 2_100; // 30/min is one call per 2s; leave headroom
const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_RETRIES = 3;
const DEFAULT_BACKOFF_MS = 15_000;
const MAX_BACKOFF_MS = 120_000;

export interface GhLimiterOptions {
  minIntervalMs?: number;
  cacheTtlMs?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function isRateLimitError(err: unknown): boolean {
  const e = err as { message?: unknown; stderr?: unknown } | null;
  const text = `${typeof e?.message === 'string' ? e.message : ''} ${
    typeof e?.stderr === 'string' ? e.stderr : ''
  }`.toLowerCase();
  return (
    text.includes('rate limit') ||
    text.includes('abuse detection') ||
    text.includes('secondary rate') ||
    text.includes('http 429') ||
    text.includes('retry-after')
  );
}

/** Seconds from a `Retry-After: N` hint in gh's output, as milliseconds. */
export function retryAfterMs(err: unknown): number | null {
  const e = err as { message?: unknown; stderr?: unknown } | null;
  const text = `${typeof e?.message === 'string' ? e.message : ''} ${
    typeof e?.stderr === 'string' ? e.stderr : ''
  }`;
  const m = /retry[- ]after:?\s*(\d+)/i.exec(text);
  return m?.[1] ? Number(m[1]) * 1000 : null;
}

export class GhLimiter {
  private readonly minIntervalMs: number;
  private readonly cacheTtlMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private tail: Promise<unknown> = Promise.resolve();
  private nextSlot = 0;
  private readonly memo = new Map<string, { at: number; value: Promise<unknown> }>();

  constructor(opts: GhLimiterOptions = {}) {
    this.minIntervalMs = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  /**
   * Run `fn` under the limiter. `key` identifies the call for sharing: the same
   * key within the TTL (or while in flight) returns the same result. Failed
   * calls are not cached.
   */
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.memo.get(key);
    if (hit && this.now() - hit.at < this.cacheTtlMs) return hit.value as Promise<T>;

    const value = this.enqueue(fn);
    this.memo.set(key, { at: this.now(), value });
    value.catch(() => {
      if (this.memo.get(key)?.value === value) this.memo.delete(key);
    });
    return value;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(() => this.attempt(fn));
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async attempt<T>(fn: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries++) {
      const wait = this.nextSlot - this.now();
      if (wait > 0) await this.sleep(wait);
      this.nextSlot = this.now() + this.minIntervalMs;
      try {
        return await fn();
      } catch (err) {
        if (!isRateLimitError(err) || tries >= MAX_RETRIES) throw err;
        // Pausing nextSlot stalls every queued call, not just this one.
        const backoff = Math.min(
          retryAfterMs(err) ?? DEFAULT_BACKOFF_MS * 2 ** tries,
          MAX_BACKOFF_MS,
        );
        this.nextSlot = this.now() + backoff;
      }
    }
  }
}

function envMs(name: string): number | undefined {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 && process.env[name] !== undefined ? n : undefined;
}

/** Shared by every gh caller in this process. */
export const ghLimiter = new GhLimiter({
  ...(envMs('HOURS_GH_MIN_INTERVAL_MS') !== undefined && {
    minIntervalMs: envMs('HOURS_GH_MIN_INTERVAL_MS') as number,
  }),
  ...(envMs('HOURS_GH_CACHE_TTL_MS') !== undefined && {
    cacheTtlMs: envMs('HOURS_GH_CACHE_TTL_MS') as number,
  }),
});
