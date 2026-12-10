// ---------------------------------------------------------------------------
// Repo discovery: git activity in repos no project claims.
//
// The sweep only reads a project's `repoPaths`, so a day worked in a repo that
// was never added to the registry is invisible — the exact gap that left an
// entire afternoon off the sheet. This scans each configured `watchRoots`
// directory for git repos, skips the ones a project already watches, and emits
// their commits as *unattributed* signals (projectKey null).
//
// Unattributed is the point: reconstruct reports such a block instead of
// creating an entry for it, and its signals stay unconsumed, so adding the repo
// to a project later still attributes the work. A repo whose remote matches a
// watched project's remote (a second checkout of the same repo) is attributed
// normally, and its commits dedupe against the first checkout by sha. Linked
// worktrees of a watched repo are skipped outright: they share its refs, so the
// watched checkout's `--all` log already saw their commits.
// ---------------------------------------------------------------------------

import { readdirSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { ProjectDef, Signal } from '@hours/core';
import {
  collectGitSignals,
  gitCommonDir,
  gitIdentity,
  gitRemoteUrls,
  isGitRepo,
  normalizeGitHubRemote,
} from './git.js';
import { projectKeyBySlug, watchedRepos } from './repo-map.js';

export interface CollectDiscoveredRepoOptions {
  /** Directories whose immediate subdirectories are probed for git repos. */
  roots: readonly string[];
  projects: readonly ProjectDef[];
  since: Date;
  /** Restrict to your own commits. Defaults to each repo's configured email. */
  authorEmail?: string | null;
}

export interface DiscoveredRepoResult {
  signals: Signal[];
  warnings: string[];
}

export async function collectDiscoveredRepoSignals(
  opts: CollectDiscoveredRepoOptions,
): Promise<DiscoveredRepoResult> {
  const warnings: string[] = [];
  const signals: Signal[] = [];

  const repos = await watchedRepos(opts.projects);
  const bySlug = projectKeyBySlug(repos);
  const known = new Set<string>();
  for (const r of repos) {
    try {
      known.add(realpathSync(r.path));
    } catch {
      // A configured path that no longer exists is reported by the git sweep;
      // here it simply cannot be "known".
    }
  }

  for (const root of opts.roots) {
    let names: string[];
    try {
      names = readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch (err) {
      warnings.push(`discovery: cannot read ${root}: ${msg(err)}`);
      continue;
    }

    for (const name of names) {
      const path = join(root, name);
      let real: string;
      try {
        real = realpathSync(path);
      } catch {
        continue;
      }
      if (known.has(real)) continue;
      if (!(await isGitRepo(path))) continue;
      if (await isWorktreeOfKnown(path, known)) continue;

      const urls = await gitRemoteUrls(path);
      const slugs = urls
        .map((u) => normalizeGitHubRemote(u))
        .filter((s): s is string => s !== null);
      const projectKey = slugs.map((s) => bySlug.get(s)).find((k) => k !== undefined) ?? null;

      const authorEmail =
        opts.authorEmail === undefined
          ? (await gitIdentity(path)).email || undefined
          : (opts.authorEmail ?? undefined);
      const gitOpts = { since: opts.since, ...(authorEmail ? { authorEmail } : {}) };

      const project: ProjectDef = {
        key: projectKey ?? `discovered:${name}`,
        name,
        sheetTab: '',
        repoPaths: [path],
      };
      try {
        const commits = await collectGitSignals(project, path, gitOpts);
        for (const s of commits) {
          signals.push(projectKey ? s : { ...s, projectKey: null });
        }
        if (projectKey === null && commits.length > 0) {
          warnings.push(
            `discovery: ${path} has ${commits.length} commit(s) with no project — add it to a project's repoPaths to bill it`,
          );
        }
      } catch (err) {
        warnings.push(`discovery ${path}: ${msg(err)}`);
      }
    }
  }

  return { signals, warnings };
}

/**
 * True when the repo is a linked worktree whose shared git dir lives inside a
 * watched repo — its commits are already visible to that repo's `--all` log.
 */
async function isWorktreeOfKnown(repoPath: string, known: ReadonlySet<string>): Promise<boolean> {
  const common = await gitCommonDir(repoPath);
  if (!common) return false;
  const abs = resolve(repoPath, common);
  for (const k of known) {
    if (abs === join(k, '.git') || abs.startsWith(k + sep)) return true;
  }
  return false;
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
