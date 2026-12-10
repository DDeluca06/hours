# Running it

## Making `hours` a real command

```fish
# ~/.config/fish/config.fish
alias hours="pnpm --dir ~/Projects/hours hours"
```

Or build once and link the bin:

```bash
pnpm build
pnpm --filter @hours/cli exec npm link
```

## The collector daemon

**Readiness check.** The daemon writes a heartbeat file
(`~/.local/state/hours/collector-heartbeat.json`, override with `HOURS_HEARTBEAT_FILE`) at
startup and after every sweep. `hours doctor` reads it: `ready` (a sweep finished within two
intervals), `starting` (first sweep still running), `stale`, or `down`. After restarting the
unit, run `hours doctor --wait --timeout 60` — it polls every 5 s for a bounded time and exits
non-zero if the collector never settles. **Agents: never `sleep` more than 10 s; poll
`hours doctor --wait` (or call it repeatedly with a retry cap) instead of waiting blindly.**

A user-level systemd unit keeps it sweeping without a terminal open. The unit is
shipped at [`deploy/hours-collector.service`](../deploy/hours-collector.service):

```bash
cp deploy/hours-collector.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now hours-collector.service
systemctl --user status hours-collector.service
journalctl --user -u hours-collector.service -f
```

`loginctl enable-linger "$USER"` makes it survive logout and start at boot, which is
the point of running it as a unit rather than by hand.

It is `Restart=always`, not `on-failure`: the daemon already swallows a failed sweep and
keeps looping, so an actual process exit is the unexpected case. `HOURS_COLLECT_INTERVAL_MS`
overrides the 10-minute interval; raise it only if the sweep's git/Wakapi traffic is a
problem, since a shorter lookback means more history is re-read per run.

**Why a unit rather than an occasional `hours collect`.** Evidence is not destroyed by a
quiet collector — `hours reconstruct <day>` sweeps from that day's midnight first, so an old
day can still be gathered later, as long as the source itself keeps it. The failure mode is
quieter than that: nothing drafts work until someone asks, so days simply go unnoticed. A
week of internal work looked missing precisely because no unit was running and nobody had
reconstructed those days; running the sweep and reconstruct brought it straight back. The
unit makes collection continuous and, just as usefully, makes a broken source *visible* — a
bad Wakapi shape or a git error lands a warning in the journal instead of a silent zero
later.

Skipping the daemon is still a supported choice — `hours reconstruct` sweeps before it
drafts, so a command at 3 PM gathers that day's evidence. It only holds for days you
actually run it on.

## A 3 PM habit

```fish
# ~/.config/fish/functions/eod.fish
function eod
    hours reconstruct
    hours review
end
```

Then correct what's wrong, `hours approve --day today`, and `hours push`.

## The local store

SQLite at `./hours.db`. Browse it with `pnpm db:studio`.

Back it up like any file — it holds every signal and entry, and the `PushLog` table is the
record of what actually reached the spreadsheet and when:

```bash
sqlite3 hours.db ".backup /path/to/hours-$(date +%F).db"
```

To reset entirely: `rm hours.db && pnpm db:push`. Signals will be re-collected from git and
session history on the next sweep, so nothing except your manual `hours log` entries and the
draft/approved state is genuinely lost.

## Sharing lp-internal-ai-v1's Postgres

If you'd rather keep hours alongside the rest of the org data:

1. `provider = "postgresql"` in `packages/db/prisma/schema.prisma`.
2. Swap the adapter in `packages/db/src/client.ts` to `@prisma/adapter-pg` (that repo's
   `client.ts` is the pattern to copy).
3. Point `DATABASE_URL` at the same instance.
4. `pnpm db:push`.

The models are named to not collide with that repo's `hour_logs` table, which it populates by
reading the same spreadsheet.

## Troubleshooting

**`cannot push: HOURS_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_JSON not set`** — expected without
credentials. Everything except `push` and `sheet` works fine in that state.

**403 on push** — the service account's email has not been shared into the spreadsheet as an
Editor. Read access is not enough.

**`tab "North10AI" not found`** — the error lists the actual tab titles. Run
`pnpm sheets:probe` and set the exact title in `hours.config.json`.

