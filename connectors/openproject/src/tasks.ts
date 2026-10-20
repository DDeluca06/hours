// ---------------------------------------------------------------------------
// Work packages (a.k.a. tasks).
//
// A task is an OpenProject work package; task ids are its numeric ids as
// strings (the cache model stores them as strings, e.g. "136"). Both list and
// single-resource representations carry spentTime/estimatedTime/remainingTime
// as ISO-8601 durations when the API user may see time entries — the list
// endpoint embeds them on some instances and omits them on others, so list
// results treat a missing field as null rather than failing. A per-package
// getWorkPackage is always available when the list lacks them.
// ---------------------------------------------------------------------------

import { getJson, type OpenProjectConnection } from './client.js';
import { parseIsoDurationToMinutes } from './duration.js';

/** One work package, enough for the task-hours cache. */
export interface WorkPackageSummary {
  id: string;
  subject: string;
  status: string | null;
  /** spentTime in whole minutes; null when the field is absent or unparseable. */
  spentMinutes: number | null;
  estimatedMinutes: number | null;
}

/** The full resource: the summary plus remainingTime and project context. */
export interface WorkPackageDetail extends WorkPackageSummary {
  remainingMinutes: number | null;
  /** OpenProject project identifier, e.g. "north10-ai", when the link is present. */
  projectIdentifier: string | null;
  type: string | null;
}

export interface ListWorkPackagesOptions {
  url: string;
  apiKey: string;
  /** OpenProject project identifier, e.g. "north10-ai". */
  projectIdentifier: string;
  /** Rows per request, 1–200, default 200 (the API's maximum). Every page is fetched. */
  pageSize?: number;
}

/**
 * Hard stop on the page loop. At the default page size this is 20 000 work
 * packages — far past any project here, and the only thing standing between a
 * server that reports a wrong `total` and an endless sweep.
 */
const MAX_PAGES = 100;

export interface GetWorkPackageOptions {
  url: string;
  apiKey: string;
  /** Numeric work package id, e.g. "136". */
  id: string | number;
}

/**
 * List every work package in one project, newest-id last.
 *
 * Pages until the collection is exhausted rather than returning the first page:
 * a task missing from the cache is indistinguishable from a task that does not
 * exist — `hours log --task <id>` refuses it outright — so a project with more
 * than `pageSize` work packages would silently lose its tail.
 */
export async function listWorkPackages(opts: ListWorkPackagesOptions): Promise<WorkPackageSummary[]> {
  const pageSize = pageSizeArg(opts.pageSize);
  const conn: OpenProjectConnection = { url: opts.url, apiKey: opts.apiKey };
  const base = `/api/v3/projects/${encodeURIComponent(opts.projectIdentifier)}/work_packages`;
  // Without a `status` filter OpenProject defaults to *open* statuses only, so
  // closed work packages never reached the cache and `checkTaskId` refused them
  // — exactly the packages whose time gets logged just after they close.
  const filters = encodeURIComponent(JSON.stringify([{ status: { operator: '*', values: [] } }]));

  const out: WorkPackageSummary[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await getJson(conn, `${base}?pageSize=${pageSize}&offset=${page}&filters=${filters}`);
    const elements = elementsOf(data);
    out.push(...elements.map(summaryOf));

    // Stop on a short or empty page — that is the last one regardless of what
    // `total` claims. `total` only shortens the loop when it is trustworthy.
    if (elements.length < pageSize) break;
    const total = totalOf(data);
    if (total !== null && out.length >= total) break;
  }
  return out;
}

/** Fetch one work package in full detail, including parsed time aggregates. */
export async function getWorkPackage(opts: GetWorkPackageOptions): Promise<WorkPackageDetail> {
  const conn: OpenProjectConnection = { url: opts.url, apiKey: opts.apiKey };
  const data = await getJson(conn, `/api/v3/work_packages/${String(opts.id)}`);
  return detailOf(data);
}

