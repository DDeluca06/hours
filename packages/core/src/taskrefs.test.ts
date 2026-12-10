import { describe, expect, it } from 'vitest';
import { agreeOnTask, parseTaskRefs, signalTaskRef, taskRefFromBranch } from './taskrefs.js';

describe('parseTaskRefs', () => {
  it('finds a bare hash ref', () => {
    expect(parseTaskRefs('#136')).toEqual(['136']);
  });

  it('finds multiple hash refs in order', () => {
    expect(parseTaskRefs('#136 then #137')).toEqual(['136', '137']);
  });

  it('finds a hash ref in the middle of a sentence', () => {
    expect(parseTaskRefs('fixed #136 in the merge')).toEqual(['136']);
    expect(parseTaskRefs('see #136, then the docs')).toEqual(['136']);
  });

  it.each(['closes', 'fixes', 'refs', 'resolves'])('finds "%s" with a hash', (kw) => {
    expect(parseTaskRefs(`${kw} #136`)).toEqual(['136']);
  });

  it.each(['closes', 'fixes', 'refs', 'resolves'])('finds "%s" without a hash', (kw) => {
    expect(parseTaskRefs(`${kw} 136`)).toEqual(['136']);
  });

  it('is case-insensitive on the keyword', () => {
    expect(parseTaskRefs('FIXES 136')).toEqual(['136']);
    expect(parseTaskRefs('Closes #136')).toEqual(['136']);
  });

  it('dedupes while preserving first-seen order', () => {
    expect(parseTaskRefs('closes #136 and fixes 136')).toEqual(['136']);
    expect(parseTaskRefs('#137 closes #136')).toEqual(['137', '136']);
  });

  it('does not treat a bare verb as a ref', () => {
    expect(parseTaskRefs('fix 136')).toEqual([]);
  });

  it('returns [] for text without refs and for empty text', () => {
    expect(parseTaskRefs('just some work')).toEqual([]);
    expect(parseTaskRefs('')).toEqual([]);
  });
});

describe('parseTaskRefs — broadened shapes', () => {
  it('reads WP spellings', () => {
    expect(parseTaskRefs('WP-136 matcher')).toEqual(['136']);
    expect(parseTaskRefs('wp 136')).toEqual(['136']);
    expect(parseTaskRefs('OP#136')).toEqual(['136']);
    expect(parseTaskRefs('WP#136')).toEqual(['136']);
  });

  it('reads "Fixes: 136" and past-tense keywords', () => {
    expect(parseTaskRefs('Fixes: 136')).toEqual(['136']);
    expect(parseTaskRefs('closed 136')).toEqual(['136']);
    expect(parseTaskRefs('Resolved #136')).toEqual(['136']);
  });

  it('reads an OpenProject work-package URL', () => {
    expect(parseTaskRefs('see https://op.example.com/work_packages/136/activity')).toEqual(['136']);
  });

  it('reads refs in a multi-line body', () => {
    expect(parseTaskRefs('subject\n\nbody line\nFixes: 136')).toEqual(['136']);
  });

  it('ignores a trailing squash-merge suffix on the first line', () => {
    expect(parseTaskRefs('feat: add thing (#45)')).toEqual([]);
    expect(parseTaskRefs('feat: add thing #136 (#45)')).toEqual(['136']);
  });

  it('ignores owner/repo#N references', () => {
    expect(parseTaskRefs('thing (owner/repo#12, open)')).toEqual([]);
    expect(parseTaskRefs('thing (reviewed Some-Org/my.repo#12)')).toEqual([]);
    expect(parseTaskRefs('#136 thing (owner/repo#12, open)')).toEqual(['136']);
  });
});

describe('taskRefFromBranch — prefixes', () => {
  it.each(['t3/1180-1190', 't3/wp-1180-1190', '1180-1190-x', 't3/work-packages-1180-1190', '2026-01-x'])(
    'refuses ambiguous branches such as "%s"',
    (branch) => expect(taskRefFromBranch(branch)).toBeNull(),
  );

  it.each(['136-fix-2-things', 't3/136-foo', 'feature/136-x'])(
    'keeps the task on "%s"',
    (branch) => expect(taskRefFromBranch(branch)).toBe('136'),
  );

  it.each(['feat', 'bugfix', 'task', 'user/kristian', 'kristian', 'refactor'])(
    'strips the "%s/" prefix',
    (prefix) => {
      expect(taskRefFromBranch(`${prefix}/136-matcher`)).toBe('136');
    },
  );

  it('reads wp- prefixed and bare-number branches', () => {
    expect(taskRefFromBranch('wp-136-matcher')).toBe('136');
    expect(taskRefFromBranch('WP136-x')).toBe('136');
    expect(taskRefFromBranch('136')).toBe('136');
    expect(taskRefFromBranch('switched to 136')).toBe('136');
  });

  it('still refuses release/year and words without a number', () => {
    expect(taskRefFromBranch('release/2026-01')).toBeNull();
    expect(taskRefFromBranch('feature/login-v2')).toBeNull();
    expect(taskRefFromBranch('origin/main')).toBeNull();
  });
});

