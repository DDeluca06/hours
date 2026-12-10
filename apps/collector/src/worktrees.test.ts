import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectForPath, type ProjectDef } from '@hours/core';
import { resolveWorktreePath } from './worktrees.js';

let root: string;
let repo: string;
let worktree: string;
let projects: ProjectDef[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hours-worktrees-'));
  repo = join(root, 'repo');
  worktree = join(root, 'linked');
  mkdirSync(join(repo, '.git', 'worktrees', 'linked'), { recursive: true });
  mkdirSync(join(worktree, 'src'), { recursive: true });
  // Git records the worktree's own `.git` path in its admin dir; resolution
  // refuses a link that has no such back-reference (a pruned worktree).
  writeFileSync(join(repo, '.git', 'worktrees', 'linked', 'gitdir'), `${join(worktree, '.git')}\n`);
  projects = [{ key: 'repo', name: 'Repo', sheetTab: 'Hours', repoPaths: [join(root, 'other'), repo] }];
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('resolveWorktreePath', () => {
  it.each(['absolute', 'relative'])('resolves an %s gitdir via a secondary repo path', (kind) => {
    const target = kind === 'absolute' ? join(repo, '.git', 'worktrees', 'linked') : '../repo/.git/worktrees/linked';
    writeFileSync(join(worktree, '.git'), `gitdir: ${target}\n`);

    const path = resolveWorktreePath(join(worktree, 'src'), projects);
    expect(path).toBe(join(repo, 'src'));
    expect(projectForPath(path, projects)?.key).toBe('repo');
  });

  it('resolves a linked worktree whose common directory is a bare repo', () => {
    const bare = join(root, 'bare.git');
    const admin = join(bare, 'worktrees', 'linked');
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, 'commondir'), '../..\n');
    writeFileSync(join(admin, 'gitdir'), `${join(worktree, '.git')}\n`);
    writeFileSync(join(worktree, '.git'), `gitdir: ${admin}\n`);
    expect(resolveWorktreePath(join(worktree, 'src'), projects)).toBe(join(bare, 'src'));
  });

  it('preserves direct matches even after caching a mapping for another project list', () => {
    writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/linked\n');
    const cwd = join(worktree, 'src');
    expect(resolveWorktreePath(cwd, projects)).toBe(join(repo, 'src'));

    const direct = [{ key: 'direct', name: 'Direct', sheetTab: 'Hours', repoPaths: [worktree] }];
    expect(resolveWorktreePath(`${cwd}/`, direct)).toBe(`${cwd}/`);
    expect(resolveWorktreePath(cwd, direct)).toBe(cwd);
    expect(resolveWorktreePath(cwd, projects)).toBe(join(repo, 'src'));
  });

  it('leaves a deleted worktree unattributed even when it was resolved earlier', () => {
    writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/linked\n');
    expect(resolveWorktreePath(worktree, projects)).toBe(repo);
    rmSync(worktree, { recursive: true });
    expect(resolveWorktreePath(worktree, projects)).toBe(worktree);
  });

  it('leaves a worktree unattributed when its admin dir was pruned but the directory remains', () => {
    writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/linked\n');
    rmSync(join(repo, '.git', 'worktrees', 'linked'), { recursive: true });
    const cwd = join(worktree, 'src');
    expect(resolveWorktreePath(cwd, projects)).toBe(cwd);
  });

  it('refuses a gitdir whose admin dir points back at a different worktree', () => {
    writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/linked\n');
    writeFileSync(join(repo, '.git', 'worktrees', 'linked', 'gitdir'), `${join(root, 'elsewhere', '.git')}\n`);
    const cwd = join(worktree, 'src');
    expect(resolveWorktreePath(cwd, projects)).toBe(cwd);
  });

  it('leaves a submodule .git file unchanged', () => {
    writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/modules/sub\n');
    const cwd = join(worktree, 'src');
    expect(resolveWorktreePath(cwd, projects)).toBe(cwd);
  });

  it('leaves a path with no git marker unchanged', () => {
    const cwd = join(worktree, 'src');
    expect(resolveWorktreePath(cwd, projects)).toBe(cwd);
  });

  it('does not walk past the .git directory of a nested repo', () => {
    writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/linked\n');
    const cwd = join(worktree, 'src');
    expect(resolveWorktreePath(cwd, projects)).toBe(join(repo, 'src'));
    mkdirSync(join(cwd, '.git'));
    expect(resolveWorktreePath(cwd, projects)).toBe(cwd);
  });
});
