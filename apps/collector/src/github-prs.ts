// ---------------------------------------------------------------------------
// GitHub pull requests as a signal source.
//
// The deeper sweep's first leg. A commit only exists when you wrote code; a PR
// records the work around it — opening, merging, and above all *reviewing*
// someone else's PR, which leaves no commit of your own and is invisible to
// every other source. This is the only evidence that sees review work.
//
// Driven by the `gh` CLI rather than the REST API: it already carries the
// operator's auth, and `gh search prs` speaks the same qualifiers the skill
// documents. Graceful — `gh` missing or unauthenticated is one warning, and a
// failed day is skipped without costing the others.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { localDayKey, type ProjectDef, type Signal } from '@hours/core';
import { ghLimiter } from './gh-limiter.js';
import { projectKeyBySlug, watchedRepos } from './repo-map.js';

const exec = promisify(execFile);

/** Hard bound on the window: a daemon sweep must not fan out into dozens of gh calls. */
const MAX_DAYS = 14;

export interface CollectGitHubPrOptions {
  since: Date;
  /** Upper bound; defaults to now. */
  until?: Date;
  /** GitHub login. Resolved from `gh api user` when omitted. */
  author?: string | null;
  projects: readonly ProjectDef[];
}

export interface GitHubPrResult {
  signals: Signal[];
  warnings: string[];
}

interface PrRow {
  number: number;
  title: string;
  state: string;
  updatedAt: string;
  repository: { nameWithOwner: string };
}

let loginCache: string | null | undefined;

/** The authenticated user's login, or null when gh cannot say. Cached per process. */
async function resolveLogin(): Promise<string | null> {
  if (loginCache !== undefined) return loginCache;
  try {
    const { stdout } = await exec('gh', ['api', 'user', '--jq', '.login'], { timeout: 15_000 });
    loginCache = stdout.trim() || null;
  } catch {
    loginCache = null;
  }
  return loginCache;
}

async function searchPrs(login: string, day: string, mode: 'authored' | 'reviewed'): Promise<PrRow[]> {
  const args = [
    'search',
    'prs',
    mode === 'authored' ? `--author=${login}` : `--reviewed-by=${login}`,
    `--updated=${day}`,
    '--limit',
    '100',
    '--json',
    'repository,number,title,state,updatedAt',
  ];
  const { stdout } = await ghLimiter.run(`search:${mode}:${login}:${day}`, () =>
    exec('gh', args, { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 }),
  );
  const raw = stdout.trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isPrRow);
}

function isPrRow(v: unknown): v is PrRow {
  const r = v as Record<string, unknown> | null;
  const repo = r?.['repository'] as Record<string, unknown> | undefined;
  return (
    typeof r?.['number'] === 'number' &&
    typeof r?.['title'] === 'string' &&
    typeof r?.['state'] === 'string' &&
    typeof r?.['updatedAt'] === 'string' &&
    typeof repo?.['nameWithOwner'] === 'string'
  );
}

/** Every local day in [since, until], oldest first, capped at MAX_DAYS. */
function daysBetween(since: Date, until: Date): string[] {
  const out: string[] = [];
  const d = new Date(since.getFullYear(), since.getMonth(), since.getDate());
  const end = new Date(until.getFullYear(), until.getMonth(), until.getDate());
  while (d.getTime() <= end.getTime() && out.length < MAX_DAYS) {
    out.push(localDayKey(d));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

export async function collectGitHubPrSignals(
  opts: CollectGitHubPrOptions,
): Promise<GitHubPrResult> {
  const warnings: string[] = [];
  const login = opts.author ?? (await resolveLogin());
  if (!login) {
    return {
      signals: [],
      warnings: ['github: `gh` is unavailable or not authenticated — PR collection skipped'],
    };
  }

  const bySlug = projectKeyBySlug(await watchedRepos(opts.projects));
  const days = daysBetween(opts.since, opts.until ?? new Date());
  const signals: Signal[] = [];
  const unmapped = new Set<string>();

  for (const day of days) {
    for (const mode of ['authored', 'reviewed'] as const) {
      let prs: PrRow[];
      try {
        prs = await searchPrs(login, day, mode);
      } catch (err) {
        warnings.push(`github: ${mode} PR search for ${day} failed: ${msg(err)}`);
        continue;
      }
      for (const pr of prs) {
        const at = new Date(pr.updatedAt);
        if (Number.isNaN(at.getTime())) continue;
        const slug = pr.repository.nameWithOwner.toLowerCase();
        const projectKey = bySlug.get(slug) ?? null;
        if (projectKey === null) unmapped.add(pr.repository.nameWithOwner);

        const where = `${pr.repository.nameWithOwner}#${pr.number}`;
        signals.push({
          // The UTC day of the update matches the `--updated` qualifier, so the
          // key is stable across sweeps and never depends on the window.
          sourceId: `ghpr:${mode}:${slug}:${pr.number}:${pr.updatedAt.slice(0, 10)}`,
          kind: 'github_pr',
          at,
          projectKey,
          subject:
            mode === 'authored'
              ? `${pr.title} (${where}, ${pr.state})`
              : `${pr.title} (reviewed ${where})`,
        });
      }
    }
  }

  for (const name of unmapped) {
    warnings.push(
      `github: ${name} is not a watched repo — its PRs are unattributed; add it to a project's repoPaths`,
    );
  }
  return { signals, warnings };
}

function msg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
