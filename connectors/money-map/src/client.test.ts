import { afterEach, describe, expect, it, vi } from 'vitest';
import { MoneyMapError, getJson, type MoneyMapConnection } from './client.js';

const CONN: MoneyMapConnection = { url: 'https://money.example', user: 'mili', password: 'secret' };

function stubFetch(response: {
  status?: number;
  statusText?: string;
  body?: unknown;
  throwErr?: unknown;
}): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    if (response.throwErr !== undefined) throw response.throwErr;
    const body = typeof response.body === 'string' ? response.body : JSON.stringify(response.body ?? {});
    return new Response(body, { status: response.status ?? 200, statusText: response.statusText });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function headersOf(fn: ReturnType<typeof vi.fn>): Record<string, string> {
  return (fn.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
}

describe('getJson', () => {
  it('joins the base URL, sends Basic auth, and parses JSON', async () => {
    const fetchMock = stubFetch({ status: 200, body: { ok: true } });
    const out = await getJson({ ...CONN, url: 'https://money.example/' }, 'api/accounts');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://money.example/api/accounts',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(headersOf(fetchMock)['Authorization']).toBe(
      `Basic ${Buffer.from('mili:secret').toString('base64')}`,
    );
    expect(out).toEqual({ ok: true });
  });

  it('returns null on an empty 2xx body', async () => {
    stubFetch({ status: 200, body: '' });
    expect(await getJson(CONN, '/api/x')).toBeNull();
  });

  it('maps a 401 to a MoneyMapError carrying the status', async () => {
    stubFetch({ status: 401, statusText: 'Unauthorized', body: '' });
    await expect(getJson(CONN, '/api/accounts')).rejects.toMatchObject({
      name: 'MoneyMapError',
      status: 401,
    });
  });

  it('surfaces the server error message from a JSON error body', async () => {
    stubFetch({ status: 404, body: { error: 'no route for /api/nope' } });
    const err = await getJson(CONN, '/api/nope').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MoneyMapError);
    expect((err as MoneyMapError).message).toContain('no route for /api/nope');
  });

  it('maps a timeout to a transport error with status 0', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    stubFetch({ throwErr: timeout });
    await expect(getJson(CONN, '/api/x')).rejects.toMatchObject({
      name: 'MoneyMapError',
      status: 0,
    });
  });

  it('refuses a 2xx non-JSON body as a server bug', async () => {
    stubFetch({ status: 200, body: '<html>not json</html>' });
    await expect(getJson(CONN, '/api/x')).rejects.toMatchObject({ name: 'MoneyMapError', status: 200 });
  });
});