describe('taskRefFromBranch — original forms', () => {
  it('reads the raw branch form', () => {
    expect(taskRefFromBranch('136-matcher')).toBe('136');
  });

  it.each(['feature', 'fix', 'hotfix', 'chore', 'release'])('strips the "%s/" prefix', (prefix) => {
    expect(taskRefFromBranch(`${prefix}/136-matcher`)).toBe('136');
  });

  it('handles underscore and slash separators', () => {
    expect(taskRefFromBranch('136_foo')).toBe('136');
    expect(taskRefFromBranch('136/foo')).toBe('136');
  });

  it('handles the git_branch signal subject form', () => {
    expect(taskRefFromBranch('switched to 136-matcher')).toBe('136');
    expect(taskRefFromBranch('switched to feature/136-matcher')).toBe('136');
  });

  it('refuses a date-stamped branch that looks like a year', () => {
    // 2026 is not task 2026 — it is a date prefix ("2026-08-13"), and
    // attributing it would invent a work package that does not exist.
    expect(taskRefFromBranch('2026-08-13')).toBeNull();
    expect(taskRefFromBranch('switched to 2026-08-13')).toBeNull();
  });

  it('returns null for names without a leading task number', () => {
    expect(taskRefFromBranch('v2.0')).toBeNull();
    expect(taskRefFromBranch('master')).toBeNull();
    expect(taskRefFromBranch('main')).toBeNull();
    expect(taskRefFromBranch('')).toBeNull();
  });
});

describe('signalTaskRef', () => {
  it('parses git_commit subjects', () => {
    expect(signalTaskRef({ kind: 'git_commit', subject: 'fix #136' })).toBe('136');
    expect(signalTaskRef({ kind: 'git_commit', subject: 'refs 136' })).toBe('136');
    expect(signalTaskRef({ kind: 'git_commit', subject: 'no refs' })).toBeNull();
  });

  it('takes only the first ref of a multi-task subject', () => {
    expect(signalTaskRef({ kind: 'git_commit', subject: 'closes #136 and #137' })).toBe('136');
  });

  it('parses git_branch subjects', () => {
    expect(signalTaskRef({ kind: 'git_branch', subject: 'switched to 136-matcher' })).toBe('136');
    expect(signalTaskRef({ kind: 'git_branch', subject: 'switched to main' })).toBeNull();
  });

  it('parses claude_session subjects, including empty ones', () => {
    expect(signalTaskRef({ kind: 'claude_session', subject: 'worked on #136' })).toBe('136');
    expect(signalTaskRef({ kind: 'claude_session', subject: '' })).toBeNull();
  });

  it('reads T3 thread titles and prefers explicit branch evidence', () => {
    expect(signalTaskRef({ kind: 't3_run', subject: 'work on #136' })).toBe('136');
    expect(signalTaskRef({ kind: 't3_run', subject: 'work on #136', taskId: '140' })).toBe('140');
  });

  it('parses opencode_session subjects', () => {
    expect(signalTaskRef({ kind: 'opencode_session', subject: 'work on WP-136' })).toBe('136');
  });

  it('prefers a collector-assigned taskId over the subject', () => {
    expect(signalTaskRef({ kind: 'git_commit', subject: 'fix #1', taskId: '2' })).toBe('2');
    expect(signalTaskRef({ kind: 'heartbeat', taskId: '2' })).toBe('2');
  });

  it('does not let a PR number vote', () => {
    expect(signalTaskRef({ kind: 'github_pr', subject: 'tidy (owner/repo#12, open)' })).toBeNull();
  });

  it('returns null for kinds that never carry refs', () => {
    expect(signalTaskRef({ kind: 'file_edit', subject: '#136' })).toBeNull();
    expect(signalTaskRef({ kind: 'calendar' })).toBeNull();
  });

  it('returns null when the subject is absent', () => {
    expect(signalTaskRef({ kind: 'git_commit' })).toBeNull();
  });
});

describe('agreeOnTask', () => {
  it('agrees on a single ref', () => {
    expect(agreeOnTask(['136'])).toBe('136');
  });

  it('agrees when every signal names the same task', () => {
    expect(agreeOnTask(['136', '136', null])).toBe('136');
  });

  it('disagrees when signals name different tasks', () => {
    expect(agreeOnTask(['136', '137'])).toBeNull();
  });

  it('disagrees when nothing is named', () => {
    expect(agreeOnTask([null, null])).toBeNull();
    expect(agreeOnTask([])).toBeNull();
  });

  it('falls back to the one named task when the rest are silent', () => {
    expect(agreeOnTask([null, '136', null])).toBe('136');
  });
});
