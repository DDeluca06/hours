import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { projectForPath, type ProjectDef } from '@hours/core';

const MAX_WALK_LEVELS = 8;
const CACHE_LIMIT = 512;
const resolvedPaths = new Map<string, { marker: string; ino: number; ctimeMs: number; path: string }>();

/**
 * Rewrite another machine's home directory onto this one.
 *
 * OpenCode's database is routinely synced or restored between machines, and the
 * paths inside it are absolute. The real data this was built against is full of
 * `/home/someone/...` on a box whose home is `/home/me` — without this,
 * every one of those sessions lands unattributed and has to be assigned by hand
 * during review.
 *
 * Only the home segment is replaced, so the project-relative part still has to
 * match a registered repo path. A stranger's home would have to contain a
 * directory at exactly the same sub-path to be mis-attributed, and the review
 * step is what catches that.
 */
export function localizeHome(path: string): string {
  const home = homedir();
  if (path === home || path.startsWith(`${home}/`)) return path;
  const match = /^\/(?:home|Users)\/[^/]+(\/.*)?$/.exec(path);
  if (!match) return path;
  return `${home}${match[1] ?? ''}`;
}

function commonRepo(dir: string, marker: string): string | null {
  const gitdir = /^gitdir: (.+)$/.exec(readFileSync(marker, 'utf-8').trim())?.[1];
  if (!gitdir) return null;
  const admin = resolve(dir, gitdir);
  const worktrees = dirname(admin);
  if (basename(worktrees) !== 'worktrees') return null;
  const common = dirname(worktrees);

  // Git writes the worktree's own `.git` path back into its admin dir. Without
  // this check a pruned worktree whose directory is still on disk (or any stray
  // `.git` file that merely names `…/.git/worktrees/x`) would keep attributing
  // its whole directory to the project — the deleted-worktree case the spec
  // says must stay unattributed, just reached from the other side.
  const backLink = readFileSync(join(admin, 'gitdir'), 'utf-8').trim();
  if (!backLink || realpathSync(resolve(admin, backLink)) !== realpathSync(marker)) return null;

  if (basename(common) === '.git') return dirname(common);

  // A bare repository is its own common dir. Verify the admin link so an
  // arbitrary gitdir under a directory named "worktrees" cannot claim a repo.
  const commonLink = readFileSync(join(admin, 'commondir'), 'utf-8').trim();
  return commonLink && resolve(admin, commonLink) === common ? common : null;
}

export function resolveWorktreePath(path: string, projects: readonly ProjectDef[]): string {
  if (projectForPath(path, projects) || !isAbsolute(path)) return path;
  const cached = resolvedPaths.get(path);

  try {
    let dir = resolve(path);
    for (let level = 0; level < MAX_WALK_LEVELS; level++) {
      const marker = join(dir, '.git');
      const info = statSync(marker, { throwIfNoEntry: false });
      if (info) {
        // Recheck the nearest marker before using the cache. A removed
        // worktree or a new nested repo must never inherit a cached mapping.
        if (!info.isFile()) return path;
        if (cached?.marker === marker && cached.ino === info.ino && cached.ctimeMs === info.ctimeMs) {
          return cached.path;
        }
        const repo = commonRepo(dir, marker);
        if (!repo) return path;
        const mapped = join(repo, relative(dir, path));
        if (resolvedPaths.size >= CACHE_LIMIT) resolvedPaths.clear();
        resolvedPaths.set(path, { marker, ino: info.ino, ctimeMs: info.ctimeMs, path: mapped });
        return mapped;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Worktrees can be removed during a sweep. Without a readable git link,
    // the collector has no evidence linking the path to a project.
  }
  resolvedPaths.delete(path);
  return path;
}
