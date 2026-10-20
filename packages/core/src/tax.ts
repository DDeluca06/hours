// ---------------------------------------------------------------------------
// Self-employment tax estimator.
//
// A deliberately simple, well-documented model — not tax software. It answers
// the budgeting question "of the money I invoice, how much is actually mine
// after the tax set-aside?" for a sole proprietor in Philadelphia, PA, and it
// is honest about what it leaves out (see `assumptions` on every result).
//
// The chain, federal first:
//   net profit = gross − Schedule C expenses
//   SE tax     = 15.3% × (92.35% × net profit), Social Security capped
//   AGI        = net profit − ½ SE tax − retirement + other income
//   taxable    = AGI − standard deduction − QBI deduction
//   federal    = brackets(taxable) + SE tax
// Pennsylvania is a flat 3.07% on net profits (and PA does NOT allow the ½-SE
// deduction the IRS does, so its base is the full net profit). Philadelphia's
// Net Profits Tax is imposed on the same net profit at the resident rate.
//
// Cents throughout, like every other money path in this repo: a float dollar
// figure drifts a cent off by the time it reaches a person.
// ---------------------------------------------------------------------------

export type FilingStatus = 'single' | 'married-joint' | 'married-separate' | 'head-of-household';

/** One marginal bracket. `upToCents` is the inclusive top of the bracket; null is the last. */
export interface TaxBracket {
  upToCents: number | null;
  rate: number;
}

/** Every rate and threshold the estimator reads, for one tax year. */
export interface TaxYearParams {
  year: number;
  standardDeductionCents: Record<FilingStatus, number>;
  brackets: Record<FilingStatus, TaxBracket[]>;
  /** 12.4% Social Security + 2.9% Medicare, applied to 92.35% of net profit. */
  seTaxRate: number;
  seTaxableFraction: number;
  socialSecurityRate: number;
  socialSecurityWageBaseCents: number;
  medicareRate: number;
  /** PA flat personal income tax on net profits (and other classes). */
  stateRate: number;
  /** Philadelphia Net Profits Tax, resident. */
  cityResidentRate: number;
  /** Philadelphia Net Profits Tax, non-resident. */
  cityNonResidentRate: number;
  /** Philadelphia reduced NPT rate for lower-income filers. */
  cityLowIncomeRate: number;
  /** Apply the federal 20% qualified-business-income deduction. */
  qbiEnabled: boolean;
}

const SINGLE_2026: TaxBracket[] = [
  { upToCents: 1_240_000, rate: 0.1 },
  { upToCents: 5_040_000, rate: 0.12 },
  { upToCents: 10_570_000, rate: 0.22 },
  { upToCents: 20_177_500, rate: 0.24 },
  { upToCents: 25_622_500, rate: 0.32 },
  { upToCents: 64_060_000, rate: 0.35 },
  { upToCents: null, rate: 0.37 },
];

const MARRIED_JOINT_2026: TaxBracket[] = [
  { upToCents: 2_480_000, rate: 0.1 },
  { upToCents: 10_080_000, rate: 0.12 },
  { upToCents: 21_140_000, rate: 0.22 },
  { upToCents: 40_355_000, rate: 0.24 },
  { upToCents: 51_245_000, rate: 0.32 },
  { upToCents: 76_870_000, rate: 0.35 },
  { upToCents: null, rate: 0.37 },
];

const HEAD_OF_HOUSEHOLD_2026: TaxBracket[] = [
  { upToCents: 1_770_000, rate: 0.1 },
  { upToCents: 6_745_000, rate: 0.12 },
  { upToCents: 10_570_000, rate: 0.22 },
  { upToCents: 20_175_000, rate: 0.24 },
  { upToCents: 25_620_000, rate: 0.32 },
  { upToCents: 64_060_000, rate: 0.35 },
  { upToCents: null, rate: 0.37 },
];

