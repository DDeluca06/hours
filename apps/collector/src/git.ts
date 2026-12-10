// ---------------------------------------------------------------------------
// Git as a signal source.
//
// Commits are the highest-quality passive evidence available: timestamped,
// attributed, and they carry both a subject and the exact files touched. We read
// them with `git log` rather than a library — no dependency, and the format is
// stable.
//
// Two deliberate choices:
//   * Author date, not commit date. A rebase rewrites commit dates and would
//     teleport last week's work onto today's timesheet.
//   * All local branches plus the reflog window, not just HEAD. Work on a branch
//     you have since switched away from still happened.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseTaskRefs, taskRefFromBranch, type ProjectDef, type Signal } from '@hours/core';

const exec = promisify(execFile);

const FIELD = '';
const RECORD = '';

async function git(repoPath: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-C', repoPath, ...args], {
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

export async function isGitRepo(repoPath: string): Promise<boolean> {
  try {
    const out = await git(repoPath, ['rev-parse', '--is-inside-work-tree']);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/** Every remote URL on the repo (origin, upstream, …), or [] when it has none. */
export async function gitRemoteUrls(repoPath: string): Promise<string[]> {
  try {
    const names = (await git(repoPath, ['remote']))
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const urls: string[] = [];
    for (const name of names) {
      try {
        const url = (await git(repoPath, ['remote', 'get-url', name])).trim();
        if (url) urls.push(url);
      } catch {
        // A remote with no URL is not a failure.
      }
    }
    return urls;
  } catch {
    return [];
  }
}

/**
 * The repo's shared git directory — for a linked worktree, the main checkout's
 * `.git`; for the main checkout, its own. Used to recognise a worktree of a repo
 * the sweep already reads, whose refs are shared and whose commits would
 * otherwise be re-collected.
 */
export async function gitCommonDir(repoPath: string): Promise<string | null> {
  try {
    const out = (await git(repoPath, ['rev-parse', '--git-common-dir'])).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Normalize a GitHub remote to `owner/name`, lowercased, or null.
 *
 * Handles both the SSH (`git@github.com:Owner/Name.git`) and HTTPS
 * (`https://github.com/Owner/Name.git`) forms. GitHub treats owner/repo
 * case-insensitively, so the lowercased slug is what a `gh` result matches.
 */
export function normalizeGitHubRemote(url: string): string | null {
  const m = /github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(url.trim());
  if (!m || !m[1] || !m[2]) return null;
  return `${m[1]}/${m[2]}`.toLowerCase();
}

/** The identities git will attribute your commits to, for filtering. */
export async function gitIdentity(repoPath: string): Promise<{ name: string; email: string }> {
  const [name, email] = await Promise.all([
    git(repoPath, ['config', 'user.name']).then((s) => s.trim()).catch(() => ''),
    git(repoPath, ['config', 'user.email']).then((s) => s.trim()).catch(() => ''),
  ]);
  return { name, email };
}

const MAINLINE = /^(?:[\w.-]+\/)?(?:main|master|develop|dev|trunk)$/;

/**
 * The one work-package ref a commit's branches agree on, or null.
 *
 * A commit made on `136-foo` with no `#136` in its message still belongs to 136.
 * `for-each-ref --contains` lists every branch that holds the commit; the ref
 * only counts when those branches name exactly one task. A commit that a second
 * task's branch was cut from sits on both, and guessing between them would bill
 * the wrong work package.
 */
export async function branchTaskRef(repoPath: string, sha: string): Promise<string | null> {
  let out: string;
  try {
    out = await git(repoPath, [
      'for-each-ref',
      `--contains=${sha}`,
      '--format=%(refname:short)',
      'refs/heads',
      'refs/remotes',
    ]);
  } catch {
    return null;
  }
  const refs = new Set<string>();
  for (const raw of out.split('\n')) {
    const name = raw.trim();
    // A commit on the mainline is also "contained" by every feature branch cut
    // from it afterwards, so a lone `136-foo` would claim all of main's history.
    // Mainline membership means the branch says nothing about this commit.
    if (MAINLINE.test(name)) return null;
    const ref = taskRefFromBranch(name);
    if (ref) refs.add(ref);
  }
  return refs.size === 1 ? ([...refs][0] ?? null) : null;
}

/**
 * A commit's work-package ref: the message wins (subject, then body — a footer
 * like "Fixes: 136" lives there), then whatever the containing branches agree on.
 */
export function commitTaskRef(subject: string, body: string, branchRef: string | null): string | null {
  return parseTaskRefs(subject)[0] ?? parseTaskRefs(body)[0] ?? branchRef;
}

/** Bound on per-commit branch lookups in one sweep; each is a git process. */
const MAX_BRANCH_LOOKUPS = 300;

export interface CollectGitOptions {
  /** Only commits at or after this instant. */
  since: Date;
  /** Restrict to commits authored by this email. Omit to take every author. */
  authorEmail?: string;
}

/**
 * Read commits from a repo as signals.
 *
 * sourceId is `git:<repoKey>:<sha>`, so re-scanning the same commit is a no-op
 * and the same sha appearing on two branches is recorded once.
 */
export async function collectGitSignals(
  project: ProjectDef,
  repoPath: string,
  opts: CollectGitOptions,
): Promise<Signal[]> {
  if (!(await isGitRepo(repoPath))) return [];

  const args = [
    'log',
    '--all',
    '--no-merges',
    `--since=${opts.since.toISOString()}`,
    // %aI is the author date in strict ISO-8601, which preserves the local
    // offset the commit was actually made in.
    `--pretty=format:${RECORD}%H${FIELD}%aI${FIELD}%ae${FIELD}%s${FIELD}%b${FIELD}`,
    '--name-only',
  ];
  if (opts.authorEmail) args.push(`--author=${opts.authorEmail}`);

  let raw: string;
  try {
    raw = await git(repoPath, args);
  } catch {
    // A repo with no commits yet exits non-zero; that is not an error here.
    return [];
  }

  const signals: Signal[] = [];
  let lookups = 0;
  for (const chunk of raw.split(RECORD)) {
    if (!chunk.trim()) continue;
    // The body spans lines, so the fields are split first and the paths are
    // whatever follows the last separator.
    const [sha, isoDate, email, subject, body = '', tail = ''] = chunk.split(FIELD);
    const pathLines = tail.split('\n');
    if (!sha || !isoDate) continue;

    const at = new Date(isoDate);
    if (Number.isNaN(at.getTime())) continue;
    if (opts.authorEmail && email && email.toLowerCase() !== opts.authorEmail.toLowerCase()) {
      continue;
    }

    const paths = pathLines.map((l) => l.trim()).filter(Boolean);

    let taskId = commitTaskRef(subject ?? '', body, null);
    if (!taskId && lookups < MAX_BRANCH_LOOKUPS) {
      lookups++;
      taskId = await branchTaskRef(repoPath, sha);
    }

    signals.push({
      sourceId: `git:${project.key}:${sha}`,
      kind: 'git_commit',
      at,
      projectKey: project.key,
      ...(subject ? { subject } : {}),
      ...(paths.length ? { paths } : {}),
      ...(taskId ? { taskId } : {}),
    });
  }

  return signals;
}

/**
 * Read branch checkouts from the reflog as signals.
 *
 * A checkout marks a context switch, which is exactly the boundary the block
 * inference wants — and a branch name like `writing/dev` or `grants/matcher` is
 * often a better description of the work than any single commit subject.
 */
export async function collectCheckoutSignals(
  project: ProjectDef,
  repoPath: string,
  opts: CollectGitOptions,
): Promise<Signal[]> {
  if (!(await isGitRepo(repoPath))) return [];

  let raw: string;
  try {
    raw = await git(repoPath, [
      'reflog',
      '--date=iso-strict',
      `--pretty=format:%gd${FIELD}%cI${FIELD}%gs`,
    ]);
  } catch {
    return [];
  }

  const signals: Signal[] = [];
  for (const line of raw.split('\n')) {
    const [ref, isoDate, message] = line.split(FIELD);
    if (!ref || !isoDate || !message) continue;
    const m = /^checkout: moving from (\S+) to (\S+)$/.exec(message.trim());
    if (!m) continue;

    const at = new Date(isoDate);
    if (Number.isNaN(at.getTime()) || at < opts.since) continue;

    signals.push({
      // The reflog selector (HEAD@{n}) shifts as the reflog grows, so it cannot
      // be part of the key — timestamp plus destination branch is stable.
      sourceId: `checkout:${project.key}:${at.toISOString()}:${m[2]}`,
      kind: 'git_branch',
      at,
      projectKey: project.key,
      subject: `switched to ${m[2]}`,
    });
  }

  return signals;
}
