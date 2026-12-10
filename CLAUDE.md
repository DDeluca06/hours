# CLAUDE.md

Guidance for Claude Code working in this repository.

## What This Is

A standalone time-tracking tool for the North10AI and LP Internal AI engagements. It collects
passive evidence of work (git commits, branch checkouts, Claude Code and OpenCode turns, editor
saves), infers a draft timesheet from it, and — after explicit review and confirmation — appends
rows to the two tabs of a shared Google Sheet the team already uses.

It connects to `~/Projects/NorthAI` and `~/Projects/lp-internal-ai-v1` read-only, as watched
repos. It shares no code with them.

## Stack

| Layer | Technology |
|---|---|
| Language | TypeScript (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) |
| Store | SQLite via Prisma 7 + `@prisma/adapter-better-sqlite3` |
| Sheets | `googleapis` with OAuth (user consent, refresh token in `~/.config/hours/credentials.json`) or a service account |
| MCP | `@modelcontextprotocol/sdk` (stdio) |
| Tests | Vitest |
| Monorepo | pnpm workspaces |

Prisma 7 specifics: the connection URL lives in `prisma.config.ts` (CLI) and in the adapter
passed to `PrismaClient` (runtime), **not** in the schema's `datasource` block. The generator is
`prisma-client` (not `prisma-client-js`), emitting ESM into `packages/db/generated/client`. Run
`prisma` from the repo root — that is where `prisma.config.ts` is.

## Commands

```bash
pnpm install
pnpm db:generate && pnpm db:push     # from the repo root
pnpm test                            # 567 tests
pnpm -r typecheck
pnpm lint

pnpm hours <command>                 # the CLI
pnpm collect                         # the sweep daemon
pnpm mcp                             # the MCP server (stdio)
pnpm sheets:auth                     # one-time OAuth consent (needs a Desktop OAuth client)
pnpm sheets:probe                    # inspect the real spreadsheet (needs credentials)
```

Run a single test file: `pnpm exec vitest run packages/core/src/overlaps.test.ts`

## Architecture

```
apps/cli ──┐
apps/mcp-server ──┼──► apps/collector ──► packages/db ──► SQLite
           ├──► connectors/google-sheets ──► Google Sheets (append + void)
           ├──► connectors/openproject   ──► OpenProject API (tasks, time entries)
           └──► connectors/money-map     ──► money-map dashboard (GET-only, cents)
                        │
                 packages/core  (pure domain logic, no I/O)
                 packages/config
```

`connectors/money-map` is read-only finance data behind the `money_*`, `tax_estimate` and
`budget_summary` tools; its credentials are env-only (`MONEY_MAP_*` in `.env`), never
`hours.config.json`. The tax and invoice arithmetic lives in `packages/core` (`tax.ts`,
`invoice.ts`), not in the connector.

The collector runs continuously as a systemd user unit (`deploy/hours-collector.service`).
If it isn't running, evidence sits un-swept until someone runs `hours reconstruct`.

Deeper docs: `docs/inference.md` (block rules), `docs/harnesses.md` (adding a signal source),
`docs/tasks.md` (WP attribution), `docs/mcp.md`, `docs/money.md`, `docs/operations.md`, and
the `private/findings-*.md` (local-only, gitignored) incident write-ups that explain several invariants below.

`packages/core` has no I/O and no dependencies on the other packages. Inference, taxonomy,
duration parsing, and validation all live there and are unit-testable in isolation. Keep it
that way — it is why the inference rules are pinned by 60+ tests.

`apps/collector` exports both `sweep` (gather signals) and `reconstruct` (signals → draft
entries) through `src/exports.ts`, because the CLI and the MCP server both need them. Neither
app should import from the other's source tree.

## Invariants

These are load-bearing. Breaking one is a correctness bug, not a style question.

1. **Inferred time never exceeds wall-clock time.** Overlapping blocks are apportioned, not
   summed. The regression tests are in `packages/core/src/overlaps.test.ts` and they exist
   because the first version billed one minute of pushing as 1h30m. Signals carrying a measured
   span (`until`) go through the same apportionment — `packages/core/src/spans.test.ts` proves
   it for them rather than assuming the point-signal proof carries over.
