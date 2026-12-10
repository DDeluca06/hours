// ---------------------------------------------------------------------------
// Configuration.
//
// Two layers, in precedence order: environment (secrets, ids, the operator's
// name) and an optional `hours.config.json` in the repo root (project registry,
// workday policy). Secrets never go in the JSON file; project definitions never
// go in the environment. Nothing here throws on load — a missing credential
// only matters when you actually push, and `hours log` must work offline.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MAX_SPAN_MIN,
  DEFAULT_PROJECTS,
  DEFAULT_RATE_USD_PER_HOUR,
  DEFAULT_TAX_PROFILE,
  DEFAULT_WORKDAY,
  type FilingStatus,
  type ProjectDef,
  type TaxProfile,
  type WorkdayPolicy,
} from '@hours/core';

/** OAuth client for the user-consent path (recommended over a service account). */
export interface OAuthSpec {
  clientId: string;
  clientSecret: string;
  /** Where the refresh token lives, e.g. ~/.config/hours/credentials.json. */
  tokenPath: string;
}

/**
 * Read-only OpenProject connection for the task-hours cache.
 *
 * `url` and `apiKey` come from the environment only (secrets stay out of
 * hours.config.json, same rule as the Google credentials); `projects` is the
 * only file-backed part — it maps an hours project key to an OpenProject
 * project identifier. A missing url/apiKey is fine on load: nothing here
 * throws, the connector just cannot sync until the env is filled in.
 */
export interface OpenProjectConfig {
  /** Base URL of the instance, e.g. https://projects.example.com. Env only. */
  url: string | undefined;
  /** API key used as Basic auth (`apikey:<key>`). Env only. */
  apiKey: string | undefined;
  /** Hours project key → OpenProject project identifier, e.g. { "north10": "north10-ai" }. */
  projects: Record<string, string> | undefined;
}

/**
 * Read-only money-map finances connection.
 *
 * money-map is a self-hosted SimpleFIN dashboard; its HTTP API is GET-only and
 * guarded by one Basic-auth account. All three fields are env-only for the same
 * reason the Google credentials are — the password is a secret and never
 * belongs in hours.config.json. A missing url/user/password is fine on load:
 * nothing here throws, the finance tools just cannot reach it.
 */
export interface MoneyMapConfig {
  url: string | undefined;
  user: string | undefined;
  password: string | undefined;
}

/**
 * Which agent harnesses and editors the sweep reads.
 *
 * All on by default, and a missing source is silently empty rather than an
 * error — the same machine may have three of these installed or one, and the
 * collector must not care. Turning one off is for when a harness is shared with
 * someone else's work, or when you want a day's timesheet to rest on commits
 * alone.
 */
export interface HarnessConfig {
  /** Claude Code transcripts under ~/.claude/projects. */
  claudeCode: boolean;
  /** OpenCode message storage under ~/.local/share/opencode. */
  openCode: boolean;
  /** Completed Codex and Antigravity runs from the T3 ledger. */
  t3: boolean;
  t3IncludeSubagents: boolean;
  t3StateDb: string | undefined;
  /** VS Code-family local history (VSCodium, Cursor, …). */
  editors: boolean;
  /** WakaTime heartbeats from a self-hosted Wakapi server. Needs env creds to do anything. */
  wakapi: boolean;
  /** GitHub PRs (opened, merged, reviewed) via the `gh` CLI. Needs gh authenticated. */
  githubPrs: boolean;
  /** OpenProject work-package activity as evidence of work that left no commit. */
  openProjectActivity: boolean;
  /** Cap on one turn's measured span, so a parked tool call can't bill lunch. */
  maxSpanMin: number;
  /** Rewrite a foreign home directory in OpenCode paths onto this machine's. */
  remapOpenCodeHome: boolean;
  /** Override the editor history roots. Undefined means probe the known ones. */
  editorHistoryRoots: string[] | undefined;
}

/** Who a generated invoice PDF is billed to. Nothing here is a secret. */
export interface InvoiceBillingContact {
  name: string;
  addressLines: string[];
  phone: string | undefined;
}

