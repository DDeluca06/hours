import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectT3RunSignals } from './t3-runs.js';

const stamp = (time: string): string => `2026-08-12T${time}:00.000Z`;
let root: string;
let dbPath: string;
let db: Database.Database;
let repo: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hours-t3-'));
  dbPath = join(root, 't3.sqlite');
  repo = join(root, 'repo');
  db = new Database(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT, status TEXT,
      requested_at TEXT, payload_json TEXT, completed_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, payload_json TEXT
    );
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT);
  `);
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

interface RunFixture {
  provider?: string;
  status?: string;
  request?: string;
  start?: string | null;
  end?: string | null;
  workspace?: string | null;
  worktree?: string;
  branch?: string;
  subagent?: boolean;
}

function addRun(id: string, fixture: RunFixture = {}): void {
  const {
    provider = 'codex', status = 'completed', request = '09:45',
    start = '09:50', end = '10:30', workspace = repo,
    worktree, branch, subagent = false,
  } = fixture;
  db.prepare('INSERT INTO projection_projects VALUES (?, ?)').run(id, workspace);
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?)').run(
    id, id, 'Fix the retry loop', JSON.stringify({
      branch,
      worktreePath: worktree,
      lineage: subagent ? { relationshipToParent: 'subagent' } : undefined,
    }),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id, id, provider, status, stamp(request), JSON.stringify({
      startedAt: start === null ? undefined : stamp(start),
      completedAt: end === null ? undefined : stamp(end),
      workStartedAt: stamp('09:40'),
    }),
    end === null ? null : stamp(end),
  );
}

function collect(options: { since?: string; includeSubagents?: boolean; maxSpanMin?: number } = {}) {
  const { since = '10:00', ...rest } = options;
  return collectT3RunSignals({
    dbPath,
    since: new Date(stamp(since)),
    projects: [{ key: 'repo', name: 'Repo', sheetTab: 'Hours', repoPaths: [repo] }],
    ...rest,
  });
}

describe('collectT3RunSignals', () => {
  it('windows on completion, measures actual execution, and resolves the workspace and branch', () => {
    addRun('one', { branch: 't3/136-retry' });
    expect(collect()).toEqual({
      signals: [{
        sourceId: 't3:one',
        kind: 't3_run',
        at: new Date(stamp('09:50')),
        until: new Date(stamp('10:30')),
        projectKey: 'repo',
        subject: 'Fix the retry loop',
        taskId: '136',
      }],
      warnings: [],
    });
    expect(collect({ since: '10:15' }).signals.map((s) => s.sourceId)).toEqual(['t3:one']);
    expect(collect({ since: '10:31' }).signals).toEqual([]);
  });

  it('keeps a run requested hours before the window that completed inside it', () => {
    addRun('queued', { request: '05:00', start: '09:30', end: '10:30' });
    expect(collect().signals.map((x) => x.sourceId)).toEqual(['t3:queued']);
  });

  it('caps execution time without moving the completion filter', () => {
    addRun('one', { request: '09:45', end: '12:30' });
    expect(collect({ since: '10:35', maxSpanMin: 10 }).signals[0]?.until).toEqual(new Date(stamp('10:00')));
  });

  it('collects only the two providers owned by T3, even with subagents enabled', () => {
    addRun('one');
    addRun('two', { provider: 'antigravity' });
    addRun('three', { provider: 'claudeAgent' });
    addRun('four', { provider: 'opencode' });
    for (const includeSubagents of [false, true]) {
      expect(collect({ includeSubagents }).signals.map((s) => s.sourceId).sort()).toEqual(['t3:one', 't3:two']);
    }
  });

  it('requires opt-in for subagent threads', () => {
    addRun('child', { subagent: true });
    expect(collect().signals).toEqual([]);
    expect(collect({ includeSubagents: true }).signals.map((s) => s.sourceId)).toEqual(['t3:child']);
  });

  it('skips a running run until it completes', () => {
    addRun('running', { status: 'running', end: null });
    expect(collect().signals).toEqual([]);
    db.prepare(`
      UPDATE orchestration_v2_projection_runs
      SET status = 'completed', payload_json = json_set(payload_json, '$.completedAt', ?)
      WHERE run_id = ?
    `).run(stamp('10:30'), 'running');
    expect(collect().signals[0]).toMatchObject({
      sourceId: 't3:running', until: new Date(stamp('10:30')),
    });
  });

  it.each(['interrupted', 'cancelled', 'failed', 'rolled_back'])('keeps measured %s runs', (status) => {
    addRun('terminal', { status });
    expect(collect().signals).toHaveLength(1);
  });

  it('skips absent or backwards execution timestamps and unknown statuses', () => {
    addRun('no-start', { start: null });
    addRun('no-end', { end: null });
    addRun('backwards', { start: '11:00' });
    addRun('unknown', { status: 'queued' });
    expect(collect().signals).toEqual([]);
  });

  it('follows a linked worktree back to its repo and leaves a range branch taskless', () => {
    const worktree = join(root, 'linked');
    const admin = join(repo, '.git', 'worktrees', 'linked');
    mkdirSync(admin, { recursive: true });
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), `gitdir: ${admin}\n`);
    writeFileSync(join(admin, 'gitdir'), `${join(worktree, '.git')}\n`);
    addRun('linked', { workspace: '/other', worktree, branch: 't3/wp-1180-1190' });
    addRun('outside', { workspace: null });
    const { signals } = collect();
    expect(signals.find((s) => s.sourceId === 't3:linked')?.projectKey).toBe('repo');
    expect(signals.find((s) => s.sourceId === 't3:linked')?.taskId).toBeUndefined();
    expect(signals.find((s) => s.sourceId === 't3:outside')?.projectKey).toBeNull();
  });

  it('is quiet about an absent store', () => {
    dbPath = join(root, 'absent.sqlite');
    expect(collect()).toEqual({ signals: [], warnings: [] });
  });

  it('warns when the store is not SQLite', () => {
    dbPath = join(root, 'not-sqlite');
    writeFileSync(dbPath, 'this is not a database');
    expect(collect()).toEqual({
      signals: [], warnings: [expect.stringMatching(/t3 runs: .*not a database/i)],
    });
  });

  it('warns when the schema is missing', () => {
    db.exec('DROP TABLE orchestration_v2_projection_runs');
    expect(collect()).toEqual({
      signals: [], warnings: [expect.stringMatching(/t3 runs: .*no such table/i)],
    });
  });
});
