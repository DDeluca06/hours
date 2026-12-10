# Harnesses and editors as evidence

Commits are sparse and deliberate; they say *what* you did and almost nothing about
*how long*. This is the other half of the evidence: the agent harnesses and editors
you work through, which timestamp their own activity continuously and — in two cases
— record how long a piece of work actually took.

Read [inference.md](inference.md) first. This document only covers where the signals
come from and which of them carry measured time.

## Point signals versus measured spans

Every signal has an `at`. Some also have an `until`, and that distinction drives
the inference:

| | Point signal | Measured span |
|---|---|---|
| Example | commit, branch checkout, file save | agent turn |
| What it proves | you were working *at* that moment | you were working *for* that stretch |
| Block start | first signal minus a 20-minute lead-in | the signal's own start, no lead-in |
| Idle-gap measured from | the signal's instant | the span's end |
| Weight in apportionment | 1–4 by kind | at least 2 |

The lead-in exists because a commit at 10:45 is a *trailing edge* — it records
work that already happened. A measured span needs no such guess, and adding one
on top of a known start would invent time, so a run that opens with a span does
not get one.

Spans change nothing downstream. Overlapping blocks are still apportioned, never
summed; the workday clamp still applies; a span crossing local midnight is clipped
at 23:59 so the minutes after it belong to the next day's pass. **Inferred time
still cannot exceed wall-clock time** — that is invariant 1, and
`packages/core/src/spans.test.ts` re-asserts it against spans specifically rather
than trusting the point-signal proof.

## Sources

### Claude Code — `apps/collector/src/claude-sessions.ts`

Transcripts at `~/.claude/projects/<slug>/<sessionId>.jsonl`, one JSON object per
line. The harness writes no duration field anywhere, but it timestamps every line,
so a turn's real end is the last line written before the next prompt: assistant
output, tool results, subagent chatter.

Two things worth knowing:

- **Only genuine prompts become signals.** Tool results arrive as `type: "user"`
  too. Counting them — which an earlier version did — over-weighted tool-heavy
  work by more than an order of magnitude: a real day here is ~644 tool results
  against ~24 typed prompts, so one agent-heavy afternoon outvoted every commit in
  the apportionment. One signal per prompt, spanning the turn, says the same thing
  without the distortion.
- **The span ends at the last harness line, not at the next prompt.** The minutes
  between the model finishing and you typing again are you reading the output, and
  they are not billed.

### OpenCode — `apps/collector/src/opencode-sessions.ts`

OpenCode 1.18+ keeps its sessions and messages in a SQLite database at
`~/.local/share/opencode/opencode.db`: one row per session in `session_v2`
(directory, title, `time_updated`), one row per message in `session_message`
with the message JSON in `data`. An assistant message carries both
`data.time.created` and `data.time.completed`, which is a measured turn
duration handed over directly — the best evidence of any source here, Claude
Code included, where the end has to be reconstructed.

Pre-1.18 installs kept one JSON file per message under
`~/.local/share/opencode/storage/message/<sessionID>/<messageID>.json` with the
same shape inside. The legacy reader is the fallback: a missing database is a
missing store, not an error, so a machine on the old layout still sweeps.

Attribution comes from the message's `data.path.cwd`, falling back to the
session's `path` and then its `directory`. Sessions are filtered on
`time_updated` before their messages are read, so a sweep is a handful of
small queries rather than one per message ever written.

Attribution comes from the message's `path.cwd`, falling back to the session's
`directory`. Sessions are filtered on `time.updated` before their message
directory is opened, so a sweep is a handful of small reads rather than one per
message ever written.

**Foreign home directories.** The database is routinely synced or restored
between machines and the paths inside it are absolute, so `localizeHome`
rewrites another machine's home segment onto this one. Without it, every
restored session lands unattributed. The project-relative part still has to
match a registered repo path, so the failure mode is a missing attribution,
not a wrong one — and review catches the rest. Turn it off with
`HOURS_OPENCODE_REMAP_HOME=0`.