/** A work package that moved in the window — the raw material for activity signals. */
export interface WorkPackageActivity {
  id: string;
  subject: string;
  status: string | null;
  /** ISO-8601 instant the work package was last updated. */
  updatedAt: string;
  /** OpenProject project identifier, e.g. "north10-ai". */
  projectIdentifier: string | null;
}

export interface ListUpdatedWorkPackagesOptions {
  url: string;
  apiKey: string;
  /** Earliest local day, YYYY-MM-DD, inclusive. */
  sinceDay: string;
  /** Latest local day, YYYY-MM-DD, inclusive. */
  untilDay: string;
  /**
   * Only work packages assigned to the API user. The list endpoint does not say
   * who made a change, so this is the proxy for "my own activity": a teammate's
   * status change on a package that is not mine should not read as my work.
   */
  assignedToMe?: boolean;
  /** Rows per request, 1–200, default 200. Every page is fetched. */
  pageSize?: number;
}

/**
 * List work packages updated between two days, instance-wide.
 *
 * One filtered request instead of a per-project scan: the `updatedAt` filter is
 * server-side, so a sweep only pulls what actually moved in its window. This is
 * the evidence behind the deeper sweep — a work package that reached "Developed"
 * or "Closed" is work that left no commit of your own.
 */
export async function listWorkPackagesUpdatedBetween(
  opts: ListUpdatedWorkPackagesOptions,
): Promise<WorkPackageActivity[]> {
  const pageSize = pageSizeArg(opts.pageSize);
  const conn: OpenProjectConnection = { url: opts.url, apiKey: opts.apiKey };

  const out: WorkPackageActivity[] = [];
  const seen = new Set<string>();
  // One `=d` request per day rather than a single `<>d` range: OpenProject's
  // `<>d` is not a plain inclusive range (a two-day window can return fewer
  // rows than either day alone), so per-day equality is the reliable form.
  for (const day of daysBetween(opts.sinceDay, opts.untilDay)) {
    const filters = JSON.stringify([
      { updatedAt: { operator: '=d', values: [day] } },
      ...(opts.assignedToMe ? [{ assignee: { operator: '=', values: ['me'] } }] : []),
    ]);
    for (let page = 0; page < MAX_PAGES; page++) {
      // OpenProject's `offset` is a 1-based *page number*, not a row offset;
      // sending a row offset skipped every page after the first.
      const offset = page + 1;
      const data = await getJson(
        conn,
        `/api/v3/work_packages?pageSize=${pageSize}&offset=${offset}&filters=${encodeURIComponent(filters)}`,
      );
      const elements = elementsOf(data);
      for (const raw of elements) {
        const activity = activityOf(raw);
        if (activity && !seen.has(activity.id)) {
          seen.add(activity.id);
          out.push(activity);
        }
      }

      if (elements.length < pageSize) break;
      const total = totalOf(data);
      if (total !== null && page * pageSize + elements.length >= total) break;
    }
  }
  return out;
}