2. **Signals are append-only and idempotent** on `sourceId`. Re-collecting must be a no-op.
   One exception is `recordSignalSpans`, which grows a measured `until` on an
   *unconsumed* signal because a turn's end is not knowable while the turn is running. It moves
   forward only, so it stays idempotent; a consumed signal is never touched, or its entry's
   duration would disagree with its own evidence. The second exception, `recordSignalTasks`,
   fills a missing `taskId` once on an unconsumed signal when a source later learns the task
   (a later prompt closing a Claude turn; a T3 thread's branch). See `docs/harnesses.md`.

   A corollary that is easy to break: **a sourceId may not depend on the collection window.**
   A source that anchors its id at the start of a run must fold the whole fetched period and
   window on segment *ends*, or a sliding `since` re-anchors the same work every sweep — see
   the header of `wakapi-heartbeats.ts` for the concrete failure. Where evidence can genuinely
   arrive late (an offline wakatime-cli flushing buffered heartbeats), the anchor really does
   move and idempotency cannot be preserved; `findConsumedSpanOverlaps` reports it rather than
   letting it pass silently.
3. **Attributed work is arbitrated before unattributed work**, and unattributed blocks are
   clipped against what attributed blocks claimed. Otherwise a long session in an unwatched
   directory crowds out a real commit and that time disappears.
4. **Status moves one direction only**: `draft → approved → pushed`, plus one narrow escape
   hatch, `pushed → voided`, reachable only from `pushed` and nowhere else. A pushed entry is
   otherwise immutable locally; `voided` exists so a mistaken or duplicate row that already made
   it into the shared sheet can be struck without touching the row (`edit_entry`/`deleteEntry`
   already cover a draft/approved mistake). The voided row keeps its `voidReason` and optional
   `supersededBy` as an audit trail — it is never deleted or edited further — and is excluded
   from every total, sanity-limit warning, and overlap check `validateEntries` runs. On the sheet,
   voiding is the one operator-authorized exception to append-only (invariant 7): `void_entry`
   edits the entry's own row in place via `voidRowInPlace`, zeroing its Hours cell and prefixing
   its Notes cell with `[VOIDED — <reason>]` ahead of the original text, found through the
   entry's own stored `sheetRange` — never a row matched by content, and never an insert, delete,
   or reorder, so no other row's position shifts. `VoidLog` records every attempt (successful or
   not), mirroring `PushLog`. An earlier notes-only design (a separate zero-hour correction row,
   leaving the original row's Hours untouched) was tried first and rejected — it left the sheet's
   own pivot totals wrong until a human did the arithmetic by hand, which defeated the point. See
   `private/findings-2026-09-17.md` (untracked, local only) for the incident that motivated this.

   Second narrow exception, also operator-authorized: `attachTaskToPushed` sets `taskId` on a
   `pushed` entry that has none — only that field, only from null, never re-pointing an
   existing task. The sheet has no task column, so the sheet and store cannot disagree; it
   exists because a task-less push logs nothing to OpenProject and the minutes would otherwise
   be unreachable. `attach_task` / `hours attach` then run `syncOpenProjectTime` for it.
5. **Only `Activity` values from the sheet's taxonomy are ever written.** Anything else breaks
   the pivot tables sitting to the right of the data on every tab. `validateEntries` treats
   this as an error, not a warning. Shrinking `ACTIVITIES` therefore needs a compatibility
   entry in `LEGACY_ACTIVITIES` — stored rows still carry the retired string, and entries read
   through `packages/db` are remapped so an already-approved entry does not become unpushable.
   An activity that is neither current nor retired still fails validation; the remap covers
   history, not typos.
6. **Appends are bounded to the tab's data columns.** `discoverLayout` computes `dataWidth`
   precisely so `values.append` cannot treat a pivot table as part of the table to extend.
7. **The sheet is append-only.** No updates, no deletes — other people's rows live there. The one
   exception is `void_entry` (invariant 4), and even that touches only the two cells (Hours,
   Notes) of the entry's own row, by its own `sheetRange`, never anyone else's.
8. **Several processes share the store.** The CLI, Claude Code's MCP server, OpenCode's, and
   the collector daemon all write to one SQLite file, so no invariant may rest on a
   read-then-write pair in a single process. One open timer *per project* is a unique index
   on `Timer.openKey` — the open timer's row carries its project key there, so timers on
   different projects run side by side while a second start on the same project replaces
   the first. Because two contracts must never be billed the same minute, `startTimer`
   returns the other projects' still-running timers as `concurrent` and both surfaces say so
   at start time, and an untargeted `stop`/`cancel` **refuses** rather than guessing when
   more than one is open (`resolveTimerTarget`) — picking the newest silently banked one
   contract's afternoon against the other. Stopping is conditional on `stoppedAt: null`; pushing takes a lease on
   each entry before the append. Every mutation in `packages/db` goes through
   `withBusyRetry` — SQLite returns SQLITE_BUSY without waiting when a transaction upgrades
   a read lock, so the retry lives outside the transaction. A fifth process *reads* without
   writing: openproject-mcp's hours-ledger tap opens `hours.db` read-only and queries
   `Task`/`Entry`, so those tables stay plain-queryable by a foreign process. See `docs/mcp.md`.

## Sheet conventions

Discovered at runtime, never hard-coded, because the tabs disagree with each other:

- The header row is not always row 1; scan the first 12 rows for Date/Person/Hours/Activity.
- The fourth column is `Activity` on some tabs and `Category` on others.
- Some tabs have a `Notes` column; some don't.
- Dates appear as both `2/26` and `2/26/26`.
- People appear with inconsistent casing (`Kristian`/`kristian`).
- Hours are real durations, rendered `h:mm:ss`, and one row reads `13:14:59` where the pivot
  shows `13:15:00` — round seconds, don't truncate.

## Conventions

- Comments explain *why*, especially where a rule looks arbitrary — most of them encode a
  real defect found against real data. Don't strip them.
- No `any`. No non-null assertions in `src/` (tests may use them).
- Operational failures are messages, not stack traces; `HOURS_DEBUG=1` restores the trace.
- New signal sources go in `apps/collector/src/`, export a function returning `Signal[]` with
  stable `sourceId`s, and get a weight in `KIND_WEIGHT` in `packages/core/src/blocks.ts`. Set
  `until` only when the source genuinely clocked the work — a guessed duration presented as a
  measured one defeats the distinction the inference rests on. Checklist in `docs/harnesses.md`.
- A missing harness or editor store is empty, not an error: each source is wrapped on its own
  in `sweep`, because a machine with one of the three installed is the normal case.
- The read-only T3 collector owns Codex and Antigravity runs, with subagents opt-in.
- Adding a project needs no code change — it goes in `hours.config.json`.
- **T3 worktrees.** Agents launched from T3 Code run in git worktrees under
  `~/.t3/worktrees/<Project>/t3-*/`, which never match a watched `repoPaths` entry.
  `resolveWorktreePath` (`apps/collector/src/worktrees.ts`) tries the direct match first, then
  follows the worktree's `.git` file to its main repo — only if the admin dir's `gitdir`
  back-link agrees. A deleted or pruned worktree stays unattributed; never guess from a
  directory name. Stored signals keep their original `projectKey` (no backfill).
- **Where a task came from is stamped in `Entry.provenance`** as an exact trailing marker
  (`task #N via refs` / `branch` / `declared` / `set manually`, or `task cleared manually`;
  constants in `packages/core/src/task-provenance.ts`). `wp_coverage` and `hours coverage` split
  on-WP time into detected / declared / manual / unknown from those markers. Legacy and
  pushed-attach entries carry no marker and read `unknown` — do not guess them into a bucket.
  Anything that sets a `taskId` must stamp its marker in the same write (invariant 8).
- `Timer.taskSource` (nullable: `declared` | `branch`) records how a timer got its task so the
  stop path can stamp the right marker. After pulling a change that touches
  `packages/db/prisma/schema.prisma`, run `pnpm db:generate && pnpm db:push` from the repo root
  *before* restarting the collector or MCP servers, or Prisma errors on the missing column.

## Related

`lp-internal-ai-v1/connectors/google-sheets/src/sync-hours.ts` reads these same two tabs into
an `hour_logs` table for reporting. That is the read-for-analytics path; this repo is the
capture-and-write path. Don't duplicate either in the other.

`~/Projects/OpenProject` (openproject-mcp) reads this store read-only when enabled
(`OPENPROJECT_HOURS_DB`) for its `hoursLedger` on `op_get_work_package`/`op_log_time`; this
repo talks to the OpenProject API directly through `connectors/openproject` (`task_hours`,
push write-through). Best-effort both ways, never a dependency.
