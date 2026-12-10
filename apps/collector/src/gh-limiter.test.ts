import { describe, expect, it } from 'vitest';
import { GhLimiter, isRateLimitError, retryAfterMs } from './gh-limiter.js';

function fakeClock() {
  let t = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

describe('GhLimiter', () => {
  it('spaces concurrent calls apart', async () => {
    const clock = fakeClock();
    const l = new GhLimiter({ minIntervalMs: 1000, cacheTtlMs: 0, ...clock });
    const starts: number[] = [];
    await Promise.all(
      ['a', 'b', 'c'].map((k) =>
        l.run(k, async () => {
          starts.push(clock.now());
        }),
      ),
    );
    expect(starts).toEqual([0, 1000, 2000]);
  });

  it('shares one call between concurrent identical keys', async () => {
    const clock = fakeClock();
    const l = new GhLimiter({ minIntervalMs: 1000, ...clock });
    let calls = 0;
    const fn = async () => ++calls;
    const out = await Promise.all([l.run('k', fn), l.run('k', fn), l.run('k', fn)]);
    expect(calls).toBe(1);
    expect(out).toEqual([1, 1, 1]);
  });

  it('does not cache failures', async () => {
    const clock = fakeClock();
    const l = new GhLimiter({ minIntervalMs: 0, ...clock });
    await expect(l.run('k', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(l.run('k', async () => 'ok')).resolves.toBe('ok');
  });

  it('backs off on a rate limit and retries, honouring Retry-After', async () => {
    const clock = fakeClock();
    const l = new GhLimiter({ minIntervalMs: 0, cacheTtlMs: 0, ...clock });
    let n = 0;
    const out = await l.run('k', async () => {
      if (++n === 1) throw new Error('HTTP 403: API rate limit exceeded. Retry-After: 7');
      return 'done';
    });
    expect(out).toBe('done');
    expect(clock.sleeps).toContain(7000);
  });

  it('gives up after repeated rate limits', async () => {
    const clock = fakeClock();
    const l = new GhLimiter({ minIntervalMs: 0, cacheTtlMs: 0, ...clock });
    let n = 0;
    await expect(
      l.run('k', async () => {
        n++;
        throw new Error('secondary rate limit');
      }),
    ).rejects.toThrow('secondary rate limit');
    expect(n).toBe(4);
  });

  it('does not retry non-rate-limit errors', async () => {
    const clock = fakeClock();
    const l = new GhLimiter({ minIntervalMs: 0, cacheTtlMs: 0, ...clock });
    let n = 0;
    await expect(
      l.run('k', async () => {
        n++;
        throw new Error('not found');
      }),
    ).rejects.toThrow('not found');
    expect(n).toBe(1);
  });
});

describe('error sniffing', () => {
  it('reads stderr as well as message', () => {
    expect(isRateLimitError({ message: 'Command failed', stderr: 'API rate limit exceeded' })).toBe(true);
    expect(isRateLimitError(new Error('nope'))).toBe(false);
    expect(retryAfterMs({ stderr: 'retry-after: 12' })).toBe(12000);
  });
});