### T3 Code — `apps/collector/src/t3-runs.ts`

T3's local SQLite ledger records runs, the threads they belong to, and project
workspace paths. The collector opens it read-only and emits spans for Codex and
Antigravity. Claude and OpenCode have their own readers. Keeping ownership fixed
when those readers are disabled prevents a later sweep from re-emitting the same
work under a new source ID.

Subagents are off by default. All 20 recent Codex subagent runs sampled during
planning overlapped a parent run, and all 944 Codex run-minutes in that 30-day
sample were from subagents. Enable `HOURS_T3_SUBAGENTS=1` to include them.

The ledger's completion time determines whether a run falls in the lookback
window, so a run requested just before the boundary can still be collected. The
measured span starts at `startedAt` and ends at `completedAt`, subject to
`maxSpanMin`. The earlier `workStartedAt` includes queue or preparation time.
Running rows are picked up once they reach a terminal status with both timestamps.
Plain Codex CLI sessions outside T3 have no reader here.

With the defaults this source emits almost nothing today: in the sampled ledger every
Codex run was a subagent run, so Codex stays silent until `HOURS_T3_SUBAGENTS=1`.
A thread's *current* branch is read at sweep time, so renaming a thread's branch to
`136-x` after a first sweep lets `recordSignalTasks` fill `136` onto its earlier
unconsumed runs; that is rare and harmless (the entry is attributed, never lengthened).

The Claude reader also no longer treats a `tool_result` line that lacks the outer
`toolUseResult` marker as a typed prompt. Such lines used to close the real turn early and
open one-line bogus turns; real turns now span longer. Signals already stored keep their
old shape.

### Linked Git worktrees

Claude Code and OpenCode check configured project paths first. When a path is
outside those paths, the collector follows the worktree's `.git` file to its
common repository and applies the same longest-prefix match across configured
`repoPaths`. A deleted worktree with no direct match stays unattributed.
Stored signals keep their original `projectKey`, so this only affects signals
first recorded in a new sweep.

### Editors — `apps/collector/src/editor-history.ts`

VS Code and every fork of it (VSCodium, Cursor, Windsurf, …) keep a local history
of saves at `<userDir>/History/<hash>/entries.json`:

```json
{ "version": 1, "resource": "file:///abs/path.ts",
  "entries": [ { "id": "kOK2.ts", "timestamp": 1775756940656 } ] }
```

One entry per save, timestamped, with the file it belongs to — the `file_edit`
signal kind that `KIND_WEIGHT` always had a slot for and nothing was emitting. It
covers what the other sources miss entirely: editing config, writing docs, a long
stretch of manual edits that ends in one commit at 3 PM.

A save is a trailing edge like a commit, so these are point signals and the lead-in
applies.

**This source is lossy and has to be treated that way.** Local history is capped by
`workbench.localHistory.maxFileEntries`, skips anything matching
`workbench.localHistory.exclude`, and is absent entirely if the user disabled it.
Good evidence that you *were* working; never evidence that you were not.

Resources under any scheme but `file:` are dropped — the editor stores its own
settings as `vscode-userdata:` in the same directory, and that is not project work.

## Updating evidence after the first sweep

A turn's end is not knowable while the turn is running. The sweep at 10:20 sees a
prompt at 10:19 with one assistant line after it; only the sweep at 10:30 can say
the turn ran until 10:26.

`recordSignals` never updates an existing row, by design — the first sighting's
`at` is the truthful one. `recordSignalSpans` is one narrow exception, and it
runs every sweep:

- the span only ever moves **forward**, so the pass is monotonic and idempotent —
  no sequence of sweeps can shrink a block or oscillate it;
- it only touches **unconsumed** signals. A consumed signal already justifies a
  created entry, and growing its span would leave that entry's duration
  disagreeing with its own evidence. Entries change through review, not here.

`hours collect` reports these separately as `measured spans extended`, because
nothing new was observed — an existing observation got longer.

