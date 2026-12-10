import { describe, expect, it } from 'vitest';
import { commitTaskRef, normalizeGitHubRemote } from './git.js';

describe('normalizeGitHubRemote', () => {
  it('reads SSH and HTTPS remotes as a lowercased owner/name', () => {
    expect(normalizeGitHubRemote('git@github.com:LaunchPadPhilly/elevate215.git')).toBe(
      'launchpadphilly/elevate215',
    );
    expect(normalizeGitHubRemote('https://github.com/DDeluca06/hours.git')).toBe('ddeluca06/hours');
    // A remote without the .git suffix is the same repo.
    expect(normalizeGitHubRemote('https://github.com/DDeluca06/hours')).toBe('ddeluca06/hours');
  });

  it('returns null for a non-GitHub or empty remote', () => {
    expect(normalizeGitHubRemote('git@miligit:Milisource/RPManager.git')).toBeNull();
    expect(normalizeGitHubRemote('')).toBeNull();
  });
});

describe('commitTaskRef', () => {
  it('prefers the subject, then the body, then the branch', () => {
    expect(commitTaskRef('fix #1', 'Fixes: 2', '3')).toBe('1');
    expect(commitTaskRef('fix thing', 'Fixes: 2', '3')).toBe('2');
    expect(commitTaskRef('fix thing', 'no ref here', '3')).toBe('3');
    expect(commitTaskRef('fix thing', '', null)).toBeNull();
  });

  it('ignores a squash-merge PR suffix', () => {
    expect(commitTaskRef('fix thing (#45)', '', null)).toBeNull();
  });
});