/** Where `generate_invoice` writes PDFs, and who they're billed to by default. */
export interface InvoicingConfig {
  billedTo: InvoiceBillingContact | undefined;
  /** Absolute directory. Defaults to `<repo>/invoices`, which is gitignored. */
  outputDir: string;
}

export interface HoursConfig {
  /** Name written into the sheet's Person column. */
  person: string;
  /** Spreadsheet id of the shared Hours sheet. */
  sheetId: string | undefined;
  /** Base64 service-account JSON, same convention as the LP repo. */
  serviceAccountJson: string | undefined;
  /** OAuth client for the user-consent path. Takes precedence over the service account. */
  googleOAuth: OAuthSpec | undefined;
  /** Read-only OpenProject connection for the task-hours cache. */
  openproject: OpenProjectConfig;
  /** Read-only money-map finances connection (balances, spending, recurring). Env only. */
  moneyMap: MoneyMapConfig;
  /**
   * Taxpayer facts for the earned-vs-spent budget estimator. File-backed (it is
   * not a secret), with a few env overrides. Cents, like every money value here.
   */
  tax: TaxProfile;
  /** Read-only Wakapi connection for heartbeat collection. Env only. */
  wakapi: { url: string | undefined; apiKey: string | undefined };
  projects: ProjectDef[];
  workday: WorkdayPolicy;
  harnesses: HarnessConfig;
  /**
   * Directories scanned for git repos that no project claims (the deeper
   * sweep's third leg). Empty means discovery is off — the default, since a
   * root like ~/Projects would otherwise sweep every personal repo.
   */
  watchRoots: string[];
  /** SQLite file backing the local store. */
  databaseUrl: string;
  /** Keep inferred work that fell outside the 9–3 window. */
  allowOutsideWorkday: boolean;
  /**
   * Refuse to push an entry with no work package when its project is mapped to
   * OpenProject. Off by default: the push only warns, because a refusal with no
   * way to attach a task afterwards (pushed entries are immutable) strands time.
   */
  requireTaskForPush: boolean;
  /**
   * Flat billing rate in dollars per hour, used by the invoice report only.
   * Not a secret and not per-project — both engagements bill the same.
   */
  rateUsdPerHour: number;
  invoicing: InvoicingConfig;
}

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

interface FileConfig {
  person?: string;
  projects?: ProjectDef[];
  workday?: Partial<WorkdayPolicy>;
  harnesses?: Partial<HarnessConfig>;
  /** Directories scanned for git repos no project claims. */
  watchRoots?: string[];
  allowOutsideWorkday?: boolean;
  requireTaskForPush?: boolean;
  rateUsdPerHour?: number;
  /**
   * Only `projects` belongs here. `url`/`apiKey` are env-only — a secret in
   * the JSON file is ignored, not read (same rule as the Google credentials).
   */
  openproject?: { projects?: Record<string, string> };
  /**
   * Taxpayer facts, in dollars (the unit a person states them in). Only the
   * `tax` block belongs here — no secrets, same rule as OpenProject's block.
   */
  tax?: {
    filingStatus?: FilingStatus;
    resident?: boolean;
    businessExpensesUsd?: number;
    retirementUsd?: number;
    otherIncomeUsd?: number;
    philadelphiaLowIncome?: boolean;
  };
  invoicing?: {
    billedTo?: { name?: string; addressLines?: string[]; phone?: string };
    outputDir?: string;
  };
}

function readFileConfig(): FileConfig {
  // HOURS_CONFIG_FILE points the loader at one exact file instead of the repo
  // root's. Tests use it so they never have to overwrite the operator's real
  // project registry, and it also lets a second checkout run against its own.
  const override = process.env['HOURS_CONFIG_FILE'];
  const candidates = override
    ? [override]
    : ['hours.config.json', 'hours.config.local.json'].map((n) => resolve(REPO_ROOT, n));

  for (const path of candidates) {
    try {
      const raw = readFileSync(path, 'utf-8');
      return JSON.parse(raw) as FileConfig;
    } catch {
      // Absent or unreadable is the normal case — defaults are usable.
    }
  }
  return {};
}

