// ---------------------------------------------------------------------------
// money-map client (read-only).
//
// money-map is a small self-hosted finances dashboard fed by SimpleFIN. Its
// HTTP API is GET-only — it answers POST/OPTIONS with 501 — and every endpoint
// beneath /api speaks JSON with money as integer cents. This is a deliberately
// thin fetch wrapper: base-URL join, HTTP Basic auth, JSON parse, a hard
// timeout, and one typed error class for every failure mode.
//
// Failure philosophy (mirrors connectors/openproject): callers own graceful
// degradation, so nothing here swallows errors or retries silently. Every
// failure surfaces as a MoneyMapError with enough context to log. Requests
// cannot hang: AbortSignal.timeout bounds every call.
// ---------------------------------------------------------------------------

export const MONEY_MAP_TIMEOUT_MS = 15_000;

/** A connection to one money-map instance. Credentials are the Basic-auth pair. */
export interface MoneyMapConnection {
  url: string;
  user: string;
  password: string;
}

/**
 * Any failure talking to money-map: transport error, timeout, or non-2xx
 * response. `status` is the HTTP status when a response arrived, else 0.
 */
export class MoneyMapError extends Error {
  readonly status: number;
  /** Raw response body, capped to a diagnostic snippet. Empty for transport failures. */
  readonly body: string;

  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = 'MoneyMapError';
    this.status = status;
    this.body = body;
  }
}

const BODY_SNIPPET_MAX = 500;

/**
 * GET `path` (e.g. "/api/accounts") on the instance and return the parsed JSON
 * body. Resolves to `null` on an empty body. Throws MoneyMapError for network
 * errors, timeouts, and non-2xx.
 */
export async function getJson(conn: MoneyMapConnection, path: string): Promise<unknown> {
  const base = conn.url.replace(/\/+$/, '');
  const href = `${base}${path.startsWith('/') ? path : `/${path}`}`;

  let res: Response;
  try {
    res = await fetch(href, {
      method: 'GET',
      headers: {
        // money-map guards the whole site behind a single Basic-auth account.
        Authorization: `Basic ${Buffer.from(`${conn.user}:${conn.password}`).toString('base64')}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(MONEY_MAP_TIMEOUT_MS),
    });
  } catch (err) {
    throw transportError(err);
  }

  const text = await res.text();

  if (!res.ok) {
    throw new MoneyMapError(
      `money-map ${res.status} ${res.statusText}: ${errorDetail(text, res.statusText)}`,
      res.status,
      text.slice(0, BODY_SNIPPET_MAX),
    );
  }

  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // A 2xx with a non-JSON body is a server bug, not a network hiccup.
    throw new MoneyMapError(
      `money-map returned a non-JSON body for ${path}`,
      res.status,
      text.slice(0, BODY_SNIPPET_MAX),
    );
  }
}

function transportError(err: unknown): MoneyMapError {
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined;
  if (name === 'TimeoutError') {
    return new MoneyMapError(`money-map request timed out after ${MONEY_MAP_TIMEOUT_MS}ms`, 0, '');
  }
  // fetch throws TypeError for DNS/connect failures; the message can embed the
  // URL, which may carry credentials, so keep the generic form only.
  const detail = err instanceof Error ? err.message : String(err);
  return new MoneyMapError(`money-map network error: ${detail}`, 0, '');
}

/** Pull a human-readable message out of a money-map error body ({"error": "..."}). */
function errorDetail(text: string, statusText: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
  } catch {
    // Non-JSON error body — fall through to the snippet.
  }
  return text ? text.slice(0, BODY_SNIPPET_MAX) : statusText;
}