**A day looks too short** — likely a sparsely committed day; see
[inference.md](inference.md#what-it-deliberately-gets-wrong). Check
`hours status` for uncounted signals, and remember that work outside a watched repo is reported
as unattributed rather than assigned.

**A harness contributed nothing** — `hours collect` prints a line per source, and a source with
no signals is omitted rather than reported as zero. Check in order: the store exists at all
(`~/.claude/projects`, `~/.local/share/opencode/storage`, `<editor>/User/History`), the source
is not switched off (`HOURS_HARNESS_*`), and the work happened inside the lookback window
(`--days`, default 3). Editor history is additionally capped and filtered by the editor's own
`workbench.localHistory.*` settings, so it is lossy by design. Details in
[harnesses.md](harnesses.md).

**A long agent turn still reports as ~20 minutes** — that block fell back to the lead-in guess,
which means the turn carried no measured span. `hours review` says so: a measured block's reason
reads `N measured harness spans`. The usual cause is a turn longer than `maxSpanMin` (default
120, clamped deliberately) or a signal recorded before the span feature existed.

**Wrong project on a draft** — `hours edit <id> --project <key>`.

**A day (or a whole project) is missing from the drafts** — first check the daemon is
actually alive: `systemctl --user status hours-collector.service`, then
`journalctl --user -u hours-collector.service -n 50`. If it is down, nothing has been swept,
and `hours reconstruct <day>` will gather and draft that day on demand. If it is up, the
day's signals may simply all be attributed to `(none)`; reconstruct prints those as
"could not be attributed to a project", which means the work happened outside every
configured `repoPaths`.

**Wakapi records the work but the draft doesn't see it** — the source keeps only
`is_write === true` *file* heartbeats, so Zed's `app`-focus rows and file-open-only rows are
dropped by design (they would bill a parked editor). A day of reading and chatting with no
file writes can legitimately produce no heartbeat signal; check `pnpm hours collect`'s
`wakapi=` count against the raw server before assuming a break.

## Every minute on a work package

OpenProject's policy is that every work package has its time attributed. Most of what used to
go missing was lost *upstream* of inference — nothing captured the time, or nothing carried
the ref. What now exists, and what to check:

- **Refs.** `parseTaskRefs` reads `#136`, `WP-136`, `OP#136`, `Fixes: 136`, `closed 136`, and
  `/work_packages/136` URLs; it ignores a trailing `(#45)` squash suffix and `owner/repo#12`.
  `taskRefFromBranch` reads `feat/`, `bugfix/`, `task/`, `user/name/`, `wp-136-x` and bare `136`.
- **Commits inherit their branch.** At collection time a commit with no ref in its subject or
  body takes the one task its containing branches agree on (`Signal.taskId`). A commit that is
  also on `main`/`master` takes nothing: later feature branches contain all of main's history.
  Existing signal rows are not rewritten.
- **Blocks split on a task change.** Commits and checkouts naming different work packages cut a
  run, so WP 10 then WP 11 inside one idle-gap window are two blocks, not one that names neither.
- **Timers.** The MCP server sends `instructions` telling the agent to `timer_status`, then
  `start_timer` with a `taskId`. `hours ensure-timer` is the idempotent, never-replacing
  version for a hook; `stop_timer` no longer stops a timer it cannot log.

  Claude Code hook (installed in `~/.claude/settings.json`, SessionStart; errors are swallowed so it can never break a session):

  ```json
  { "hooks": { "SessionStart": [ { "hooks": [
      { "type": "command", "command": "cd ~/Projects/hours && pnpm -s hours ensure-timer --cwd \"$PWD\" --quiet" }
  ] } ] } }
  ```
- **Coverage.** `hours coverage [--days 7]` (MCP `wp_coverage`) lists minutes with and without a
  task and the entries that have none. `hours review` and `push` warn per project mapped to
  OpenProject; set `requireTaskForPush` in `hours.config.json` (or `HOURS_REQUIRE_TASK=1`) to
  make it an error.
- **Dropped time is counted.** `reconstruct` prints runs dropped as outside the workday or under
  the minimum block, and totals the unattributed blocks (with a `mentions #n` hint).
- **Retry and take-back.** A failed OpenProject write after the sheet append is retried with
  `hours op-sync --yes` (MCP `sync_openproject_time`); `void_entry` now deletes the linked
  OpenProject time entry.
- **Task cache.** Closed work packages are now cached (the list request sends an all-status
  filter) and OpenProject's `offset` is a *page number* — both were verified against the live
  instance. Work-package activity signals are limited to packages assigned to you.

**`HOURS_DEBUG=1`** in front of any command turns the friendly error message back into a stack
trace.