/**
 * A source toggle: env wins over the file, and only `0`/`false` turns one off.
 *
 * Opt-out rather than opt-in, and deliberately: a harness that quietly collects
 * nothing produces a timesheet that looks complete and is not, which is the one
 * failure mode worth designing against here.
 */
function toggle(envValue: string | undefined, fileValue: boolean | undefined): boolean {
  if (envValue !== undefined && envValue !== '') return envValue !== '0' && envValue !== 'false';
  return fileValue ?? true;
}

function resolveHarnesses(
  file: Partial<HarnessConfig> | undefined,
  env: NodeJS.ProcessEnv,
): HarnessConfig {
  const spanRaw = Number(env['HOURS_MAX_SPAN_MIN'] ?? file?.maxSpanMin ?? DEFAULT_MAX_SPAN_MIN);
  return {
    claudeCode: toggle(env['HOURS_HARNESS_CLAUDE'], file?.claudeCode),
    openCode: toggle(env['HOURS_HARNESS_OPENCODE'], file?.openCode),
    t3: toggle(env['HOURS_HARNESS_T3'], file?.t3),
    t3IncludeSubagents: boolEnv(env['HOURS_T3_SUBAGENTS'], file?.t3IncludeSubagents ?? false),
    t3StateDb: env['HOURS_T3_STATE_DB'] || file?.t3StateDb,
    editors: toggle(env['HOURS_HARNESS_EDITORS'], file?.editors),
    wakapi: toggle(env['HOURS_HARNESS_WAKAPI'], file?.wakapi),
    githubPrs: toggle(env['HOURS_HARNESS_GITHUB_PRS'], file?.githubPrs),
    openProjectActivity: toggle(
      env['HOURS_HARNESS_OPENPROJECT_ACTIVITY'],
      file?.openProjectActivity,
    ),
    // A garbled override falls back rather than throwing: nothing in this loader
    // throws, and an unbounded span is worse than the default one.
    maxSpanMin: Number.isFinite(spanRaw) && spanRaw > 0 ? spanRaw : DEFAULT_MAX_SPAN_MIN,
    remapOpenCodeHome: toggle(env['HOURS_OPENCODE_REMAP_HOME'], file?.remapOpenCodeHome),
    editorHistoryRoots: file?.editorHistoryRoots,
  };
}