/**
 * Tax year 2026 parameters.
 *
 * Sources: IRS Rev. Proc. 2025-32 (standard deduction $16,100 single, bracket
 * thresholds under the OBBBA); SSA 2026 COLA fact sheet (Social Security wage
 * base $184,500); PA Department of Revenue (personal income tax 3.07%);
 * City of Philadelphia tax-rate history (Net Profits Tax resident 3.735% for
 * TY2026, reduced 1.5% income-based rate for lower-income filers).
 */
export const TAX_YEAR_2026: TaxYearParams = {
  year: 2026,
  standardDeductionCents: {
    single: 1_610_000,
    'married-joint': 3_220_000,
    'married-separate': 1_610_000,
    'head-of-household': 2_415_000,
  },
  brackets: {
    single: SINGLE_2026,
    // Before 2018, MFS and single diverged; they have been the same since.
    'married-separate': SINGLE_2026,
    'married-joint': MARRIED_JOINT_2026,
    'head-of-household': HEAD_OF_HOUSEHOLD_2026,
  },
  seTaxRate: 0.153,
  seTaxableFraction: 0.9235,
  socialSecurityRate: 0.124,
  socialSecurityWageBaseCents: 18_450_000,
  medicareRate: 0.029,
  stateRate: 0.0307,
  cityResidentRate: 0.03735,
  cityNonResidentRate: 0.03425,
  cityLowIncomeRate: 0.015,
  qbiEnabled: true,
};

/** The taxpayer facts the estimator needs. Everything else is a rate table. */
export interface TaxProfile {
  filingStatus: FilingStatus;
  /** Philadelphia resident (else the non-resident NPT rate). */
  resident: boolean;
  /** Schedule C deductible business expenses, cents. */
  businessExpensesCents: number;
  /**
   * Pre-tax retirement contributions (SEP/Solo 401k/traditional IRA), cents.
   * Federal deduction only — PA does not recognise these for a self-employed
   * filer. The amount is treated as untaxed but also not counted as spendable
   * income in `netAfterTaxCents`.
   */
  retirementCents: number;
  /**
   * Other taxable income (interest, dividends, W-2 wages), cents. Added to the
   * federal and PA bases; never subject to self-employment tax. Philadelphia's
   * School Income Tax on unearned income is not modelled.
   */
  otherIncomeCents: number;
  /** Use Philadelphia's reduced 1.5% NPT rate instead of the standard rate. */
  philadelphiaLowIncome: boolean;
}

export const DEFAULT_TAX_PROFILE: TaxProfile = {
  filingStatus: 'single',
  resident: true,
  businessExpensesCents: 0,
  retirementCents: 0,
  otherIncomeCents: 0,
  philadelphiaLowIncome: false,
};

export interface TaxBreakdown {
  grossCents: number;
  businessExpensesCents: number;
  netProfitCents: number;
  seTaxCents: number;
  deductedSeHalfCents: number;
  qbiDeductionCents: number;
  federalTaxableCents: number;
  federalIncomeTaxCents: number;
  /** Federal income tax + self-employment tax. */
  federalTotalCents: number;
  stateTaxCents: number;
  cityTaxCents: number;
  totalTaxCents: number;
  /** net profit + other income − total tax. */
  netAfterTaxCents: number;
  /** total tax ÷ (net profit + other income); 0 when that base is 0. */
  effectiveRate: number;
  /** Top federal bracket the taxable income reaches. */
  marginalRate: number;
  /** Human-readable simplifications baked into this result. */
  assumptions: string[];
}

function taxFromBrackets(taxableCents: number, brackets: readonly TaxBracket[]): number {
  let tax = 0;
  let lower = 0;
  for (const b of brackets) {
    if (taxableCents <= lower) break;
    const upper = b.upToCents ?? Number.POSITIVE_INFINITY;
    tax += (Math.min(taxableCents, upper) - lower) * b.rate;
    lower = upper;
  }
  return Math.round(tax);
}

function marginalRateFor(taxableCents: number, brackets: readonly TaxBracket[]): number {
  for (const b of brackets) {
    if (b.upToCents === null || taxableCents <= b.upToCents) return b.rate;
  }
  return 0;
}