`recordSignalTasks` is the second exception. It fills a missing `taskId` once on
an unconsumed signal. A following Claude prompt confirms the previous turn is
closed. Its successful local OpenProject updates and comments, or an explicit
task on a successful Hours timer start, can then supply a task ID. Context reads
and sidechain tool calls are excluded. The hosted Claude.ai OpenProject
connector's schemas still need verification before its calls can supply evidence.

`hours collect` reports these updates as `task evidence set`. Reconstruction
loads and consumes signals in separate operations. If a sweep fills a task in
between, the entry keeps the attribution and duration inferred from the earlier
snapshot. The usual review flow can attach the task if the entry is taskless.

### Wakapi — `apps/collector/src/wakapi-heartbeats.ts`

The WakaTime editor extension (installed for VSCodium, Cursor, …) sends a
heartbeat on every file edit to a self-hosted Wakapi server; the collector
reads them back. Heartbeats are the densest evidence of any source here — one
per edit rather than one per save — and unlike a save they are *presence*:
consecutive heartbeats prove the keyboard was in use between them, so the
stretch between a run's first and last heartbeat is measured, not guessed.

Heartbeats are never emitted one-per-signal. A typing session produces one
every few seconds, and thousands of near-identical rows would drown every
commit in the apportionment — the same failure `claude-sessions.ts` guards
against. They are folded into stretches: consecutive heartbeats closer than 10
minutes apart (`WAKAPI_RUN_GAP_MIN`) become one signal from the first
heartbeat to the last. That is wakatime's own session model, conservative by
5 minutes. A run is split per project so no signal claims another project's
minutes, and again at `maxSpanMin` so no single signal asserts a multi-hour
*measured* span — the same bound the agent-harness sources get.

**Segment identity is stable, and it matters.** The sourceId is the segment's
first heartbeat, so that heartbeat must not depend on when the sweep ran. The
window is therefore applied *after* the fold, and to segment ends:

1. Fold every heartbeat in the fetched day, ignoring `since`.
2. Drop the segments that ended before `since`.

Filtering heartbeats by `since` first — the obvious way, and the way this
source originally did it — anchored each segment wherever the rolling window
happened to cut. A 09:00–11:00 typing session became `…:<09:30>` at the 10:00
sweep, `…:<09:40>` at 10:10, `…:<09:50>` at 10:20: a dozen overlapping
"measured" signals for one session, none of them dedupable, each one crowding
real commits out of the apportionment. For the same reason the fetch reaches
one calendar day further back than `since` — a run that crosses midnight has to
be anchored at the heartbeat it started on. A kept segment can therefore begin
*before* `since`; that is the point, not a leak.

The end only grows while the run is open, which `recordSignalSpans` carries
forward exactly as it does for agent turns. The `maxSpanMin` split is greedy
from the front for the same reason: an already-emitted segment's end must never
move backwards, or the stored signal — which never shrinks — would keep minutes
the next piece also claims. Unlike the harness sources the overflow is not
discarded: a heartbeat is evidence the keyboard was in use at that moment, so
the cap bounds what one signal may assert, not how much of the day was worked.
What bounds *bridged idle* is `WAKAPI_RUN_GAP_MIN`, and nothing else does.

**Heartbeat history is not strictly append-only.** wakatime-cli buffers
heartbeats while offline and flushes them later via `heartbeats.bulk` with their
original timestamps, so one genuinely can arrive inside a gap an earlier fetch
observed. That re-anchors the segment it lands in — a new sourceId for work
whose earlier signal may already be consumed — and no anchoring scheme can
prevent it, because the run's start really did move. So the sweep detects it
instead: `findConsumedSpanOverlaps` reports a fresh signal whose span covers
already-consumed evidence, capped at five warnings plus a count, and the
apportionment in `packages/core` is what keeps it from being billed twice.

