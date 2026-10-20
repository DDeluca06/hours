// ---------------------------------------------------------------------------
// OpenProject work-package activity as a signal source.
//
// The deeper sweep's second leg: a work package that reached "Developed" or
// "Closed", or that someone moved on, is work that left no commit of your own.
// The task-cache sync already reads work packages, but only to cache them —
// nothing surfaced *when* one moved, so a day spent closing out tasks drafted as
// a near-empty timesheet.
//
// One instance-wide filtered request (`updatedAt <>d [since, until]`) instead of
// a per-project scan. Graceful: no OpenProject configured is silent, a failed
// fetch is one warning, and the sweep continues.
//
// Caveat worth knowing: the list endpoint does not say *who* moved the package.
// The request is therefore limited to packages assigned to the API user, so a
// teammate's change on someone else's package never reads as your activity; a
// teammate's change on one of *yours* still can. The weight is deliberately below
// a commit's, and the review step shows the subject, so a wrong one is visible
// rather than silently billed.
// ---------------------------------------------------------------------------

import { loadConfig } from '@hours/config';
import { localDayKey, type Signal } from '@hours/core';
import {
  listProjects,
  listWorkPackagesUpdatedBetween,
  OpenProjectError,
} from '@hours/connector-openproject';

export interface CollectWorkPackageSignalsOptions {
  since: Date;
  /** Upper bound; defaults to now. */
  until?: Date;
}

export interface WorkPackageActivityResult {
  signals: Signal[];
  warnings: string[];
}

export async function collectWorkPackageSignals(
  opts: CollectWorkPackageSignalsOptions,
): Promise<WorkPackageActivityResult> {
  const cfg = loadConfig();
  const { url, apiKey, projects } = cfg.openproject;

  // No OpenProject configured is the normal state on a machine without secrets.
  if (!url || !apiKey || !projects) return { signals: [], warnings: [] };

  const until = opts.until ?? new Date();
  const warnings: string[] = [];
  const signals: Signal[] = [];

  try {
    const [wps, opProjects] = await Promise.all([
      listWorkPackagesUpdatedBetween({
        url,
        apiKey,
        sinceDay: localDayKey(opts.since),
        untilDay: localDayKey(until),
        assignedToMe: true,
      }),
      listProjects({ url, apiKey }),
    ]);

    // A work package links to its project by numeric id; the hours config maps
    // by identifier, so bridge the two here.
    const identifierById = new Map(opProjects.map((p) => [p.id, p.identifier]));
    const hoursKeyByIdentifier = new Map(Object.entries(projects).map(([k, v]) => [v, k]));
    const unmappedProjects = new Set<string>();

    for (const wp of wps) {
      const updatedAt = new Date(wp.updatedAt);
      if (Number.isNaN(updatedAt.getTime())) continue;
      if (updatedAt < opts.since || updatedAt > until) continue;

      const identifier = wp.projectIdentifier
        ? identifierById.get(wp.projectIdentifier)
        : undefined;
      const projectKey = identifier ? (hoursKeyByIdentifier.get(identifier) ?? null) : null;
      if (identifier && projectKey === null) unmappedProjects.add(identifier);

      signals.push({
        // The day comes from the update itself, never the collection window, so
        // the same move always keys the same way.
        sourceId: `opwp:${wp.id}:${wp.updatedAt.slice(0, 10)}`,
        kind: 'op_work_package',
        at: updatedAt,
        projectKey,
        subject: `${wp.status ?? 'updated'}: #${wp.id} ${wp.subject}`,
      });
    }

    for (const identifier of unmappedProjects) {
      warnings.push(
        `openproject: project "${identifier}" has activity but no hours key — add it to openproject.projects to attribute it`,
      );
    }
    return { signals, warnings };
  } catch (err) {
    warnings.push(`openproject activity: ${describeFailure(err)}`);
    return { signals: [], warnings };
  }
}

function describeFailure(err: unknown): string {
  if (err instanceof OpenProjectError) {
    return `OpenProjectError (status ${err.status}): ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}
