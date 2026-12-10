// ---------------------------------------------------------------------------
// MCP server.
//
// Lets Claude log time conversationally — "log the last 90 minutes as data model
// work on LP" — from inside either project, and lets a Claude session record its
// own work as it goes.
//
// One deliberate asymmetry runs through the tool set: reading and drafting are
// free, but `push_to_sheet` requires an explicit `confirm: true` from the caller.
// There is no terminal here to prompt at, so the confirmation has to be part of
// the call, and a model that has not been told to push cannot stumble into
// writing to a spreadsheet the whole team reads.
// ---------------------------------------------------------------------------

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { applyEntryEdits, type EditDeps } from './edit-entries.js';
import { loadConfig, requirePushConfig, taskPolicyFor } from '@hours/config';
import {
  appendTaskMarker,
  billableHours,
  clockStartInstant,
  computeInvoice,
  computeTaskInvoice,
  estimateTax,
  formatClockRanges,
  formatMinutesShort,
  formatTaskAttribution,
  taskCoverage,
  formatUsd,
  localDayKey,
  projectByKey,
  projectForPath,
  resolveActivity,
  resolveInvoicePeriod,
  toSheetRow,
  topLevelProjects,
  validateEntries,
  ACTIVITIES,
  activityListText,
  activityParamHint,
  type Entry,
  type FilingStatus,
  type InvoicePeriodKind,
  type TaxProfile,
} from '@hours/core';
import {
  approveEntries,
  claimEntriesForPush,
  createEntries,
  openTimers,
  resolveTimerTarget,
  getTask,
  listEntries,
  listOpenProjectTimeEntries,
  listTaskMinutes,
  logPush,
  logVoid,
  markPushed,
  nextInvoiceNumber as nextInvoiceNumberFromLedger,
  pushedHours,
  recordInvoice,
  releasePushClaim,
  startTimer,
  stopTimer,
  updateEntry,
  attachTaskToPushed,
  upsertTasks,
  voidEntry,
  type OpenTimer,
  type StoredEntry,
} from '@hours/lib-db';
import { reconstruct, retractOpenProjectTime, sweep, syncOpenProjectTime } from '@hours/collector';
import {
  previewPush,
  pushEntries,
  readTab,
  rowsInMonth,
  rowsInRange,
  summarize,
  voidRowInPlace,
} from '@hours/connector-google-sheets';
import {
  createTimeEntry,
  getWorkPackage,
  listTimeEntries,
} from '@hours/connector-openproject';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderInvoicePdf } from './invoice-pdf.js';
import {
  categorySummary,
  listAccounts,
  listRecurring,
  listTransactions,
  listUncategorized,
  monthSummary,
  type MoneyMapConnection,
} from '@hours/connector-money-map';

const cfg = loadConfig();

// Sent to every client at connect time. Most of the time this tool used to miss
// was time nothing captured: no timer was ever started and no work-package ref
// reached a commit. The model is the only party present at the start of a task,
// so the instructions are what turn timers on.
const INSTRUCTIONS = [
  'hours tracks billable time and attaches every entry to an OpenProject work package (WP).',
  'At the START of a task: call timer_status first; if no timer is running on this project, call start_timer with the project (inferred from cwd) and the taskId — the WP number from the user, the branch name (e.g. 136-foo → "136"), or the commit/PR context. Never start a second timer on a project that already has one; start_timer would discard it.',
  'When the task changes to a different WP, stop_timer (with an activity) and start a new one with the new taskId.',
  'When the work ends or the user says they are done: stop_timer with an activity (list_activities shows them). A timer with no activity is NOT stopped, so nothing is lost by retrying.',
  'Put the WP number in commit messages ("#136") so commits attribute themselves. If no WP is known, ask the user which one rather than logging time without a task.',
].join('\n');

const server = new McpServer({ name: 'hours', version: '0.1.0' }, { instructions: INSTRUCTIONS });

function text(body: string) {
  return { content: [{ type: 'text' as const, text: body }] };
}