Only `is_write` file heartbeats are taken. Heartbeats on window focus or file
open would bill a parked editor as work, so they stay out. A fetch that returns
heartbeats and can use *none* of them is a warning naming the predicate that ate
them (`is_write`, the `entity_type`/`type` field, the path): a server or
extension version that omits one of those fields drops 100% of heartbeats
through a predicate that looks correct, and the sweep would otherwise report
`wakapi=0` exactly as it does for a quiet afternoon.

Configuration is env-only: `WAKAPI_URL` and `WAKAPI_API_KEY` (the key is a
secret; the OpenProject rule applies). The harness toggle is `wakapi` /
`HOURS_HARNESS_WAKAPI`. Unconfigured is quiet — a machine without a wakapi
server is the normal case. URL set without the key is one warning, because it
is exactly the "tracking silently never starts" mistake this source exists to
catch. A dead server costs one warning line per sweep and the source reports
empty; nothing here retries.

The compat endpoint has no incremental parameter — every request returns a whole
day — so the daemon keeps a `WakapiDayCache` across sweeps. Today always goes to
the server; a finished day may be served from cache for
`WAKAPI_PAST_DAY_TTL_MS` (30 minutes), which is the longest an offline backfill
into that day stays invisible. A CLI `hours collect` is a fresh process, so it
fetches everything.

## Configuration

All sources are on by default. `hours.config.json`:

```json
{
  "harnesses": {
    "claudeCode": true,
    "openCode": true,
    "t3": true,
    "t3IncludeSubagents": false,
    "editors": true,
    "wakapi": true,
    "maxSpanMin": 120,
    "remapOpenCodeHome": true,
    "editorHistoryRoots": ["/opt/vscodium/User/History"]
  }
}
```

Environment overrides win over the file: `HOURS_HARNESS_CLAUDE`,
`HOURS_HARNESS_OPENCODE`, `HOURS_HARNESS_EDITORS`, `HOURS_HARNESS_WAKAPI`
(`0`/`false` to disable), `HOURS_MAX_SPAN_MIN`, `HOURS_OPENCODE_REMAP_HOME`.
Blank counts as unset, not as off — a copied `.env.example` must not silently
disable collection.

`HOURS_HARNESS_T3` controls the T3 source. `HOURS_T3_STATE_DB` overrides
`harnesses.t3StateDb`, which defaults to `~/.t3/userdata/statev2.sqlite`.

`maxSpanMin` bounds the one case where a measured span lies: a tool call parked on
a permission prompt while you go to lunch is stamped as one continuous turn.

## Adding another harness

The seam is deliberately narrow. A new source is a function in
`apps/collector/src/` that returns `Signal[]`, and:

1. **Stable `sourceId`s.** Re-collecting must be a no-op (invariant 2). Prefer the
   harness's own ids over anything positional — `editor:<dirHash>:<entryId>`
   survives a rename and a prune.
2. **A weight in `KIND_WEIGHT`** if it introduces a new `SignalKind`, in
   `packages/core/src/blocks.ts`.
3. **`until` only when the harness genuinely clocked it.** Guessing a duration and
   presenting it as measured defeats the whole distinction — leave it absent and
   let the lead-in do its job.
4. **Unattributed rather than guessed.** A path outside every watched repo is real
   work whose project only the operator can name. Never fall back to "probably the
   project I saw last".
5. **A missing store is empty, not an error.** Each source is wrapped
   independently in `sweep`, so a machine with only one of these installed is the
   normal case.
6. **Cheap when there is nothing new.** Filter on directory or file mtime before
   opening anything — these stores hold months of history and the daemon sweeps
   every 10 minutes.

### What is not collected, and why

The harness's own aggregate numbers — Claude Code's total wall and API duration
per session, token counts, cost — are deliberately unused. Wall time includes
reading email with the session open, API time counts only the model thinking and
so undercounts your review, and both are per-session rather than per-project, so a
session that moves between two repos has one clock covering both. The per-line
timestamps we do read are attributable, which those numbers are not.
