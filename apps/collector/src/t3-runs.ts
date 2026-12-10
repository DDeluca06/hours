import Database from 'better-sqlite3';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_MAX_SPAN_MIN,
  projectForPath,
  taskRefFromBranch,
  type ProjectDef,
  type Signal,
} from '@hours/core';
import { localizeHome, resolveWorktreePath } from './worktrees.js';

export const T3_STATE_DB = join(homedir(), '.t3', 'userdata', 'statev2.sqlite');

export interface CollectT3RunsOptions {
  since: Date;
  projects: readonly ProjectDef[];
  includeSubagents?: boolean;
  dbPath?: string;
  maxSpanMin?: number;
  remapHome?: boolean;
}

export interface T3RunsResult {
  signals: Signal[];
  warnings: string[];
}

interface RunRow {
  run_id: string;
  status: string;
  started_at: string | null;
  completed_at: string | null;
  title: string | null;
  branch: string | null;
  worktree_path: string | null;
  rel: string | null;
  workspace_root: string | null;
}

const TERMINAL_STATUSES = new Set(['completed', 'interrupted', 'cancelled', 'failed', 'rolled_back']);

// Provider ownership stays fixed across harness toggles. Claude and OpenCode
// runs already have their own source IDs, even when those readers are off.
const RUNS_QUERY = `
SELECT r.run_id, r.provider, r.status,
  json_extract(r.payload_json, '$.startedAt') AS started_at,
  json_extract(r.payload_json, '$.completedAt') AS completed_at,
  t.title, json_extract(t.payload_json, '$.branch') AS branch,
  json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
  json_extract(t.payload_json, '$.lineage.relationshipToParent') AS rel,
  p.workspace_root
FROM orchestration_v2_projection_runs r
JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
LEFT JOIN projection_projects p ON p.project_id = t.project_id
WHERE r.provider IN ('codex', 'antigravity') AND (r.completed_at IS NULL OR r.completed_at >= :since)
`;

export function collectT3RunSignals(opts: CollectT3RunsOptions): T3RunsResult {
  const dbPath = opts.dbPath ?? T3_STATE_DB;
  const maxSpanMin = opts.maxSpanMin ?? DEFAULT_MAX_SPAN_MIN;
  const localPath = opts.remapHome === false ? (path: string) => path : localizeHome;
  let db: Database.Database | undefined;
  try {
    if (!statSync(dbPath, { throwIfNoEntry: false })) return { signals: [], warnings: [] };
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });

    // Window on COMPLETION, not request: a run requested long before `since`
    // (queued, or just long) that finished inside the window must survive.
    // `requested_at` has no bearing on when the work ended. Rows with no
    // completed_at are still running and are skipped below.
    const since = opts.since.toISOString();
    const rows = db.prepare<{ since: string }, RunRow>(RUNS_QUERY).all({ since });
    const signals: Signal[] = [];
    for (const row of rows) {
      if (!TERMINAL_STATUSES.has(row.status) || !row.started_at || !row.completed_at) continue;
      if (row.rel === 'subagent' && !opts.includeSubagents) continue;
      const start = Date.parse(row.started_at);
      const end = Date.parse(row.completed_at);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end < opts.since.getTime()) {
        continue;
      }

      const workspace = row.workspace_root ? localPath(row.workspace_root) : '';
      const worktree = row.worktree_path ? localPath(row.worktree_path) : '';
      const project = projectForPath(workspace, opts.projects) ??
        projectForPath(resolveWorktreePath(worktree, opts.projects), opts.projects);
      const taskId = row.branch ? taskRefFromBranch(row.branch) : null;
      signals.push({
        sourceId: `t3:${row.run_id}`,
        kind: 't3_run',
        at: new Date(start),
        until: new Date(Math.min(end, start + maxSpanMin * 60_000)),
        projectKey: project?.key ?? null,
        ...(row.title ? { subject: row.title } : {}),
        ...(taskId ? { taskId } : {}),
      });
    }
    return { signals, warnings: [] };
  } catch (err) {
    return { signals: [], warnings: [`t3 runs: ${err instanceof Error ? err.message : String(err)}`] };
  } finally {
    db?.close();
  }
}