function fail(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

/** Accept only explicit YYYY-MM-DD keys that are real local dates. */
function validDay(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  // new Date rolls impossible dates over (2026-02-30 becomes Mar 2), so a
  // round-trip through localDayKey rejects them.
  return localDayKey(new Date(`${raw}T00:00:00`)) === raw;
}

/** Resolve a project from an explicit key, or from the calling directory. */
function resolveProject(key?: string, cwd?: string) {
  if (key) {
    const byKey = projectByKey(key, cfg.projects);
    if (byKey) return byKey;
    throw new Error(
      `unknown project "${key}" — known projects: ${cfg.projects.map((p) => p.key).join(', ')}` +
        ' (hours project keys are short registry keys; OpenProject identifiers like "north10-ai" are not them)',
    );
  }
  if (cwd) {
    const byPath = projectForPath(cwd, cfg.projects);
    if (byPath) return byPath;
  }
  throw new Error(
    `project is required — pass one of: ${cfg.projects.map((p) => p.key).join(', ')}`,
  );
}

/**
 * Validate a taskId from the write tools against the local cache. A ref to a
 * task the cache has never seen is refused, not guessed — the write path must
 * not invent an attachment the user never confirmed. Returns the failure
 * message, or null when the id is usable.
 */
async function checkTaskId(taskId: string): Promise<string | null> {
  if (!/^\d+$/.test(taskId) || Number(taskId) <= 0) {
    return `"${taskId}" is not a task id — use a positive integer like "136"`;
  }
  if ((await getTask(taskId)) === null) {
    return `task #${taskId} is not in the local cache — call task_hours with refresh: true to cache it first, or wait for the next sweep`;
  }
  return null;
}

const editDeps: EditDeps = {
  listEntries: () => listEntries({}),
  updateEntry,
  checkTaskId,
  validDay,
};

function describeEntries(entries: readonly StoredEntry[]): string {
  if (entries.length === 0) return '(none)';
  return entries
    .map(
      (e) =>
        `${e.id.slice(-6)}  ${e.taskId ? `[#${e.taskId}] `.padEnd(7) : ''}${e.status.padEnd(8)} ${e.day}  ${e.projectKey.padEnd(8)} ` +
        `${e.activity.padEnd(16)} ${formatMinutesShort(e.minutes).padEnd(7)} ` +
        `${e.ranges.length ? formatClockRanges(e.ranges) : '—'}` +
        (e.description ? `  ${e.description}` : ''),
    )
    .join('\n');
}

// --- reading --------------------------------------------------------------

server.registerTool(
  'list_projects',
  {
    title: 'List tracked projects',
    description:
      'The project registry: keys to use in other tools, the spreadsheet tab each maps to, the repos watched for signals, and hours pushed so far.',
    inputSchema: {},
  },
  async () => {
    const lines: string[] = [];
    for (const p of cfg.projects) {
      const pushed = await pushedHours(p.key);
      lines.push(
        `${p.key}  "${p.name}"  → tab "${p.sheetTab}"  ${pushed.toFixed(2)}h pushed` +
          (p.contractHours !== undefined ? `  (contract ${p.contractHours}h)` : '') +
          (p.parent !== undefined ? `  (sub-project of "${p.parent}")` : ''),
      );
      for (const repo of p.repoPaths) lines.push(`    watches ${repo}`);
    }
    lines.push(
      '',
      `Activities: ${ACTIVITIES.join(', ')} — call list_activities for what each one is for and the accepted shorthands`,
    );
    return text(lines.join('\n'));
  },
);

server.registerTool(
  'list_activities',
  {
    title: 'List the sheet activities',
    description:
      'The fixed activity taxonomy for the activity parameter: every acceptable value, what each one is for, and the accepted shorthands. Call this whenever an activity does not seem to fit instead of inventing a new label — unknown labels are refused, not guessed, because the sheet pivots on these exact values.',
    inputSchema: {},
  },
  async () => {
    return text(
      [
        'The activity parameter takes one of these fixed values (the sheet\'s Activity/Category column — some tabs call it "Activity", others "Category").',
        'Free-form description of what you did goes in the note parameter, not here.',
        'OpenProject\'s own activity names (Management, Specification, …) are a different vocabulary and are not accepted.',
        '',
        activityListText(),
        '',
        'Shorthands and unique prefixes also resolve ("dev", "qa", "wire"). Anything else is refused with an error naming the full list.',
      ].join('\n'),
    );
  },
);

server.registerTool(
  'get_day',
  {
    title: 'Show a day',
    description:
      "Entries logged for one day, with totals and any validation warnings. Use before logging to avoid double-counting time that's already recorded.",
    inputSchema: {
      day: z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
    },
  },
  async ({ day }) => {
    if (day !== undefined && !validDay(day)) return fail(`${day} is not a YYYY-MM-DD day`);
    const target = day ?? localDayKey(new Date());
    const entries = await listEntries({ day: target });
    // Voided entries keep their row for the audit trail but never count
    // toward the day's total — that's the whole point of voiding one.
    const total = entries.filter((e) => e.status !== 'voided').reduce((s, e) => s + e.minutes, 0);
    const issues = validateEntries(entries, { taskPolicy: (key) => taskPolicyFor(cfg, key) });
    const timers = await openTimers();

    return text(
      [
        `${target} — ${formatMinutesShort(total)} across ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`,
        describeEntries(entries),
        issues.length
          ? `\nvalidation:\n${issues.map((i) => `  ${i.severity}: ${i.message}`).join('\n')}`
          : '',
        ...timers.map(
          (t) => `\ntimer running: ${t.projectKey} ${t.activity ?? '(no activity)'} since ${t.startedAt.toISOString()}`,
        ),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  },
);

server.registerTool(
  'sheet_summary',
  {
    title: 'Read the spreadsheet tab',
    description:
      "What the shared sheet already says for a project's tab: total hours, per-person and per-activity breakdown, and contract usage. Read-only.",
    inputSchema: {
      project: z.string().optional().describe('Project key. Inferred from cwd if omitted.'),
      cwd: z.string().optional().describe('Working directory, used to infer the project.'),
    },
  },
  async ({ project, cwd }) => {
    try {
      const { sheetId } = requirePushConfig(cfg);
      const p = resolveProject(project, cwd);
      const { rows } = await readTab(sheetId, p.sheetTab);
      const totals = summarize(rows);

      const lines = [
        `${p.sheetTab}: ${rows.length} rows, ${formatMinutesShort(totals.totalMinutes)} total`,
        '',
        'by person:',
        ...[...totals.byPerson.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `  ${k}  ${formatMinutesShort(v)}`),
        '',
        'by activity:',
        ...[...totals.byActivity.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `  ${k || '(blank)'}  ${formatMinutesShort(v)}`),
      ];
      if (p.contractHours !== undefined) {
        const used = totals.totalMinutes / 60;
        lines.push(
          '',
          `contract: ${used.toFixed(2)}h of ${p.contractHours}h (${(p.contractHours - used).toFixed(2)}h left)`,
        );
      }
      if (totals.unparsedRows.length) {
        lines.push('', `unparsable Hours in rows: ${totals.unparsedRows.join(', ')}`);
      }
      return text(lines.join('\n'));
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

/**
 * Money is a report, never a write. This tool reads the same two tabs
 * `sheet_summary` reads and prices them; nothing in the invoice path touches
 * the sheet, the local store, or OpenProject, so it needs no confirm gate.
 */
server.registerTool(
  'invoice_summary',
  {
    title: 'Invoice for a month',
    description:
      "Billable hours and pay for a calendar month, read from the shared sheet at the configured flat rate. Reports the whole team's total, our share of it, and a per-project and per-person breakdown. Read-only. " +
      'A sub-project (one sharing its parent\'s tab, e.g. internal tooling billed under "Internal Operations") is rolled into its parent by default — name it explicitly in `projects` to break it out, though its numbers are identical to its parent\'s since they share one tab.',
    inputSchema: {
      month: z.string().optional().describe('YYYY-MM. Defaults to the current month.'),
      person: z
        .string()
        .optional()
        .describe("Whose hours count as ours. Defaults to the configured person."),
      rateUsdPerHour: z
        .number()
        .positive()
        .optional()
        .describe('Override the configured flat hourly rate, in dollars.'),
      projects: z
        .array(z.string())
        .optional()
        .describe(
          'Project keys to include. Defaults to every top-level project (sub-projects sharing a parent\'s tab are already counted through it).',
        ),
    },
  },
  async ({ month, person, rateUsdPerHour, projects }) => {
    try {
      const { sheetId, person: configuredPerson } = requirePushConfig(cfg);
      const target = month ?? localDayKey(new Date()).slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(target)) {
        return fail(`${target} is not a YYYY-MM month`);
      }
      const who = person ?? configuredPerson;
      const rate = rateUsdPerHour ?? cfg.rateUsdPerHour;
      // Explicit keys are honored as-is — asking for a sub-project by name is a
      // deliberate "show me that tab" request. The default list is deduped to
      // one entry per tab, or a sub-project's rows would be summed again under
      // every project registered against its parent's tab.
      const wanted = projects?.length
        ? projects.map((k) => resolveProject(k))
        : topLevelProjects(cfg.projects);

      let undatedYear = 0;
      const inputs = [];
      for (const p of wanted) {
        const { rows } = await readTab(sheetId, p.sheetTab);
        const scoped = rowsInMonth(rows, target);
        undatedYear += scoped.undatedYear;
        inputs.push({ key: p.key, label: p.sheetTab, rows: scoped.rows });
      }

      const invoice = computeInvoice({ month: target, rateUsdPerHour: rate, person: who, projects: inputs });
      const pct = (invoice.oursShare * 100).toFixed(1);

      const lines = [
        `${target} invoice at ${formatUsd(Math.round(rate * 100))}/h — ${who}`,
        '',
        `ours:   ${billableHours(invoice.oursMinutes).toFixed(2)}h  ${formatUsd(invoice.oursAmountCents)}  (${pct}% of logged hours)`,
        `others: ${billableHours(invoice.othersMinutes).toFixed(2)}h  ${formatUsd(invoice.othersAmountCents)}`,
        `total:  ${billableHours(invoice.totalMinutes).toFixed(2)}h  ${formatUsd(invoice.totalAmountCents)}`,
        '',
        'by project:',
        ...invoice.byProject.map(
          (p) =>
            `  ${p.label.padEnd(16)} ours ${billableHours(p.oursMinutes).toFixed(2).padStart(7)}h ${formatUsd(p.oursAmountCents).padStart(11)}` +
            `   tab ${billableHours(p.minutes).toFixed(2).padStart(7)}h ${formatUsd(p.amountCents).padStart(11)}`,
        ),
        '',
        'by person:',
        ...invoice.byPerson.map(
          (l) =>
            `  ${l.ours ? '*' : ' '} ${l.person.padEnd(14)} ${billableHours(l.minutes).toFixed(2).padStart(7)}h ${formatUsd(l.amountCents).padStart(11)}`,
        ),
      ];
      if (invoice.unparsedRows) {
        lines.push('', `${invoice.unparsedRows} row(s) had an unreadable Hours cell and are billed nowhere.`);
      }
      // Both facts are load-bearing for anyone about to send this: one tab
      // writes bare M/D, and a month in progress is not a closed month.
      if (undatedYear) {
        lines.push(
          '',
          `${undatedYear} row(s) carry no year in the Date cell and were assumed to be ${target.slice(0, 4)}.`,
        );
      }
      const today = localDayKey(new Date());
      if (today.slice(0, 7) === target) {
        lines.push('', `Month in progress — figures are as of ${today}.`);
      }
      return text(lines.join('\n'));
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

/**
 * The actual billing document, not a report. `invoice_summary` above answers
 * "what did everyone log"; this answers "what do I send the client" — one PDF,
 * one person, one project+activity line per row, at the configured flat rate.
 *
 * Read-only against the sheet, same as `invoice_summary`; the only writes are
 * a new PDF on local disk and one row in the local invoice ledger (so the
 * next call knows what number comes next), so this needs no confirm gate
 * either — nothing shared or hard to reverse.
 */
server.registerTool(
  'generate_invoice',
  {
    title: 'Generate an invoice PDF',
    description:
      "Builds a billing invoice PDF for one person from the shared sheet: one line per project+activity task ('North10 Development', 'Internal Data Model') at the configured flat rate, with a Total Hours and TOTAL DUE footer. " +
      "Supports a full calendar month ('monthly') or a semi-monthly half ('first-half' = 1st-15th, 'second-half' = 16th-end). " +
      'Read-only against the sheet — writes only a new PDF file and a matching row in the local invoice ledger, so it needs no confirm gate. ' +
      'The invoice number auto-increments from the invoice ledger (the local database) unless overridden.',
    inputSchema: {
      month: z.string().optional().describe('YYYY-MM. Defaults to the current month.'),
      period: z
        .enum(['monthly', 'first-half', 'second-half'])
        .optional()
        .describe("Billing cadence within the month. Defaults to 'monthly'."),
      person: z.string().optional().describe('Whose hours to bill. Defaults to the configured person.'),
      rateUsdPerHour: z
        .number()
        .positive()
        .optional()
        .describe('Override the configured flat hourly rate, in dollars.'),
      projects: z
        .array(z.string())
        .optional()
        .describe('Project keys to include. Defaults to every top-level project.'),
      invoiceNumber: z.number().int().positive().optional().describe('Override the auto-incremented invoice number.'),
      billedToName: z.string().optional().describe('Override the configured billed-to name.'),
      billedToAddress: z
        .array(z.string())
        .optional()
        .describe('Override the configured billed-to address lines.'),
      billedToPhone: z.string().optional().describe('Override the configured billed-to phone number.'),
      outputDir: z
        .string()
        .optional()
        .describe('Override where the PDF is written. Defaults to the configured invoices directory.'),
    },
  },
  async ({
    month,
    period,
    person,
    rateUsdPerHour,
    projects,
    invoiceNumber,
    billedToName,
    billedToAddress,
    billedToPhone,
    outputDir,
  }) => {
    try {
      const { sheetId } = requirePushConfig(cfg);
      const target = month ?? localDayKey(new Date()).slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(target)) {
        return fail(`${target} is not a YYYY-MM month`);
      }
      const kind: InvoicePeriodKind = period ?? 'monthly';
      const who = person ?? cfg.person;
      if (!who) return fail('person is required — set HOURS_PERSON or pass `person`.');
      const rate = rateUsdPerHour ?? cfg.rateUsdPerHour;
      const wanted = projects?.length ? projects.map((k) => resolveProject(k)) : topLevelProjects(cfg.projects);
      const range = resolveInvoicePeriod(target, kind);

      let undatedYear = 0;
      const inputs = [];
      for (const p of wanted) {
        const { rows } = await readTab(sheetId, p.sheetTab);
        const scoped = rowsInRange(rows, range);
        undatedYear += scoped.undatedYear;
        inputs.push({ key: p.key, label: p.sheetProjectLabel ?? p.name, rows: scoped.rows });
      }

      const invoice = computeTaskInvoice({ person: who, rateUsdPerHour: rate, projects: inputs });
      if (invoice.lines.length === 0) {
        return fail(`No billable rows for ${who} in ${range.label}.`);
      }

      const billedTo = {
        name: billedToName ?? cfg.invoicing.billedTo?.name ?? who,
        addressLines: billedToAddress ?? cfg.invoicing.billedTo?.addressLines ?? [],
        phone: billedToPhone ?? cfg.invoicing.billedTo?.phone,
      };

      const dir = outputDir ?? cfg.invoicing.outputDir;
      mkdirSync(dir, { recursive: true });
      const number = invoiceNumber ?? (await nextInvoiceNumberFromLedger());

      const pdf = await renderInvoicePdf({
        invoiceNumber: number,
        issueDateLabel: range.issueDateLabel,
        monthLabel: range.monthLabel,
        billedTo,
        rateUsdPerHour: rate,
        lines: invoice.lines,
        totalMinutes: invoice.totalMinutes,
        totalAmountCents: invoice.totalAmountCents,
      });

      // Sanitized to a filesystem-safe label — the display label keeps its
      // commas and en dash, the filename can't.
      const fileLabel = range.label.replace(/[^a-z0-9]+/gi, ' ').trim();
      const filePath = join(dir, `Invoice #${number} - ${fileLabel}.pdf`);
      writeFileSync(filePath, pdf);

      await recordInvoice({
        number,
        person: who,
        month: target,
        periodKind: kind,
        periodLabel: range.label,
        totalMinutes: invoice.totalMinutes,
        totalAmountCents: invoice.totalAmountCents,
        pdfPath: filePath,
      });

      const lines = [
        `Invoice #${number} for ${who} — ${range.label}`,
        `${billableHours(invoice.totalMinutes).toFixed(2)}h  ${formatUsd(invoice.totalAmountCents)} at ${formatUsd(Math.round(rate * 100))}/hr`,
        '',
        ...invoice.lines.map(
          (l) =>
            `  ${l.label.padEnd(30)} ${billableHours(l.minutes).toFixed(2).padStart(7)}h ${formatUsd(l.amountCents).padStart(11)}`,
        ),
        '',
        `Written to ${filePath}`,
      ];
      if (invoice.unparsedRows) {
        lines.push('', `${invoice.unparsedRows} row(s) had an unreadable Hours cell and are billed nowhere.`);
      }
      if (undatedYear) {
        lines.push(
          '',
          `${undatedYear} row(s) carry no year in the Date cell and were assumed to be ${target.slice(0, 4)}.`,
        );
      }
      return text(lines.join('\n'));
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

// --- task hours ------------------------------------------------------------

server.registerTool(
  'task_hours',
  {
    title: 'Task hours',
    description:
      'Whether a task (OpenProject work package) has hours attached: what OpenProject itself reports, what is already in the sheet locally, and what is still a draft. Reports the two ledgers separately — they can describe the same work, so they are never summed.',
    inputSchema: {
      taskId: z.string().describe('OpenProject work package id, e.g. "136".'),
      refresh: z
        .boolean()
        .optional()
        .describe('Re-fetch from OpenProject instead of answering from the cache.'),
    },
  },
  async ({ taskId, refresh }) => {
    try {
      if (!/^\d+$/.test(taskId) || Number(taskId) <= 0) {
        return fail(`"${taskId}" is not a task id — use a positive integer like "136"`);
      }

      let task = await getTask(taskId);
      const op = cfg.openproject;
      let note = '';
      let refreshed = false;
      let opMinutes: number | null = null;
      let opEntryCount = 0;

      if (op.url === undefined || op.apiKey === undefined) {
        if (task === null) {
          return fail(
            `task #${taskId} has no hours attached locally, and OpenProject is not configured ` +
              '(OPENPROJECT_URL/OPENPROJECT_API_KEY) — nothing to report',
          );
        }
        note = 'OpenProject not configured (OPENPROJECT_URL/OPENPROJECT_API_KEY) — cached only';
      } else if (refresh === true || task === null) {
        try {
          const [wp, timeEntries] = await Promise.all([
            getWorkPackage({ url: op.url, apiKey: op.apiKey, id: taskId }),
            listTimeEntries({ url: op.url, apiKey: op.apiKey, workPackage: taskId }),
          ]);

          let projectKey = task?.projectKey ?? taskId;
          let projectWarning: string | null = null;
          if (task === null) {
            // The registry maps hours keys → OpenProject identifiers, and that
            // direction cannot be inverted from the work package alone. One
            // mapped project is unambiguous; more than one would be a guess, so
            // the task is cached under its raw id instead (slice 3 attribution
            // refines this).
            const mapped = Object.entries(op.projects ?? {});
            if (mapped.length === 1) {
              projectKey = mapped[0]?.[0] ?? taskId;
            } else if (mapped.length > 1) {
              projectWarning = 'project unknown — cached under the raw id';
            }
          }

          task =
            (
              await upsertTasks([
                {
                  id: taskId,
                  projectKey,
                  subject: wp.subject,
                  ...(wp.status !== null ? { status: wp.status } : {}),
                  ...(wp.spentMinutes !== null ? { spentMinutes: wp.spentMinutes } : {}),
                  ...(wp.estimatedMinutes !== null
                    ? { estimatedMinutes: wp.estimatedMinutes }
                    : {}),
                },
              ])
            )[0] ?? null;
          refreshed = true;
          opMinutes = timeEntries.totalMinutes;
          opEntryCount = timeEntries.entries.length;
          if (projectWarning !== null) note = projectWarning;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (task === null) return fail(message);
          note = `OpenProject unreachable: ${message}`;
        }
      } else {
        note = '(cached — pass refresh=true to re-check OpenProject)';
      }

      const local = (await listTaskMinutes()).find((m) => m.taskId === taskId);
      const pushed = (local?.pushedMinutes ?? 0) + (local?.approvedMinutes ?? 0);
      const drafts = local?.draftMinutes ?? 0;
      // The union rule from the design doc: either ledger having hours makes
      // the task "covered", but the two are never summed in one number.
      const opSide = refreshed ? opMinutes ?? 0 : task?.spentMinutes ?? 0;
      const attached = opSide > 0 || pushed + drafts > 0;

      const lines: string[] = [
        `task #${taskId} "${task?.subject ?? ''}" (${task?.projectKey ?? taskId}${
          task?.status ? `, ${task.status}` : ''
        })`,
        `attached: ${attached ? 'yes' : 'no'}`,
      ];

      if (refreshed) {
        lines.push(
          `  OpenProject: ${formatMinutesShort(opMinutes ?? 0)} (${opEntryCount} time entr${
            opEntryCount === 1 ? 'y' : 'ies'
          })`,
        );
      } else if (task?.spentMinutes !== null && task?.spentMinutes !== undefined) {
        lines.push(`  OpenProject: ${formatMinutesShort(task.spentMinutes)}`);
      }

      const localParts: string[] = [];
      if (pushed > 0) {
        // Approved is sheet-bound but not yet appended, so it folds into the
        // pushed bucket — the count and the mention keep it visible.
        const count = (local?.pushedEntries ?? 0) + (local?.approvedEntries ?? 0);
        localParts.push(
          `${formatMinutesShort(pushed)} pushed (${count} entr${count === 1 ? 'y' : 'ies'}${
            local && local.approvedEntries > 0 ? `, incl. ${local.approvedEntries} approved` : ''
          })`,
        );
      }
      if (drafts > 0) {
        localParts.push(
          `${formatMinutesShort(drafts)} drafts (${local?.draftEntries ?? 0} entr${
            (local?.draftEntries ?? 0) === 1 ? 'y' : 'ies'
          })`,
        );
      }
      if (localParts.length) lines.push(`  local sheet: ${localParts.join(' + ')}`);
      if (note) lines.push('', note);

      return text(lines.join('\n'));
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

// --- drafting -------------------------------------------------------------

server.registerTool(
  'log_time',
  {
    title: 'Log time',
    description:
      'Record time already spent as a draft entry. Nothing reaches the spreadsheet until it is approved and pushed.',
    inputSchema: {
      minutes: z.number().int().positive().describe('Duration in minutes. Multiples of 15 match the sheet.'),
      activity: z.string().describe(activityParamHint()),
      project: z.string().optional().describe('Project key. Inferred from cwd if omitted.'),
      cwd: z.string().optional().describe('Working directory, used to infer the project.'),
      day: z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
      note: z.string().optional().describe('Short description for the Notes column.'),
      startClock: z
        .string()
        .optional()
        .describe('Wall-clock start like "9:00" or "1:30 PM", so Notes can show a real range.'),
      taskId: z
        .string()
        .optional()
        .describe('OpenProject work package id to attach these minutes to, e.g. "136".'),
    },
  },
  async ({ minutes, activity, project, cwd, day, note, startClock, taskId }) => {
    try {
      if (day !== undefined && !validDay(day)) return fail(`${day} is not a YYYY-MM-DD day`);
      const p = resolveProject(project, cwd);
      if (taskId !== undefined) {
        const problem = await checkTaskId(taskId);
        if (problem !== null) return fail(problem);
      }
      const resolved = resolveActivity(activity);
      if (!resolved) {
        return fail(
          `"${activity}" is not a recognizable activity. The activity parameter takes one of the sheet's fixed values (shorthands like "dev" also resolve; a description of the work goes in note):\n${activityListText()}`,
        );
      }
      if (!cfg.person) return fail('HOURS_PERSON is not set, so there is no name for the Person column');

      const entry: Entry = {
        day: day ?? localDayKey(new Date()),
        person: cfg.person,
        projectKey: p.key,
        minutes,
        activity: resolved,
        ranges: [],
        status: 'draft',
        provenance: 'logged via MCP',
      };
      if (note) entry.description = note;
      if (taskId !== undefined) {
        entry.taskId = taskId;
        entry.provenance = appendTaskMarker(entry.provenance, taskId, 'declared');
      }
      if (startClock) {
        const { parseClockToken } = await import('@hours/core');
        const startMin = parseClockToken(startClock);
        if (startMin === null) return fail(`cannot read "${startClock}" as a clock time`);
        entry.ranges = [{ startMin, endMin: startMin + minutes }];
      }

      const [created] = await createEntries([entry]);
      return text(
        `logged as a draft:\n${describeEntries(created ? [created] : [])}\n\nApprove it with approve_day, then push_to_sheet.`,
      );
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

server.registerTool(
  'start_timer',
  {
    title: 'Start a timer',
    description:
      'Begin timing work on a project. Timers run per project — starting on a project that already has one running stops the old one and discards its time, while timers on other projects keep running. Check timer_status first.',
    inputSchema: {
      project: z.string().optional().describe('Project key. Inferred from cwd if omitted.'),
      cwd: z.string().optional(),
      activity: z
        .string()
        .optional()
        .describe(`Can also be supplied when stopping. ${activityParamHint()}`),
      note: z.string().optional(),
      taskId: z
        .string()
        .optional()
        .describe('OpenProject work package id to attach the resulting entry to, e.g. "136".'),
    },
  },
  async ({ project, cwd, activity, note, taskId }) => {
    try {
      const p = resolveProject(project, cwd);
      const resolved = activity ? resolveActivity(activity) : null;
      if (activity && !resolved) {
        return fail(
          `"${activity}" is not a recognizable activity:\n${activityListText()}`,
        );
      }
      if (taskId !== undefined) {
        const problem = await checkTaskId(taskId);
        if (problem !== null) return fail(problem);
      }

      const { started, replaced, concurrent } = await startTimer({
        projectKey: p.key,
        ...(resolved ? { activity: resolved } : {}),
        ...(note ? { note } : {}),
        ...(taskId ? { taskId, taskSource: 'declared' } : {}),
      });
      return text(
        [
          `started ${started.projectKey} ${started.activity ?? '(activity at stop time)'} at ${started.startedAt.toISOString()}`,
          replaced
            ? `NOTE: stopped and discarded a running ${replaced.projectKey} timer worth ${formatMinutesShort(replaced.minutes)} — log it manually if it mattered`
            : '',
          // Told to the agent at start time on purpose: from now on both timers
          // accumulate the same minutes and each will log all of them to its own
          // contract. Nothing downstream blocks that.
          concurrent.length
            ? `WARNING: ${concurrent.map((t) => t.projectKey).join(', ')} timer(s) are also running, so the same wall-clock minutes are accruing on more than one project. Stop one unless the overlap is intended.`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

server.registerTool(
  'stop_timer',
  {
    title: 'Stop the timer',
    description:
      'Stop a running timer and turn its elapsed time into a draft entry. Defaults to the most recently started timer; pass project to stop that project\u2019s instead. Timers on other projects keep running.',
    inputSchema: {
      project: z
        .string()
        .optional()
        .describe('Project key of the timer to stop. Defaults to the most recently started.'),
      activity: z
        .string()
        .optional()
        .describe(`Required unless the timer was started with one. ${activityParamHint()}`),
      note: z.string().optional(),
    },
  },
  async ({ project, activity, note }) => {
    let projectKey: string | undefined;
    if (project) {
      try {
        projectKey = resolveProject(project).key;
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    }
    const all = await openTimers();
    // Refuses rather than guessing when several are running — stopping the
    // newest would bank one contract's afternoon against the other. Resolved
    // here so the refusal is a tool error, not a thrown stack.
    let target: OpenTimer | null;
    try {
      target = resolveTimerTarget(all, projectKey);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    if (!target) {
      return text(projectKey ? `no timer running on ${projectKey}` : 'no timer running');
    }

    // Decided BEFORE stopping: stopTimer finalizes the timer, and refusing after
    // that would strand its minutes with nothing to log them. Failing here leaves
    // the timer running, so a retry with an activity loses nothing.
    const activityRaw = activity ?? target.activity;
    if (!activityRaw) {
      return fail(
        `the ${target.projectKey} timer has no activity, so it was NOT stopped and is still running. Call stop_timer again with an activity.`,
      );
    }
    const resolved = resolveActivity(activityRaw);
    if (!resolved) {
      return fail(
        `"${activityRaw}" is not a recognizable activity — the timer is still running. Call list_activities or retry with one of:\n${activityListText()}`,
      );
    }
    if (!cfg.person) return fail('HOURS_PERSON is not set — the timer is still running');

    const stopped = await stopTimer({ projectKey: target.projectKey });
    if (!stopped) return text('no timer running');

    const startMin = stopped.startedAt.getHours() * 60 + stopped.startedAt.getMinutes();
    const entry: Entry = {
      day: localDayKey(stopped.startedAt),
      person: cfg.person,
      projectKey: stopped.projectKey,
      minutes: stopped.minutes,
      activity: resolved,
      // Not clamped at midnight: formatClock wraps, so a 23:00→00:30 timer
      // reads "23:00 - 0:30", which is what happened. Clamping to 1440
      // rendered it "23:00 - 0:00" — a range shorter than the minutes logged.
      ranges: [{ startMin, endMin: startMin + stopped.minutes }],
      status: 'draft',
      provenance: 'timer via MCP',
    };
    const description = note ?? stopped.note;
    if (description) entry.description = description;
    // The timer carries its taskId forward when the entry is created — a task
    // attachment belongs to the work, not to the stop.
    if (stopped.taskId) {
      entry.taskId = stopped.taskId;
      if (stopped.taskSource) {
        entry.provenance = appendTaskMarker(entry.provenance, stopped.taskId, stopped.taskSource);
      }
    }

    const [created] = await createEntries([entry]);
    return text(
      `stopped after ${formatMinutesShort(stopped.minutes)}:\n${describeEntries(created ? [created] : [])}`,
    );
  },
);

server.registerTool(
  'timer_status',
  {
    title: 'Timer status',
    description: 'Which timers are running, on what, and for how long.',
    inputSchema: {},
  },
  async () => {
    const all = await openTimers();
    if (all.length === 0) return text('no timer running');
    return text(
      all
        .map((open) => {
          const mins = Math.round((Date.now() - open.startedAt.getTime()) / 60_000);
          return `${open.projectKey} ${open.activity ?? '(no activity yet)'} — ${formatMinutesShort(mins)} so far, since ${open.startedAt.toISOString()}`;
        })
        .join('\n'),
    );
  },
);

server.registerTool(
  'wp_coverage',
  {
    title: 'Work-package coverage',
    description:
      'Minutes per day with and without an OpenProject work package, and the entries that have none. Every hour should land on a work package; run this before push_to_sheet and fix the untasked entries with edit_entry.',
    inputSchema: {
      days: z.number().int().min(1).max(60).optional().describe('How many days back, including today. Default 7.'),
    },
  },
  async ({ days }) => {
    const n = days ?? 7;
    const since = new Date();
    since.setDate(since.getDate() - (n - 1));
    const entries = await listEntries({ fromDay: localDayKey(since) });
    const c = taskCoverage(entries);
    const pct = (r: number) => `${Math.round(r * 100)}%`;
    const lines = [
      `last ${n} day(s): ${formatMinutesShort(c.taskMinutes)} of ${formatMinutesShort(c.totalMinutes)} on a work package (${pct(c.ratio)}) · ${formatTaskAttribution(c)}`,
      ...c.byDay.map(
        (d) =>
          `  ${d.day}  ${formatMinutesShort(d.taskMinutes)} / ${formatMinutesShort(d.totalMinutes)} · ${formatTaskAttribution(d)}`,
      ),
    ];
    if (c.untasked.length) {
      lines.push('\nno work package:');
      for (const e of c.untasked) {
        lines.push(
          `  ${e.id.slice(-6)} ${e.day} ${e.projectKey} ${formatMinutesShort(e.minutes)} ${e.activity} [${e.status}] — ${e.description ?? ''}`,
        );
      }
    }
    return text(lines.join('\n'));
  },
);

// --- reconstruction -------------------------------------------------------

server.registerTool(
  'reconstruct_day',
  {
    title: 'Reconstruct a day from activity',
    description:
      'Sweep every evidence source — git commits, Claude Code and OpenCode turns, editor saves — infer blocks of work, and write them as draft entries with the reasoning attached. Agent turns carry their measured duration; other signals get a conservative lead-in. Safe to re-run — signals already folded in are not counted twice.',
    inputSchema: {
      day: z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
      dryRun: z.boolean().optional().describe('Report what would be drafted without writing.'),
      collect: z.boolean().optional().describe('Sweep for new signals first. Defaults to true.'),
    },
  },
  async ({ day, dryRun, collect }) => {
    try {
      if (day !== undefined && !validDay(day)) return fail(`${day} is not a YYYY-MM-DD day`);
      const target = day ?? localDayKey(new Date());
      const lines: string[] = [];

      if (collect !== false) {
        const swept = await sweep({ since: new Date(`${target}T00:00:00`) });
        lines.push(`collected ${swept.recorded} new signal(s) from ${swept.scanned} scanned`);
        for (const w of swept.warnings) lines.push(`  warning: ${w}`);
      }

      const out = await reconstruct({ day: target, ...(dryRun ? { dryRun: true } : {}) });
      lines.push(`\n${target} — read ${out.signalsRead} signal(s)`);
      lines.push(dryRun ? '(dry run — nothing written)' : describeEntries(out.created));

      if (out.created.length) {
        lines.push('\nreasoning:');
        for (const e of out.created) {
          if (e.provenance) lines.push(`  ${e.id.slice(-6)}  ${e.provenance}`);
        }
      }

      if (out.unattributed.length) {
        const lost = out.unattributed.reduce((sum, b) => sum + b.minutes, 0);
        lines.push(
          `\n${out.unattributed.length} block(s), ${formatMinutesShort(lost)} total, could not be attributed to a watched project:`,
        );
        for (const b of out.unattributed) {
          const hint = b.refHint ? ` (mentions #${b.refHint})` : '';
          lines.push(
            `  ${formatMinutesShort(b.minutes)} ${b.activity} — ${b.subjects[0] ?? 'no subject'}${hint}`,
          );
        }
        lines.push('  Use log_time to record any of these against a project.');
      }

      for (const reason of ['outside-workday', 'too-short'] as const) {
        const rows = out.dropped.filter((d) => d.reason === reason);
        if (rows.length === 0) continue;
        const mins = rows.reduce((sum, d) => sum + d.minutes, 0);
        lines.push(
          `\n${rows.length} run(s), about ${formatMinutesShort(mins)}, dropped as ${reason === 'outside-workday' ? 'outside the workday' : 'shorter than the minimum block'} — log_time records them by hand if they count`,
        );
      }

      return text(lines.join('\n'));
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

// --- approval and push ----------------------------------------------------

server.registerTool(
  'approve_day',
  {
    title: 'Approve entries',
    description:
      "Mark a day's draft entries as approved, making them eligible for push_to_sheet. Approval alone changes nothing in the spreadsheet.",
    inputSchema: {
      day: z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
      entryIds: z.array(z.string()).optional().describe('Specific entry ids instead of a whole day.'),
    },
  },
  async ({ day, entryIds }) => {
    if (day !== undefined && !validDay(day)) return fail(`${day} is not a YYYY-MM-DD day`);
    let ids = entryIds;
    if (!ids || ids.length === 0) {
      const target = day ?? localDayKey(new Date());
      const drafts = await listEntries({ day: target, status: 'draft' });
      if (drafts.length === 0) return text(`no drafts to approve on ${target}`);
      ids = drafts.map((d) => d.id);
    } else {
      // Accept the short ids shown in other tools' output, but never silently
      // pick the first suffix match — an ambiguous id must be refused like
      // edit_entry does.
      const all = await listEntries({});
      ids = ids.map((wanted) => {
        const exact = all.find((e) => e.id === wanted);
        if (exact) return exact.id;
        const matches = all.filter((e) => e.id.endsWith(wanted));
        if (matches.length === 1) return (matches[0] as StoredEntry).id;
        if (matches.length === 0) throw new Error(`no entry matching "${wanted}"`);
        throw new Error(
          `"${wanted}" matches ${matches.length} entries (${matches.map((m) => m.id.slice(-6)).join(', ')})`,
        );
      });
    }

    const count = await approveEntries(ids);
    return text(`approved ${count} entr${count === 1 ? 'y' : 'ies'}`);
  },
);

server.registerTool(
  'edit_entry',
  {
    title: 'Edit an entry before it is pushed',
    description:
      "Set or fix a draft or approved entry's note (a brief what-did-you-do, one or two sentences), activity, or minutes. Use after reconstruct_day to write the note an entry is missing, or to correct what inference produced. Refuses pushed entries — those rows already exist in the sheet.",
    inputSchema: {
      id: z.string().describe('Entry id — full or the last 6 characters, as shown by get_day.'),
      note: z
        .string()
        .optional()
        .describe('Brief description for the Notes column. Empty string clears it.'),
      activity: z.string().optional().describe(activityParamHint()),
      minutes: z.number().int().positive().optional().describe('Duration in minutes.'),
      day: z.string().optional().describe('YYYY-MM-DD.'),
      taskId: z
        .string()
        .optional()
        .describe('OpenProject work package id, or an empty string to detach the entry.'),
    },
  },
  async ({ id, note, activity, minutes, day, taskId }) => {
    const [outcome] = await applyEntryEdits(editDeps, [{ id, note, activity, minutes, day, taskId }]);
    if (!outcome) return fail('no edit applied');
    if (!outcome.ok) return fail(outcome.error);
    return text(`updated ${outcome.entry.id.slice(-6)}:\n${describeEntries([outcome.entry])}`);
  },
);

server.registerTool(
  'edit_entries',
  {
    title: 'Edit many entries in one call',
    description:
      "Batch form of edit_entry: apply a list of note/activity/minutes/day/taskId changes to draft or approved entries in one call — use this instead of calling edit_entry repeatedly when fixing up a day. Each item is applied independently, so one bad id or value does not block the rest; the result lists every item as ok or failed with its reason. Refuses pushed entries.",
    inputSchema: {
      edits: z
        .array(
          z.object({
            id: z.string().describe('Entry id — full or the last 6 characters, as shown by get_day.'),
            note: z.string().optional().describe('Notes column text. Empty string clears it.'),
            activity: z.string().optional().describe(activityParamHint()),
            minutes: z.number().int().positive().optional().describe('Duration in minutes.'),
            day: z.string().optional().describe('YYYY-MM-DD.'),
            taskId: z
              .string()
              .optional()
              .describe('OpenProject work package id, or an empty string to detach the entry.'),
          }),
        )
        .min(1)
        .max(200)
        .describe('The edits to apply, in order.'),
    },
  },
  async ({ edits }) => {
    const outcomes = await applyEntryEdits(editDeps, edits);
    const failed = outcomes.filter((o) => !o.ok).length;
    const lines = outcomes.map((o) =>
      o.ok ? `ok     ${o.entry.id.slice(-6)}` : `FAILED ${o.id}: ${o.error}`,
    );
    const summary = `${outcomes.length - failed} of ${outcomes.length} edited${failed ? `, ${failed} failed` : ''}`;
    const body = `${summary}\n${lines.join('\n')}`;
    return failed === outcomes.length ? fail(body) : text(body);
  },
);

server.registerTool(
  'push_to_sheet',
  {
    title: 'Append approved entries to the spreadsheet',
    description:
      'Append approved entries to their project tab in the shared Hours spreadsheet. This writes to a document the whole team reads. Call with confirm=false first to see exactly what would be written, then confirm=true to do it.',
    inputSchema: {
      confirm: z
        .boolean()
        .describe('Must be true to write. false previews the exact rows without touching the sheet.'),
      project: z.string().optional().describe('Limit to one project key.'),
      day: z.string().optional().describe('Limit to one day, YYYY-MM-DD.'),
      allowDuplicates: z
        .boolean()
        .optional()
        .describe('Append even when a matching row already exists in the tab.'),
    },
  },
  async ({ confirm, project, day, allowDuplicates }) => {
    try {
      if (day !== undefined && !validDay(day)) return fail(`${day} is not a YYYY-MM-DD day`);
      const { sheetId } = requirePushConfig(cfg);
      const approved = await listEntries({
        status: 'approved',
        ...(project ? { projectKey: resolveProject(project).key } : {}),
        ...(day ? { day } : {}),
      });
      if (approved.length === 0) return text('nothing approved to push');

      const byProject = new Map<string, StoredEntry[]>();
      for (const e of approved) {
        const list = byProject.get(e.projectKey);
        if (list) list.push(e);
        else byProject.set(e.projectKey, [e]);
      }

      const lines: string[] = [];
      for (const [projectKey, entries] of byProject) {
        const p = resolveProject(projectKey);
        lines.push(`\n${p.name} → tab "${p.sheetTab}"`);

        // The ceiling must count every hour already in the tab, not just what
        // this machine pushed — the LP connector and other machines add rows too.
        const { rows } = await readTab(sheetId, p.sheetTab);
        const issues = validateEntries(entries, {
          taskPolicy: taskPolicyFor(cfg, p.key),
          ...(p.contractHours !== undefined
            ? { contractHoursRemaining: p.contractHours - summarize(rows).totalMinutes / 60 }
            : {}),
        });
        const errors = issues.filter((i) => i.severity === 'error');
        for (const i of issues) lines.push(`  ${i.severity}: ${i.message}`);
        if (errors.length) {
          lines.push('  refusing to push this project');
          continue;
        }

        const preview = await previewPush({
          spreadsheetId: sheetId,
          tabTitle: p.sheetTab,
          entries,
          ...(p.sheetProjectLabel !== undefined ? { projectLabel: p.sheetProjectLabel } : {}),
        });
        for (const e of entries) {
          const row = toSheetRow(e, undefined, p.sheetProjectLabel);
          const projectCell = row.project ? ` | ${row.project}` : '';
          lines.push(`  ${row.date} | ${row.person} | ${row.hours} | ${row.activity}${projectCell} | ${row.notes}`);
        }
        for (const d of preview.duplicates) lines.push(`  possible duplicate: ${d.message}`);

        if (!confirm) {
          lines.push('  (preview only — call again with confirm=true to write)');
          continue;
        }

        // Claim before the append, after every read. Two agents — and there are
        // now at least two clients able to call this — must not both append the
        // same approved batch to a sheet nobody here can delete from.
        const claim = await claimEntriesForPush(entries.map((e) => e.id));
        if (claim.claimed.length === 0) {
          lines.push(`  another push already holds these ${entries.length} entr(ies) — skipped`);
          continue;
        }
        if (claim.contended.length > 0) {
          lines.push(
            `  ${claim.contended.length} of ${entries.length} entr(ies) are held by another push — appending the other ${claim.claimed.length}`,
          );
        }

        const pushing = claim.claimed;
        const ids = pushing.map((e) => e.id);
        try {
          const result = await pushEntries({
            spreadsheetId: sheetId,
            tabTitle: p.sheetTab,
            entries: pushing,
            ...(p.sheetProjectLabel !== undefined ? { projectLabel: p.sheetProjectLabel } : {}),
            ...(allowDuplicates ? { allowDuplicates: true } : {}),
          });
          await markPushed(ids, result.updatedRange);

          // OpenProject write-through. The sheet is the ledger of record, so
          // its append always comes first; the time entries are best-effort —
          // a failure is reported but never fails the push, and PushLog
          // records what landed so a retried push skips only what exists.
          const opLines: string[] = [];
          const openProjectTimeEntries: { entryId: string; timeEntryId: string }[] = [];
          const withTasks = pushing.filter((e) => e.taskId !== undefined);
          if (withTasks.length > 0) {
            const op = cfg.openproject;
            if (op.url === undefined || op.apiKey === undefined) {
              opLines.push(
                '  (OpenProject not configured — sheet rows appended, no OpenProject time entries)',
              );
            } else {
              try {
                // Retry idempotency: entries whose time entries PushLog
                // already records were written by an earlier push, so they are
                // skipped — creating them again would double-log the minutes.
                const prior = await listOpenProjectTimeEntries(ids);
                const todo = withTasks.filter((e) => !prior.has(e.id));
                const skipped = withTasks.length - todo.length;
                for (const e of todo) {
                  if (e.taskId === undefined) continue;
                  try {
                    const te = await createTimeEntry({
                      url: op.url,
                      apiKey: op.apiKey,
                      workPackage: e.taskId,
                      minutes: e.minutes,
                      spentOn: e.day,
                      // OpenProject 17.8 requires a start time; anchor it at
                      // the entry's clock range, falling back to the workday
                      // start for range-less logs.
                      startTime: clockStartInstant(
                        e.day,
                        e.ranges[0]?.startMin ?? cfg.workday.startMin,
                      ),
                      ...(e.description ? { comment: e.description } : {}),
                    });
                    openProjectTimeEntries.push({ entryId: e.id, timeEntryId: te.id });
                  } catch (err) {
                    // Only prior.has(e.id) skips — a failure means nothing was
                    // written, so the retry must re-attempt the entry.
                    const message = err instanceof Error ? err.message : String(err);
                    opLines.push(
                      `  OpenProject time entry for entry ${e.id.slice(-6)} failed: ${message} — sheet row appended; the retry will re-attempt it`,
                    );
                  }
                }
                opLines.push(
                  todo.length === 0
                    ? '  OpenProject: wrote 0 time entries'
                    : `  OpenProject: wrote ${openProjectTimeEntries.length} time entr${
                        openProjectTimeEntries.length === 1 ? 'y' : 'ies'
                      }` + (skipped > 0 ? `, skipped ${skipped} (already written)` : ''),
                );
              } catch (err) {
                // Defensive: nothing in the write-through may undo a sheet
                // append that already succeeded.
                const message = err instanceof Error ? err.message : String(err);
                opLines.push(
                  `  OpenProject write-through failed: ${message} — sheet rows appended`,
                );
              }
            }
          }

          await logPush({
            projectKey,
            sheetTab: p.sheetTab,
            entryIds: ids,
            minutes: result.minutes,
            ok: true,
            openProjectTimeEntries,
          });
          lines.push(`  appended ${result.rowCount} row(s) at ${result.updatedRange}`);
          lines.push(...opLines);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // Release first: the entries stay approved, so the next attempt —
          // possibly from the other client — has to be able to claim them.
          await releasePushClaim(claim.owner);
          await logPush({
            projectKey,
            sheetTab: p.sheetTab,
            entryIds: ids,
            minutes: 0,
            ok: false,
            error: message,
          });
          lines.push(`  push failed: ${message}`);
          lines.push('  entries remain approved; the push can be retried');
        }
      }

      return text(lines.join('\n').trim());
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

server.registerTool(
  'attach_task',
  {
    title: 'Attach a work package to an entry',
    description:
      'Set the OpenProject work package on an entry that has none. Works on draft/approved entries and — as the one narrow exception to a pushed entry being immutable — on a pushed entry that has no task: only taskId changes, the sheet row is untouched, and the OpenProject time entry is then logged. Refuses to re-point an entry that already has a task.',
    inputSchema: {
      id: z.string().describe('Entry id — full or the last 6 characters.'),
      taskId: z.string().describe('Work package id, e.g. "136".'),
    },
  },
  async ({ id, taskId }) => {
    try {
      const all = await listEntries({});
      const matches = all.filter((e) => e.id === id || e.id.endsWith(id));
      const found = matches.find((e) => e.id === id) ?? (matches.length === 1 ? matches[0] : undefined);
      if (!found) return fail(matches.length ? `"${id}" matches ${matches.length} entries` : `no entry matching "${id}"`);
      const problem = await checkTaskId(taskId);
      if (problem !== null) return fail(problem);

      if (found.status !== 'pushed') {
        const updated = await updateEntry(found.id, { taskId });
        return text(`attached #${taskId}:\n${describeEntries([updated])}`);
      }
      const updated = await attachTaskToPushed(found.id, taskId);
      const r = await syncOpenProjectTime({ entryIds: [found.id] });
      const outcome = r.written.length
        ? `logged ${formatMinutesShort(updated.minutes)} to OpenProject #${taskId}`
        : r.failures.length
          ? `OpenProject write failed: ${r.failures[0]?.message} — retry with sync_openproject_time`
          : 'no OpenProject time entry written';
      return text(`attached #${taskId} to pushed entry; ${outcome}${r.warnings.length ? `\nwarning: ${r.warnings.join('; ')}` : ''}\n${describeEntries([updated])}`);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

server.registerTool(
  'sync_openproject_time',
  {
    title: 'Retry OpenProject time for pushed entries',
    description:
      'Pushed entries that carry a work package but never reached OpenProject (the write failed after the sheet row was appended, or the push had no OpenProject config) are invisible to push_to_sheet. This finds them and logs their time. Never touches the sheet. Idempotent: PushLog records what already landed. Call with confirm=false to list what is pending.',
    inputSchema: {
      confirm: z.boolean().describe('true writes the time entries; false only lists what is pending.'),
      day: z.string().optional().describe('Limit to one day, YYYY-MM-DD.'),
    },
  },
  async ({ confirm, day }) => {
    try {
      if (day !== undefined && !validDay(day)) return fail(`${day} is not a YYYY-MM-DD day`);
      const r = await syncOpenProjectTime({ dryRun: !confirm, ...(day ? { day } : {}) });
      const lines = [
        `${r.pending.length} pushed entr${r.pending.length === 1 ? 'y' : 'ies'} with a work package and no OpenProject time`,
        ...r.pending.map(
          (e) => `  ${e.id.slice(-6)} ${e.day} #${e.taskId} ${formatMinutesShort(e.minutes)} ${e.activity}`,
        ),
      ];
      if (!confirm) lines.push('(preview only — call again with confirm=true to write)');
      else {
        lines.push(`wrote ${r.written.length}, failed ${r.failures.length}`);
        for (const f of r.failures) lines.push(`  ${f.entryId.slice(-6)}: ${f.message}`);
      }
      for (const w of r.warnings) lines.push(`warning: ${w}`);
      return text(lines.join('\n'));
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

server.registerTool(
  'void_entry',
  {
    title: 'Void a pushed entry',
    description:
      'Strike an already-pushed entry that turned out to be wrong — a duplicate, an overlap resolved in another entry\'s favor, or anything else that should no longer count. ' +
      'Invariant 4 makes a pushed entry immutable, so this flips its status one-way to a new terminal `voided` state (kept for the audit trail, excluded from every total/warning). ' +
      'On the sheet, this is a deliberate, operator-authorized exception to append-only (invariant 7): it edits the entry\'s own row in place — zeroing its Hours cell and ' +
      'prefixing its Notes cell with "[VOIDED — <reason>]" ahead of the original text — rather than appending a separate correction row. It never inserts, deletes, or reorders ' +
      'rows, and it only ever touches the row the entry itself was pushed to (via its stored sheetRange), never a row matched by content. ' +
      'Refuses drafts and approved entries (edit_entry or an untargeted delete already cover those) and refuses without a specific reason — no bulk or heuristic voiding. ' +
      'Call with confirm=false first to see exactly what would happen, then confirm=true to do it.',
    inputSchema: {
      id: z.string().describe('Entry id — full or the last 6 characters, as shown by get_day. Must be a pushed entry.'),
      reason: z
        .string()
        .describe(
          'Why this entry no longer counts — name the specific duplicate or overlap (e.g. "duplicate of a1b2c3, both cover the dashboard rebrand 9:45-2:15").',
        ),
      supersededBy: z
        .string()
        .optional()
        .describe('Entry id (full or last 6 chars) whose hours already cover this work, when the reason is a duplicate.'),
      confirm: z
        .boolean()
        .describe('Must be true to write. false previews the local status change and the sheet cell edit without touching either.'),
    },
  },
  async ({ id, reason, supersededBy, confirm }) => {
    try {
      if (!reason.trim()) return fail('reason is required — a void with no reason is not an audit trail');

      const all = await listEntries({});
      const resolve = (wanted: string): StoredEntry => {
        const exact = all.find((e) => e.id === wanted);
        if (exact) return exact;
        const matches = all.filter((e) => e.id.endsWith(wanted));
        if (matches.length > 1) {
          throw new Error(`"${wanted}" matches ${matches.length} entries (${matches.map((m) => m.id.slice(-6)).join(', ')})`);
        }
        const only = matches[0];
        if (!only) throw new Error(`no entry matching "${wanted}"`);
        return only;
      };

      const found = resolve(id);
      if (found.status !== 'pushed') {
        return fail(
          `entry ${found.id.slice(-6)} is ${found.status}, not pushed — only a pushed entry can be voided ` +
            '(a draft or approved entry can just be edited or deleted with edit_entry)',
        );
      }
      if (!found.sheetRange) {
        return fail(
          `entry ${found.id.slice(-6)} is pushed but has no recorded sheetRange — cannot find its row to edit. Fix the sheet by hand.`,
        );
      }
      const supersedes = supersededBy !== undefined ? resolve(supersededBy) : undefined;

      const p = resolveProject(found.projectKey);

      if (!confirm) {
        return text(
          [
            `would void ${found.id.slice(-6)}:`,
            describeEntries([found]),
            '',
            `sheet: would zero the Hours cell and prefix the Notes cell at ${found.sheetRange} in "${p.sheetTab}" with ` +
              `"[VOIDED — ${reason}${supersedes ? `, superseded by ${supersedes.id.slice(-6)}` : ''}]"`,
            '(preview only — call again with confirm=true to write)',
          ].join('\n'),
        );
      }

      const { sheetId } = requirePushConfig(cfg);
      const fullReason = reason + (supersedes ? `, superseded by ${supersedes.id.slice(-6)}` : '');
      let edited;
      try {
        edited = await voidRowInPlace({
          spreadsheetId: sheetId,
          tabTitle: p.sheetTab,
          sheetRange: found.sheetRange,
          // A batch-pushed entry's own sheetRange spans the whole batch, not
          // just its row — this is what lets voidRowInPlace find its row
          // inside that span rather than only working for a solo push.
          match: { day: found.day, person: found.person, activity: found.activity, minutes: found.minutes },
          voidReason: fullReason,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await logVoid({
          entryId: found.id,
          voidReason: reason,
          ...(supersedes ? { supersededBy: supersedes.id } : {}),
          ok: false,
          error: message,
        });
        return fail(`sheet edit failed: ${message} — entry ${found.id.slice(-6)} was NOT voided; retry once the sheet issue is resolved`);
      }

      try {
        const voided = await voidEntry(found.id, {
          voidReason: reason,
          ...(supersedes ? { supersededBy: supersedes.id } : {}),
        });
        await logVoid({
          entryId: found.id,
          voidReason: reason,
          ...(supersedes ? { supersededBy: supersedes.id } : {}),
          sheetRange: found.sheetRange,
          ok: true,
        });
        // The sheet row is struck, so the hours it logged on the work package
        // must go too — otherwise OpenProject keeps time the sheet disowned.
        const opNote = await retractOpenProjectTime(found.id);
        return text(
          `voided ${found.id.slice(-6)} — zeroed Hours (was ${edited.previousHours}) at ${edited.updatedRange}:\n${describeEntries([voided])}` +
            (opNote ? `\n${opNote}` : ''),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await logVoid({
          entryId: found.id,
          voidReason: reason,
          ...(supersedes ? { supersededBy: supersedes.id } : {}),
          sheetRange: found.sheetRange,
          ok: false,
          error: message,
        });
        return fail(
          `sheet row at ${found.sheetRange} was already zeroed, but the local void failed: ${message} — ` +
            `the sheet now reads 0 hours for an entry still marked pushed locally. Investigate before retrying.`,
        );
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
);

// --- money-map finance tools ----------------------------------------------
//
// Read-only views over money-map, the self-hosted SimpleFIN finances dashboard
// that answers money.example.com. Its API is GET-only, so nothing here can
// write even by accident and none of these tools take a confirm gate. Like the
// OpenProject tools, they degrade to an explanatory message when the connection
// is unconfigured rather than throwing.

/** The configured money-map connection, or null when any field is missing. */
function moneyMapConn(): MoneyMapConnection | null {
  const { url, user, password } = cfg.moneyMap;
  if (!url || !user || !password) return null;
  return { url, user, password };
}

const MONEY_MAP_NOT_CONFIGURED =
  'money-map is not configured — set MONEY_MAP_URL, MONEY_MAP_USER and MONEY_MAP_PASSWORD in hours/.env';

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** formatUsd, right-aligned in `width` (sign included in the padding). */
function usd(cents: number, width = 0): string {
  return formatUsd(cents).padStart(width);
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

server.registerTool(
  'money_accounts',
  {
    title: 'Finance accounts and balances',
    description:
      'Current balances for every account linked in money-map (the self-hosted SimpleFIN finances dashboard), largest first, with a net total. Read-only.',
    inputSchema: {},
  },
  async () => {
    const conn = moneyMapConn();
    if (!conn) return fail(MONEY_MAP_NOT_CONFIGURED);
    try {
      const accounts = await listAccounts(conn);
      if (accounts.length === 0) return text('no accounts are linked in money-map');
      const net = accounts.reduce((s, a) => s + (a.balanceCents ?? 0), 0);
      const lines = accounts
        .slice()
        .sort((a, b) => (b.balanceCents ?? 0) - (a.balanceCents ?? 0))
        .map((a) => {
          const label = `${a.institution} · ${a.name}`;
          const avail =
            a.availableBalanceCents !== null && a.availableBalanceCents !== a.balanceCents
              ? `  avail ${usd(a.availableBalanceCents)}`
              : '';
          return `  ${label.slice(0, 46).padEnd(46)} ${usd(a.balanceCents ?? 0, 12)}${avail}  ${(a.balanceAsOf ?? '').slice(0, 10)}`;
        });
      lines.push('', `net: ${formatUsd(net)} across ${accounts.length} accounts`);
      return text(lines.join('\n'));
    } catch (err) {
      return fail(errText(err));
    }
  },
);

server.registerTool(
  'money_cashflow',
  {
    title: 'Monthly cash flow',
    description: 'Income, expenses, reimbursements and net, month by month, from money-map. Read-only.',
    inputSchema: {
      months: z.number().int().positive().max(60).optional().describe('How many recent months to show. Default 12.'),
    },
  },
  async ({ months }) => {
    const conn = moneyMapConn();
    if (!conn) return fail(MONEY_MAP_NOT_CONFIGURED);
    try {
      const rows = await monthSummary(conn);
      if (rows.length === 0) return text('money-map has no monthly data yet');
      const take = rows.slice(-(months ?? 12));
      const lines = [
        `month     ${'income'.padStart(11)} ${'expenses'.padStart(11)} ${'reimb'.padStart(9)} ${'net'.padStart(10)}  txns`,
        ...take.map((r) =>
          [
            r.month.padEnd(9),
            usd(r.inflowCents, 11),
            usd(-r.outflowCents, 11),
            usd(r.reimbCents, 9),
            usd(r.netCents, 10),
            String(r.txns).padStart(5),
          ].join(' '),
        ),
      ];
      return text(lines.join('\n'));
    } catch (err) {
      return fail(errText(err));
    }
  },
);

server.registerTool(
  'money_spending',
  {
    title: 'Spending by category',
    description: 'Where the money went, by category, from money-map. Scope to a month or show all history. Read-only.',
    inputSchema: {
      month: z.string().optional().describe('YYYY-MM to scope to one month. Defaults to all history.'),
    },
  },
  async ({ month }) => {
    if (month !== undefined && !MONTH_RE.test(month)) return fail(`${month} is not a YYYY-MM month`);
    const conn = moneyMapConn();
    if (!conn) return fail(MONEY_MAP_NOT_CONFIGURED);
    try {
      const rows = await categorySummary(conn, month);
      if (rows.length === 0) return text(month ? `money-map has no category data for ${month}` : 'money-map has no category data');
      const sorted = rows.slice().sort((a, b) => b.outflowCents - a.outflowCents);
      const totalOut = sorted.reduce((s, r) => s + r.outflowCents, 0);
      const lines = [
        `${month ?? 'all history'} — ${formatUsd(totalOut)} spent`,
        '',
        ...sorted
          .filter((r) => r.outflowCents !== 0 || r.inflowCents !== 0)
          .map((r) =>
            `  ${r.category.slice(0, 20).padEnd(20)} out ${usd(r.outflowCents, 10)}  in ${usd(r.inflowCents, 9)}  n=${String(r.txns).padStart(3)}  ${r.kind}`,
          ),
      ];
      return text(lines.join('\n'));
    } catch (err) {
      return fail(errText(err));
    }
  },
);

server.registerTool(
  'money_recurring',
  {
    title: 'Recurring charges and subscriptions',
    description:
      'Subscriptions and bills money-map has detected, with normalised monthly/yearly totals. Active streams only unless includeLapsed is set. Read-only.',
    inputSchema: {
      includeLapsed: z.boolean().optional().describe('Include cancelled/superseded streams. Default false.'),
    },
  },
  async ({ includeLapsed }) => {
    const conn = moneyMapConn();
    if (!conn) return fail(MONEY_MAP_NOT_CONFIGURED);
    try {
      const rec = await listRecurring(conn);
      const streams = rec.streams
        .filter((s) => includeLapsed === true || (!s.lapsed && !s.superseded))
        .sort((a, b) => b.monthlyCents - a.monthlyCents);
      if (streams.length === 0) return text('money-map has detected no recurring charges');
      const lines = [
        `${rec.active} still charging · ${formatUsd(rec.monthlyCents)}/mo · ${formatUsd(rec.yearlyCents)}/yr`,
        '',
        ...streams.map((s) => {
          const flag = s.lapsed ? ' [lapsed]' : s.superseded ? ' [replaced]' : '';
          const was = s.renamedFrom ? ` (was ${s.renamedFrom})` : '';
          return `  ${s.merchant.slice(0, 28).padEnd(28)} ${usd(s.monthlyCents, 8)}/mo ${s.cadence.padEnd(9)} next ${(s.nextExpected ?? '—').padEnd(10)} ${s.category}${flag}${was}`;
        }),
      ];
      return text(lines.join('\n'));
    } catch (err) {
      return fail(errText(err));
    }
  },
);

server.registerTool(
  'money_transactions',
  {
    title: 'Recent transactions',
    description: 'Recent transactions from money-map, newest first, optionally scoped to a month. Read-only.',
    inputSchema: {
      month: z.string().optional().describe('YYYY-MM to scope to one month.'),
      limit: z.number().int().positive().max(500).optional().describe('1–500, default 50.'),
    },
  },
  async ({ month, limit }) => {
    if (month !== undefined && !MONTH_RE.test(month)) return fail(`${month} is not a YYYY-MM month`);
    const conn = moneyMapConn();
    if (!conn) return fail(MONEY_MAP_NOT_CONFIGURED);
    try {
      const data = await listTransactions(conn, {
        ...(month !== undefined ? { month } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      if (data.rows.length === 0) return text('no transactions match');
      const lines = [
        ...data.rows.map((t) => {
          const short = t.accountId.replace(/^simplefin:[^:]+:/, '');
          return `  ${(t.posted ?? '').slice(0, 10)}  ${usd(t.amountCents, 11)}  ${(t.category ?? '').slice(0, 14).padEnd(14)} ${t.description.slice(0, 60)}${t.pending ? '  [pending]' : ''}  ·${short.slice(-6)}`;
        }),
        '',
        `${data.rows.length} of ${data.total} transaction(s)`,
      ];
      return text(lines.join('\n'));
    } catch (err) {
      return fail(errText(err));
    }
  },
);

server.registerTool(
  'money_uncategorized',
  {
    title: 'Uncategorized charges',
    description: 'Charges money-map has not categorized, grouped by description — the cleanup worklist. Read-only.',
    inputSchema: {
      limit: z.number().int().positive().max(200).optional().describe('1–200, default 25.'),
    },
  },
  async ({ limit }) => {
    const conn = moneyMapConn();
    if (!conn) return fail(MONEY_MAP_NOT_CONFIGURED);
    try {
      const rows = await listUncategorized(conn, { ...(limit !== undefined ? { limit } : {}) });
      if (rows.length === 0) return text('nothing uncategorized — money-map is fully classified');
      const lines = rows.map(
        (g) => `  n=${String(g.n).padStart(3)}  ${usd(g.totalCents, 11)}  ${g.description.slice(0, 70)}`,
      );
      return text(lines.join('\n'));
    } catch (err) {
      return fail(errText(err));
    }
  },
);

// --- tax and budget -------------------------------------------------------

interface TaxOverrides {
  businessExpensesUsd?: number | undefined;
  retirementUsd?: number | undefined;
  otherIncomeUsd?: number | undefined;
  filingStatus?: FilingStatus | undefined;
  resident?: boolean | undefined;
  philadelphiaLowIncome?: boolean | undefined;
}

/** Merge per-call overrides onto the configured tax profile (cents in, cents out). */
function taxProfileFrom(over: TaxOverrides): TaxProfile {
  const base = cfg.tax;
  return {
    filingStatus: over.filingStatus ?? base.filingStatus,
    resident: over.resident ?? base.resident,
    businessExpensesCents:
      over.businessExpensesUsd !== undefined ? Math.round(over.businessExpensesUsd * 100) : base.businessExpensesCents,
    retirementCents:
      over.retirementUsd !== undefined ? Math.round(over.retirementUsd * 100) : base.retirementCents,
    otherIncomeCents:
      over.otherIncomeUsd !== undefined ? Math.round(over.otherIncomeUsd * 100) : base.otherIncomeCents,
    philadelphiaLowIncome: over.philadelphiaLowIncome ?? base.philadelphiaLowIncome,
  };
}

type SheetRows = Awaited<ReturnType<typeof readTab>>['rows'];

/**
 * Our billed amount in cents for each month of the current year so far, read
 * once from every top-level tab. Reading each tab once (rather than once per
 * month) keeps a year-to-date annualisation to N reads, not 12N.
 */
async function ourEarnedByMonth(sheetId: string): Promise<Map<string, number>> {
  const person = cfg.person;
  const tabs: { key: string; label: string; rows: SheetRows }[] = [];
  for (const p of topLevelProjects(cfg.projects)) {
    const { rows } = await readTab(sheetId, p.sheetTab);
    tabs.push({ key: p.key, label: p.sheetTab, rows });
  }

  const now = new Date();
  const out = new Map<string, number>();
  for (let m = 0; m <= now.getMonth(); m++) {
    const month = `${now.getFullYear()}-${String(m + 1).padStart(2, '0')}`;
    const inputs = tabs.map((t) => ({ key: t.key, label: t.label, rows: rowsInMonth(t.rows, month).rows }));
    const inv = computeInvoice({ month, rateUsdPerHour: cfg.rateUsdPerHour, person, projects: inputs });
    out.set(month, inv.oursAmountCents);
  }
  return out;
}

server.registerTool(
  'tax_estimate',
  {
    title: 'Estimate self-employment tax',
    description:
      'Estimate federal + Pennsylvania + Philadelphia tax on self-employed (1099) income, and what is left after it. Pure arithmetic over the configured tax facts and the rates published for tax year 2026 — an estimate, not tax advice (it ignores credits and estimated payments). Defaults the gross to this year\'s sheet earnings, annualized.',
    inputSchema: {
      annualIncomeUsd: z
        .number()
        .nonnegative()
        .optional()
        .describe('Gross annual invoiced income in dollars. Defaults to this year\'s sheet earnings, annualized.'),
      businessExpensesUsd: z.number().nonnegative().optional().describe('Schedule C deductible expenses.'),
      retirementUsd: z.number().nonnegative().optional().describe('Pre-tax retirement contributions.'),
      otherIncomeUsd: z.number().nonnegative().optional().describe('Other taxable income (interest, W-2, …).'),
      filingStatus: z
        .enum(['single', 'married-joint', 'married-separate', 'head-of-household'])
        .optional(),
      resident: z.boolean().optional().describe('Philadelphia resident. Defaults to the configured value.'),
      philadelphiaLowIncome: z.boolean().optional().describe('Use Philadelphia\'s reduced 1.5% NPT rate.'),
    },
  },
  async (args) => {
    try {
      let grossCents: number;
      let derived = '';
      if (args.annualIncomeUsd !== undefined) {
        grossCents = Math.round(args.annualIncomeUsd * 100);
      } else {
        let sheetId: string;
        try {
          ({ sheetId } = requirePushConfig(cfg));
        } catch (err) {
          return fail(`no annualIncomeUsd given, and the sheet is unavailable to derive one: ${errText(err)}`);
        }
        const byMonth = await ourEarnedByMonth(sheetId);
        const monthsElapsed = Math.max(1, byMonth.size);
        const ytd = [...byMonth.values()].reduce((s, v) => s + v, 0);
        grossCents = Math.round((ytd / monthsElapsed) * 12);
        derived = ` (annualized from ${formatUsd(ytd)} over ${monthsElapsed} month(s) of sheet earnings)`;
      }

      const t = estimateTax(grossCents, taxProfileFrom(args));
      const lines = [
        `estimated self-employment tax${derived}`,
        `  gross invoiced          ${usd(t.grossCents, 12)}`,
        `  business expenses      ${usd(-t.businessExpensesCents, 12)}`,
        `  net profit              ${usd(t.netProfitCents, 12)}`,
        `  self-employment tax    ${usd(-t.seTaxCents, 12)}   (15.3% × 92.35% of net profit; ½ = ${formatUsd(t.deductedSeHalfCents)} deductible federally)`,
        `  federal income tax     ${usd(-t.federalIncomeTaxCents, 12)}   (taxable ${formatUsd(t.federalTaxableCents)}, ${(t.marginalRate * 100).toFixed(0)}% marginal)`,
        `  Pennsylvania (3.07%)   ${usd(-t.stateTaxCents, 12)}`,
        `  Philadelphia NPT       ${usd(-t.cityTaxCents, 12)}`,
        '  ─────',
        `  total tax              ${usd(-t.totalTaxCents, 12)}   (${(t.effectiveRate * 100).toFixed(1)}% effective)`,
        `  net after tax           ${usd(t.netAfterTaxCents, 12)}`,
        '',
        'notes:',
        ...t.assumptions.map((a) => `  - ${a}`),
      ];
      return text(lines.join('\n'));
    } catch (err) {
      return fail(errText(err));
    }
  },
);

server.registerTool(
  'budget_summary',
  {
    title: 'Earned vs spent, after taxes',
    description:
      "This month's earned income (from the sheet, at the flat rate), the estimated tax set-aside, and what money-map says was actually spent — the surplus or shortfall in one view. Earned is annualized to estimate the tax; spending is money-map's outflow for the month. Read-only.",
    inputSchema: {
      month: z.string().optional().describe('YYYY-MM. Defaults to the current month.'),
      incomeUsd: z
        .number()
        .nonnegative()
        .optional()
        .describe("Override the month's earned income (dollars) instead of reading the sheet."),
      businessExpensesUsd: z.number().nonnegative().optional(),
      retirementUsd: z.number().nonnegative().optional(),
      otherIncomeUsd: z.number().nonnegative().optional(),
      filingStatus: z.enum(['single', 'married-joint', 'married-separate', 'head-of-household']).optional(),
      resident: z.boolean().optional(),
      philadelphiaLowIncome: z.boolean().optional(),
    },
  },
  async (args) => {
    const month = args.month ?? localDayKey(new Date()).slice(0, 7);
    if (!MONTH_RE.test(month)) return fail(`${month} is not a YYYY-MM month`);

    const notes: string[] = [];
    let monthEarned: number | null = null;
    let annualGross: number | null = null;

    if (args.incomeUsd !== undefined) {
      monthEarned = Math.round(args.incomeUsd * 100);
      annualGross = monthEarned * 12;
      notes.push('earned taken from incomeUsd and annualized ×12');
    } else {
      try {
        const { sheetId } = requirePushConfig(cfg);
        const byMonth = await ourEarnedByMonth(sheetId);
        monthEarned = byMonth.get(month) ?? 0;
        const monthsElapsed = Math.max(1, byMonth.size);
        const ytd = [...byMonth.values()].reduce((s, v) => s + v, 0);
        annualGross = Math.round((ytd / monthsElapsed) * 12);
      } catch (err) {
        notes.push(`sheet unavailable, showing spending only (${errText(err)})`);
      }
    }

    const conn = moneyMapConn();
    let spent: number | null = null;
    let recurringMonthly: number | null = null;
    if (conn) {
      try {
        const row = (await monthSummary(conn)).find((r) => r.month === month);
        if (row) spent = row.outflowCents;
        else notes.push(`money-map has no data for ${month}`);
        recurringMonthly = (await listRecurring(conn)).monthlyCents;
      } catch (err) {
        notes.push(`money-map unavailable (${errText(err)})`);
      }
    } else {
      notes.push(MONEY_MAP_NOT_CONFIGURED);
    }

    let monthlyTax: number | null = null;
    if (monthEarned !== null && annualGross !== null && annualGross > 0) {
      const t = estimateTax(annualGross, taxProfileFrom(args));
      monthlyTax = Math.round((t.totalTaxCents * monthEarned) / annualGross);
    }

    const lines = [`${month} — earned vs spent`];
    if (monthEarned !== null) lines.push(`  earned (hours, sheet)   ${usd(monthEarned, 12)}`);
    if (monthlyTax !== null) {
      const effPct = monthEarned !== null && monthEarned > 0 ? ((monthlyTax / monthEarned) * 100).toFixed(1) : '0.0';
      lines.push(`  est. tax set-aside     ${usd(-monthlyTax, 12)}   (${effPct}% effective)`);
    }
    if (monthEarned !== null) lines.push(`  net take-home           ${usd(monthEarned - (monthlyTax ?? 0), 12)}`);
    if (spent !== null) lines.push(`  spent (money-map)      ${usd(-spent, 12)}`);
    if (monthEarned !== null && spent !== null) {
      lines.push('  ─────', `  surplus                 ${usd(monthEarned - (monthlyTax ?? 0) - spent, 12)}`);
    }
    if (recurringMonthly !== null) {
      lines.push('', `fixed commitments ~${formatUsd(recurringMonthly)}/mo (already inside spent)`);
    }
    if (notes.length) lines.push('', ...notes.map((n) => `note: ${n}`));
    return text(lines.join('\n'));
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
