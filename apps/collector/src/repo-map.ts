// ---------------------------------------------------------------------------
// Watched repos → GitHub slugs and project keys.
//
// Two of the deeper-sweep sources need to know which project a repository
// belongs to: the GitHub PR source matches a PR's `owner/name` against a
// watched repo, and the discovery source does the same for a repo no project
// claims. Both derive it from the repo's own `origin` remote rather than a
// second config list, so the mapping cannot drift from `repoPaths`.
// ---------------------------------------------------------------------------

import type { ProjectDef } from '@hours/core';
import { gitRemoteUrls, normalizeGitHubRemote } from './git.js';

export interface WatchedRepo {
  path: string;
  projectKey: string;
  /**
   * Every GitHub `owner/name` this repo points at (origin *and* upstream),
   * lowercased. A fork's PRs live on `upstream`, so matching only `origin`
   * would leave a fork's PRs unattributed.
   */
  slugs: string[];
}

/** Every configured repo, with the GitHub slugs its remotes point at. */
export async function watchedRepos(projects: readonly ProjectDef[]): Promise<WatchedRepo[]> {
  const out: WatchedRepo[] = [];
  for (const project of projects) {
    for (const path of project.repoPaths) {
      const urls = await gitRemoteUrls(path);
      const slugs = [
        ...new Set(urls.map((u) => normalizeGitHubRemote(u)).filter((s): s is string => s !== null)),
      ];
      out.push({ path, projectKey: project.key, slugs });
    }
  }
  return out;
}

/** GitHub slug → project key, for matching a PR's repository to a project. */
export function projectKeyBySlug(repos: readonly WatchedRepo[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of repos) {
    for (const slug of r.slugs) map.set(slug, r.projectKey);
  }
  return map;
}
