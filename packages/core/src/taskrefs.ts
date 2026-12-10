// ---------------------------------------------------------------------------
// Task reference parsing.
//
// Signals carry prose — commit messages, branch names, session subjects — and
// some of that prose names an OpenProject task ("fix #136",
// "feature/136-matcher"). This module extracts those refs deterministically.
// Parsing is pure: it never consults the task cache, so the same signal always
// parses the same way. The cache check lives in apps/collector, where the DB is
// reachable.
//
// The philosophy matches project attribution: unattributed rather than
// guessed. A ref sticks only when a block's signals *agree* on it
// (`agreeOnTask`), and the collector additionally refuses refs the cache has
// never seen.
// ---------------------------------------------------------------------------

// One alternation, scanned left to right, so refs come out in the order the
// prose mentions them:
//   #136                      — `\b` on the digit side keeps "#136" from matching
//                               inside a longer number like "#1369"
//   closes|fixes|... [:] [#]n — GitHub-style keywords, "Fixes: 136", "CLOSED 136"
//   WP-136 / WP 136 / WP#136  — the OpenProject spelling
//   /work_packages/136        — a pasted OpenProject URL
// A bare "fix 136" is deliberately not a ref: too many sentences say it.
const TASK_REF =
  /#(\d+)\b|\b(?:closes|closed|fixes|fixed|refs|resolves|resolved)\b:?\s*#?\s*(\d+)\b|\bWP[-\s#]?(\d+)\b|\/work_packages\/(\d+)\b/gi;

// `owner/repo#12` names a *GitHub* issue/PR number, not a work package. The PR
// signal subject is built as "title (owner/repo#12, open)", so without this
// every PR would vote for a task numbered after the PR.
const REPO_QUALIFIED_REF = /[\w.-]+\/[\w.-]+#\d+/g;

// A trailing "(#45)" on the first line is the squash-merge suffix GitHub appends
// with the PR number. It is never a deliberate work-package ref.
const SQUASH_SUFFIX = /\s*\(#\d+\)\s*$/;

/**
 * Deterministic task refs in prose: `#136`, `closes|fixes|resolves|refs 136`
 * (with optional `:` and `#`), `WP-136`, and `/work_packages/136` URLs.
 *
 * Ignores `owner/repo#12` references and a trailing `(#45)` squash suffix on the
 * first line. Deduplicated, preserving first-seen order. Empty text yields [].
 */
export function parseTaskRefs(text: string): string[] {
  const nl = text.indexOf('\n');
  const head = (nl === -1 ? text : text.slice(0, nl)).replace(SQUASH_SUFFIX, '');
  const cleaned = (nl === -1 ? head : head + text.slice(nl)).replace(REPO_QUALIFIED_REF, ' ');

  const out: string[] = [];
  for (const m of cleaned.matchAll(TASK_REF)) {
    const id = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Branch-name prefix words that are scaffolding, not part of the task ref. */
const BRANCH_PREFIX_WORD = /^[a-z][\w.-]*$/i;

/**
 * A task id from a branch name, or null when the name names no task.
 *
 * Handles the raw branch form (`136-matcher`, `136`, `136_foo`, `136/foo`,
 * `wp-136-x`), any scaffolding prefix (`feature/`, `feat/`, `bugfix/`, `task/`,
 * `user/name/`, `kristian/`), and the git_branch signal subject form
 * (`switched to 136-matcher`), which is how the collector sees branches.
 */
export function taskRefFromBranch(subject: string): string | null {
  const name = subject.startsWith('switched to ') ? subject.slice('switched to '.length) : subject;
  const segments = name.trim().split('/');

  // The task segment is the first one that starts with a number (optionally
  // `wp-`); every segment before it must be a plain word prefix.
  for (let i = 0; i < Math.min(segments.length, 3); i++) {
    const seg = segments[i] ?? '';
    // A leading numeric range names several packages, so it cannot identify one task.
    if (/^(?:wp[-_]?)?\d+[-_]\d+(?:[-_]|$)/i.test(seg)) return null;
    const m = seg.match(/^(?:wp[-_]?)?(\d+)(?:[-_]|$)/i);
    if (m?.[1]) {
      const id = m[1];
      const n = Number(id);
      // Year guard: a 4-digit leading number in 1900–2100 is a date-stamped branch
      // ("2026-08-13", "release/2026-01"), not a task — attributing it would guess
      // task 2026 exists. Task ids here are small work-package numbers, so the
      // false-negative cost of the guard is negligible.
      if (n >= 1900 && n <= 2100) return null;
      return id;
    }
    if (!BRANCH_PREFIX_WORD.test(seg)) return null;
  }
  return null;
}

/**
 * One task ref per signal, by kind.
 *
 * A collector-assigned `taskId` wins: it was computed where more evidence was
 * in reach (a commit's body and containing branch, a heartbeat's branch).
 * Otherwise git_commit, claude_session, opencode_session, t3_run, github_pr and
 * op_work_package refs are parsed from the subject prose; git_branch refs come
 * from the branch name behind the "switched to" prefix; every other kind has no
 * ref. When a subject mentions several tasks, only the first is taken — a
 * multi-task mention is ambiguous, and ambiguity must fail toward no
 * attribution, which is what the consensus step turns into "no task" when the
 * other signals disagree.
 */
export function signalTaskRef(signal: {
  kind: string;
  subject?: string;
  taskId?: string;
}): string | null {
  if (signal.taskId) return signal.taskId;
  switch (signal.kind) {
    case 'git_commit':
    case 'claude_session':
    case 'opencode_session':
    case 't3_run':
    case 'github_pr':
    case 'op_work_package':
      return parseTaskRefs(signal.subject ?? '')[0] ?? null;
    case 'git_branch':
      return signal.subject ? taskRefFromBranch(signal.subject) : null;
    default:
      return null;
  }
}

/**
 * The consensus rule: a block's signals name a task only when they name *one*
 * task.
 *
 * Zero distinct refs means nothing was named; two or more means the signals
 * disagree about what was being worked on. Both must stay unattributed —
 * guessing in either direction would attach hours to the wrong work package,
 * and the repo's rule is "unattributed rather than guessed".
 */
export function agreeOnTask(refs: readonly (string | null)[]): string | null {
  const distinct = new Set(refs.filter((r): r is string => r !== null));
  if (distinct.size === 1) {
    for (const v of distinct) return v;
  }
  return null;
}