function resolveWatchRoots(envValue: string | undefined, fileValue: string[] | undefined): string[] {
  // Colon-separated in the env (PATH-style); the file takes a JSON array.
  if (envValue !== undefined && envValue !== '') {
    return envValue
      .split(':')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return fileValue ?? [];
}

function resolveRate(envValue: string | undefined, fileValue: number | undefined): number {
  const raw = Number(envValue ?? fileValue ?? DEFAULT_RATE_USD_PER_HOUR);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RATE_USD_PER_HOUR;
}

const FILING_STATUSES: readonly FilingStatus[] = [
  'single',
  'married-joint',
  'married-separate',
  'head-of-household',
];

/** Dollars (as a person states them) → integer cents; blank/negative/NaN → undefined. */
function usdToCents(v: string | number | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : undefined;
}

/** An explicit "0"/"false" env turns a boolean off; blank means unset. */
function boolEnv(envValue: string | undefined, fallback: boolean): boolean {
  if (envValue === undefined || envValue === '') return fallback;
  return envValue !== '0' && envValue !== 'false';
}

/**
 * Resolve the taxpayer facts. Env wins over the file, like every other toggle
 * here; a garbled filing status or negative dollar figure falls back rather
 * than throwing, so a typo in hours.config.json cannot take down `hours log`.
 */
function resolveTax(
  file: FileConfig['tax'],
  env: NodeJS.ProcessEnv,
): TaxProfile {
  const rawFiling = env['HOURS_TAX_FILING_STATUS'] ?? file?.filingStatus;
  const filingStatus =
    rawFiling !== undefined && (FILING_STATUSES as readonly string[]).includes(rawFiling)
      ? (rawFiling as FilingStatus)
      : DEFAULT_TAX_PROFILE.filingStatus;
  return {
    filingStatus,
    resident: boolEnv(env['HOURS_TAX_RESIDENT'], file?.resident ?? DEFAULT_TAX_PROFILE.resident),
    businessExpensesCents:
      usdToCents(env['HOURS_TAX_EXPENSES'] ?? file?.businessExpensesUsd) ??
      DEFAULT_TAX_PROFILE.businessExpensesCents,
    retirementCents:
      usdToCents(env['HOURS_TAX_RETIREMENT'] ?? file?.retirementUsd) ??
      DEFAULT_TAX_PROFILE.retirementCents,
    otherIncomeCents:
      usdToCents(env['HOURS_TAX_OTHER_INCOME'] ?? file?.otherIncomeUsd) ??
      DEFAULT_TAX_PROFILE.otherIncomeCents,
    philadelphiaLowIncome: boolEnv(
      env['HOURS_TAX_PHILLY_LOW_INCOME'],
      file?.philadelphiaLowIncome ?? DEFAULT_TAX_PROFILE.philadelphiaLowIncome,
    ),
  };
}

let cached: HoursConfig | null = null;

function defaultTokenPath(): string {
  return join(homedir(), '.config', 'hours', 'credentials.json');
}

export function loadConfig(): HoursConfig {
  if (cached) return cached;
  const file = readFileConfig();
  const env = process.env;

  const clientId = env['GOOGLE_OAUTH_CLIENT_ID'];
  const clientSecret = env['GOOGLE_OAUTH_CLIENT_SECRET'];

  cached = {
    person: env['HOURS_PERSON'] ?? file.person ?? '',
    sheetId: env['HOURS_SHEET_ID'] ?? env['GOOGLE_SHEETS_HOURS_ID'],
    serviceAccountJson: env['GOOGLE_SERVICE_ACCOUNT_JSON'],
    googleOAuth:
      clientId && clientSecret
        ? {
            clientId,
            clientSecret,
            tokenPath: env['GOOGLE_OAUTH_TOKEN_PATH'] ?? defaultTokenPath(),
          }
        : undefined,
    openproject: {
      // Empty env values count as unset, same as DATABASE_URL: a copied
      // .env.example leaves these blank until the operator fills them in.
      url: env['OPENPROJECT_URL'] ? env['OPENPROJECT_URL'] : undefined,
      apiKey: env['OPENPROJECT_API_KEY'] ? env['OPENPROJECT_API_KEY'] : undefined,
      projects: file.openproject?.projects,
    },
    moneyMap: {
      // Empty env values count as unset, same as the OpenProject pair: a copied
      // .env.example leaves these blank until the operator fills them in.
      url: env['MONEY_MAP_URL'] ? env['MONEY_MAP_URL'] : undefined,
      user: env['MONEY_MAP_USER'] ? env['MONEY_MAP_USER'] : undefined,
      password: env['MONEY_MAP_PASSWORD'] ? env['MONEY_MAP_PASSWORD'] : undefined,
    },
    tax: resolveTax(file.tax, env),
    wakapi: {
      url: env['WAKAPI_URL'] ? env['WAKAPI_URL'] : undefined,
      apiKey: env['WAKAPI_API_KEY'] ? env['WAKAPI_API_KEY'] : undefined,
    },
    projects: file.projects ?? DEFAULT_PROJECTS,
    workday: { ...DEFAULT_WORKDAY, ...file.workday },
    harnesses: resolveHarnesses(file.harnesses, env),
    watchRoots: resolveWatchRoots(env['HOURS_WATCH_ROOTS'], file.watchRoots),
    databaseUrl: env['DATABASE_URL'] || `file:${resolve(REPO_ROOT, 'hours.db')}`,
    allowOutsideWorkday: env['HOURS_ALLOW_OUTSIDE'] === '1' || file.allowOutsideWorkday === true,
    requireTaskForPush: env['HOURS_REQUIRE_TASK'] === '1' || file.requireTaskForPush === true,
    // Falls back rather than throwing, like maxSpanMin above: a garbled rate
    // must not take down `hours log`, and a rate of 0 or NaN on an invoice is
    // worse than the documented default.
    rateUsdPerHour: resolveRate(env['HOURS_RATE_USD'], file.rateUsdPerHour),
    invoicing: {
      // A name is required to count as configured; a bare phone/address with no
      // name is not enough to build a "BILLED TO:" block from.
      billedTo: file.invoicing?.billedTo?.name
        ? {
            name: file.invoicing.billedTo.name,
            addressLines: file.invoicing.billedTo.addressLines ?? [],
            phone: file.invoicing.billedTo.phone,
          }
        : undefined,
      outputDir: file.invoicing?.outputDir
        ? resolve(REPO_ROOT, file.invoicing.outputDir)
        : resolve(REPO_ROOT, 'invoices'),
    },
  };
  return cached;
}

/** Reset the memoized config. Tests only. */
export function resetConfigCache(): void {
  cached = null;
}

/**
 * Assert the config has everything a push needs.
 *
 * Called only on the write path, so read-only and offline commands stay usable
 * on a machine with no credentials — which is the state this repo was built in.
 */
export type AuthSpec =
  | { kind: 'oauth'; clientId: string; clientSecret: string; tokenPath: string }
  | { kind: 'serviceAccount'; serviceAccountJson: string };

export function requirePushConfig(cfg: HoursConfig = loadConfig()): {
  sheetId: string;
  person: string;
  auth: AuthSpec;
} {
  const missing: string[] = [];
  if (!cfg.sheetId) missing.push('HOURS_SHEET_ID');
  if (!cfg.person) missing.push('HOURS_PERSON');
  // OAuth env vars alone don't authorize anything — a token must actually be on
  // disk. Otherwise a half-configured OAuth client would silently disable a
  // working service-account fallback (and blow up only at push time).
  const oauthUsable = cfg.googleOAuth !== undefined && existsSync(cfg.googleOAuth.tokenPath);
  if (!oauthUsable && !cfg.serviceAccountJson) {
    missing.push('GOOGLE_OAUTH_CLIENT_ID + GOOGLE_OAUTH_CLIENT_SECRET (recommended) or GOOGLE_SERVICE_ACCOUNT_JSON');
  }
  if (missing.length) {
    throw new Error(
      `cannot push: ${missing.join(', ')} not set. Copy .env.example to .env and fill them in.`,
    );
  }
  let auth: AuthSpec;
  if (oauthUsable && cfg.googleOAuth) {
    auth = {
      kind: 'oauth',
      clientId: cfg.googleOAuth.clientId,
      clientSecret: cfg.googleOAuth.clientSecret,
      tokenPath: cfg.googleOAuth.tokenPath,
    };
  } else {
    if (cfg.googleOAuth) {
      // OAuth is configured but un-authorized — surface it so the user knows
      // `pnpm sheets:auth` is still pending instead of silently switching.
      console.error(
        `GOOGLE_OAUTH_CLIENT_ID/SECRET are set but no token at ${cfg.googleOAuth.tokenPath} — ` +
          'falling back to the service account. Run `pnpm sheets:auth` to authorize OAuth.',
      );
    }
    auth = { kind: 'serviceAccount', serviceAccountJson: cfg.serviceAccountJson as string };
  }
  return {
    sheetId: cfg.sheetId as string,
    person: cfg.person,
    auth,
  };
}

/**
 * How `validateEntries` should treat an entry with no work package on this
 * project. Only projects mapped to OpenProject are held to it — an entry on a
 * project OpenProject never sees has no task to attach.
 */
export function taskPolicyFor(cfg: HoursConfig, projectKey: string): 'off' | 'warn' | 'error' {
  if (!cfg.openproject.projects?.[projectKey]) return 'off';
  return cfg.requireTaskForPush ? 'error' : 'warn';
}
