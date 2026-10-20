# money-map: earned vs spent, after taxes

`hours` already knows how much you *earn* — the shared sheet's billable hours priced at the
flat rate (`invoice_summary`, `generate_invoice`). `money-map` knows how much you *spend*.
This integration puts the two side by side, subtracts an estimated tax set-aside, and reports
the surplus or shortfall.

## What money-map is

A small self-hosted finances dashboard at `money.milisource.org`, fed by SimpleFIN. Its HTTP
API is **GET-only** — it answers `POST`/`OPTIONS` with `501` — and the whole site sits behind
one HTTP Basic-auth account. Every endpoint under `/api` speaks JSON with money as **integer
cents**.

| Endpoint | Returns |
|---|---|
| `GET /api/accounts` | Linked accounts with balances, availability and as-of instant |
| `GET /api/summary?by=month` | Income / expenses / reimbursements / net per month |
| `GET /api/summary?by=category[&month=YYYY-MM]` | The same, by category |
| `GET /api/recurring` | Detected subscriptions/bills with normalised monthly & yearly cost |
| `GET /api/transactions?limit=N[&month=YYYY-MM]` | Recent transactions, newest first |
| `GET /api/uncategorized?limit=N` | Grouped unclassified charges (the cleanup worklist) |

## Configure it

Env only, in `hours/.env` — the password is a secret and never belongs in `hours.config.json`:

```bash
MONEY_MAP_URL=https://money.milisource.org
MONEY_MAP_USER=mili
MONEY_MAP_PASSWORD=…
```

All three must be set for the finance tools to run; otherwise they return an explanatory
message rather than failing (the same posture the OpenProject tools take).

## The tools

Read-only, so none take a `confirm` gate:

| Tool | Backed by | What |
|---|---|---|
| `money_accounts` | `/api/accounts` | Balances, largest first, with a net total |
| `money_cashflow` | `/api/summary?by=month` | Income / expenses / reimbursements / net, month by month |
| `money_spending` | `/api/summary?by=category` | Where it went, by category, optionally one month |
| `money_recurring` | `/api/recurring` | Subscriptions and bills, monthly/yearly totals |
| `money_transactions` | `/api/transactions` | Recent transactions, optionally one month |
| `money_uncategorized` | `/api/uncategorized` | The uncategorized worklist |
| `tax_estimate` | local rate tables | Estimated federal + PA + Philadelphia tax on self-employment income |
| `budget_summary` | both | Earned vs spent for a month, after the estimated tax |

## The tax estimate

`packages/core/src/tax.ts` is a pure, tested model for a **sole proprietor (1099) in
Philadelphia, PA**. It is an estimate, not tax advice; every result carries its assumptions.

```
net profit = gross − Schedule C expenses
SE tax     = 15.3% × (92.35% × net profit)         Social Security capped at the wage base
AGI        = net profit − ½ SE tax − retirement + other income
taxable    = AGI − standard deduction − QBI deduction (20%)
federal    = brackets(taxable) + SE tax
PA         = 3.07% × net profit                    (PA does not allow the ½-SE deduction)
Philly NPT = rate × net profit                     resident, or the reduced income-based rate
```

Rates are the published **tax year 2026** figures: standard deduction $16,100 (single), the
seven federal brackets, the Social Security wage base $184,500, PA 3.07%, and Philadelphia's
Net Profits Tax 3.735% resident (3.425% non-resident, 1.5% reduced).

Taxpayer facts live in `hours.config.json` under `"tax"` (dollars), with a few env overrides:

```json
"tax": {
  "filingStatus": "single",
  "resident": true,
  "businessExpensesUsd": 0,
  "retirementUsd": 0,
  "otherIncomeUsd": 0,
  "philadelphiaLowIncome": false
}
```

**What it leaves out** (and says so in `assumptions`): credits such as the EITC, estimated
payments and withholding, the Philadelphia School Income Tax on unearned income, and a QBI
phase-out at higher income. Investment income is added to the federal and PA bases but is not
run through Philadelphia's School Income Tax.

## The budget view

`budget_summary month=YYYY-MM` reads the month's earned amount from the sheet (annualised for
the tax estimate, so the effective rate reflects your whole-year picture), estimates the
tax set-aside at that rate, and compares what's left against money-map's outflow for the same
month:

```
2026-09 — earned vs spent
  earned (hours, sheet)      $950.00
  est. tax set-aside        -$228.98   (24.1% effective)
  net take-home              $721.02
  spent (money-map)         -$612.34
  ─────
  surplus                    $108.68

fixed commitments ~$93.53/mo (already inside spent)
```

Recurring is shown for forward-looking context only — those charges are already inside the
month's outflow, so they are never subtracted a second time. When the sheet or money-map is
unreachable, the tool degrades: it reports the half it can see and says so in a `note:` line.