/**
 * Estimate a self-employed filer's tax on `grossSelfEmploymentCents` of
 * invoiced income. Pure: no I/O, no clock. `params` defaults to TY2026.
 */
export function estimateTax(
  grossSelfEmploymentCents: number,
  profile: Partial<TaxProfile> = {},
  params: TaxYearParams = TAX_YEAR_2026,
): TaxBreakdown {
  const p: TaxProfile = { ...DEFAULT_TAX_PROFILE, ...profile };

  const gross = Math.max(0, Math.trunc(grossSelfEmploymentCents));
  const expenses = Math.max(0, Math.trunc(p.businessExpensesCents));
  const netProfit = Math.max(0, gross - expenses);
  const otherIncome = Math.max(0, Math.trunc(p.otherIncomeCents));
  const retirement = Math.max(0, Math.trunc(p.retirementCents));
  const brackets = params.brackets[p.filingStatus];

  // Self-employment tax: 92.35% of net profit, Social Security capped.
  const seBase = netProfit * params.seTaxableFraction;
  const ssTaxable = Math.min(seBase, params.socialSecurityWageBaseCents);
  const seTaxCents = Math.round(ssTaxable * params.socialSecurityRate + seBase * params.medicareRate);
  const deductedSeHalfCents = Math.round(seTaxCents / 2);

  // Federal income tax.
  const agi = Math.max(0, netProfit - deductedSeHalfCents - retirement + otherIncome);
  const qbiDeductionCents = params.qbiEnabled
    ? Math.round(0.2 * Math.max(0, netProfit - deductedSeHalfCents))
    : 0;
  const federalTaxableCents = Math.max(
    0,
    agi - params.standardDeductionCents[p.filingStatus] - qbiDeductionCents,
  );
  const federalIncomeTaxCents = taxFromBrackets(federalTaxableCents, brackets);
  const federalTotalCents = federalIncomeTaxCents + seTaxCents;

  // State and city. PA taxes net profits at the flat rate (no ½-SE deduction)
  // plus other income; Philadelphia's NPT is on the net profit alone.
  const stateTaxCents = Math.round(params.stateRate * (netProfit + otherIncome));
  const cityRate = p.philadelphiaLowIncome
    ? params.cityLowIncomeRate
    : p.resident
      ? params.cityResidentRate
      : params.cityNonResidentRate;
  const cityTaxCents = Math.round(cityRate * netProfit);

  const totalTaxCents = federalTotalCents + stateTaxCents + cityTaxCents;
  const afterTaxBase = netProfit + otherIncome;
  const netAfterTaxCents = afterTaxBase - totalTaxCents;

  return {
    grossCents: gross,
    businessExpensesCents: expenses,
    netProfitCents: netProfit,
    seTaxCents,
    deductedSeHalfCents,
    qbiDeductionCents,
    federalTaxableCents,
    federalIncomeTaxCents,
    federalTotalCents,
    stateTaxCents,
    cityTaxCents,
    totalTaxCents,
    netAfterTaxCents,
    effectiveRate: afterTaxBase > 0 ? totalTaxCents / afterTaxBase : 0,
    marginalRate: marginalRateFor(federalTaxableCents, brackets),
    assumptions: [
      'Estimate only — not tax advice; it ignores credits (e.g. EITC), estimated payments, and withholding.',
      `Federal standard deduction (${p.filingStatus}, ${params.year}): $${(params.standardDeductionCents[p.filingStatus] / 100).toLocaleString('en-US')}; flat-rate PA tax ${(params.stateRate * 100).toFixed(2)}%.`,
      `Philadelphia Net Profits Tax at ${(cityRate * 100).toFixed(3)}% (${p.philadelphiaLowIncome ? 'reduced income-based' : p.resident ? 'resident' : 'non-resident'}).`,
      'Half of self-employment tax is deducted federally but not for PA.',
      params.qbiEnabled ? 'A 20% qualified-business-income deduction is applied; it phases out at higher income.' : 'QBI deduction not applied.',
      'Business expenses are taken as given (Schedule C) and not verified against transactions.',
    ],
  };
}