/** Inclusive YYYY-MM-DD days from `sinceDay` to `untilDay`, capped at `max`. */
function daysBetween(sinceDay: string, untilDay: string, max = 31): string[] {
  const [y1, m1, d1] = sinceDay.split('-').map(Number);
  const [y2, m2, d2] = untilDay.split('-').map(Number);
  const d = new Date(y1 ?? 1970, (m1 ?? 1) - 1, d1 ?? 1);
  const end = new Date(y2 ?? 1970, (m2 ?? 1) - 1, d2 ?? 1);
  const out: string[] = [];
  while (d.getTime() <= end.getTime() && out.length < max) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    out.push(`${y}-${m}-${day}`);
    d.setDate(d.getDate() + 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Mapping helpers. The API shape is not typed, so every field is pulled out
// defensively and non-conforming values collapse to null rather than throwing.
// ---------------------------------------------------------------------------

function pageSizeArg(pageSize: number | undefined): number {
  if (pageSize === undefined) return 200;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
    throw new RangeError(`pageSize must be an integer in 1..200, got ${JSON.stringify(pageSize)}`);
  }
  return pageSize;
}

interface RawCollection {
  _embedded?: { elements?: unknown[] };
  total?: unknown;
}

/** The collection's reported size, or null when the field is absent or junk. */
function totalOf(data: unknown): number | null {
  const total = (data as RawCollection | null)?.total;
  return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null;
}

function elementsOf(data: unknown): unknown[] {
  const coll = data as RawCollection | null;
  if (!coll || !Array.isArray(coll._embedded?.elements)) return [];
  return coll._embedded.elements;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function idOf(w: Record<string, unknown> | null): string | null {
  const id = w?.id;
  if (typeof id === 'number' && Number.isInteger(id)) return String(id);
  if (typeof id === 'string' && /^\d+$/.test(id)) return id;
  return null;
}

function statusOf(w: Record<string, unknown> | null): string | null {
  const links = w?._links as Record<string, unknown> | undefined;
  const status = links?.status as Record<string, unknown> | undefined;
  return str(status?.title);
}

function projectIdentifierOf(w: Record<string, unknown> | null): string | null {
  const links = w?._links as Record<string, unknown> | undefined;
  const project = links?.project as Record<string, unknown> | undefined;
  const href = str(project?.href);
  if (!href) return null;
  const segment = href.split('/').filter(Boolean).pop();
  return segment ?? null;
}

function summaryOf(raw: unknown): WorkPackageSummary {
  const w = raw as Record<string, unknown> | null;
  const id = idOf(w);
  return {
    id: id ?? '',
    subject: str(w?.subject) ?? '',
    status: statusOf(w),
    spentMinutes: parseIsoDurationToMinutes(str(w?.spentTime)),
    estimatedMinutes: parseIsoDurationToMinutes(str(w?.estimatedTime)),
  };
}

/** A work package that moved, or null when the row has no id or timestamp. */
function activityOf(raw: unknown): WorkPackageActivity | null {
  const w = raw as Record<string, unknown> | null;
  const id = idOf(w);
  const updatedAt = str(w?.updatedAt);
  if (!id || !updatedAt) return null;
  return {
    id,
    subject: str(w?.subject) ?? '',
    status: statusOf(w),
    updatedAt,
    projectIdentifier: projectIdentifierOf(w),
  };
}

/** A project's numeric id, identifier, and display name. */
export interface ProjectRef {
  id: string;
  identifier: string;
  name: string;
}

export interface ListProjectsOptions {
  url: string;
  apiKey: string;
  pageSize?: number;
}

/**
 * List every visible project as (numeric id → identifier).
 *
 * Work packages link to their project by numeric id (`/api/v3/projects/6`), but
 * the hours config maps by identifier (`"elevate215"`), so the activity source
 * needs this bridge. One request, and the result is small.
 */
export async function listProjects(opts: ListProjectsOptions): Promise<ProjectRef[]> {
  const pageSize = pageSizeArg(opts.pageSize);
  const conn: OpenProjectConnection = { url: opts.url, apiKey: opts.apiKey };
  const out: ProjectRef[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page + 1; // a 1-based page number — see listWorkPackagesUpdatedBetween
    const data = await getJson(conn, `/api/v3/projects?pageSize=${pageSize}&offset=${offset}`);
    const elements = elementsOf(data);
    for (const raw of elements) {
      const p = raw as Record<string, unknown> | null;
      const id = idOf(p);
      const identifier = str(p?.identifier);
      if (!id || !identifier) continue;
      out.push({ id, identifier, name: str(p?.name) ?? identifier });
    }
    if (elements.length < pageSize) break;
    const total = totalOf(data);
    if (total !== null && page * pageSize + elements.length >= total) break;
  }
  return out;
}

function detailOf(raw: unknown): WorkPackageDetail {
  const w = raw as Record<string, unknown> | null;
  const base = summaryOf(raw);
  const links = w?._links as Record<string, unknown> | undefined;
  const type = links?.type as Record<string, unknown> | undefined;
  return {
    ...base,
    remainingMinutes: parseIsoDurationToMinutes(str(w?.remainingTime)),
    projectIdentifier: projectIdentifierOf(w),
    type: str(type?.title),
  };
}
