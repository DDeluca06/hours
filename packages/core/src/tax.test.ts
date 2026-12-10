import { describe, expect, it } from 'vitest';
import { DEFAULT_TAX_PROFILE, TAX_YEAR_2026, estimateTax } from './tax.js';

describe('estimateTax', () => {
  it('is zero on zero income', () => {
    const t = estimateTax(0);
    expect(t.totalTaxCents).toBe(0);
    expect(t.netAfterTaxCents).toBe(0);
    expect(t.effectiveRate).toBe(0);
  });

  it('bills SE tax, PA and Philadelphia even when federal income tax is zero', () => {
    // $10,000 gross, single, resident. Below the $16,100 standard deduction,
    // so federal income tax is 0 — but SE tax, PA (3.07%) and Philly NPT
    // (3.735%) all still apply. Hand-computed:
    //   SE base 923,500 → 114,514 (SS) + 26,781.5 (Medicare) = 141,296
    //   PA   0.0307 × 1,000,000 = 30,700
    //   NPT  0.03735 × 1,000,000 = 37,350
    const t = estimateTax(1_000_000);
    expect(t.netProfitCents).toBe(1_000_000);
    expect(t.seTaxCents).toBe(141_296);
    expect(t.federalIncomeTaxCents).toBe(0);
    expect(t.stateTaxCents).toBe(30_700);
    expect(t.cityTaxCents).toBe(37_350);
    expect(t.totalTaxCents).toBe(209_346);
    expect(t.netAfterTaxCents).toBe(790_654);
    expect(t.marginalRate).toBe(0.1);
  });

  it('reaches the 12% federal bracket at $80,000 and applies the QBI deduction', () => {
    // net 8,000,000; SE base 7,388,000 → 1,130,364; AGI 7,434,818;
    // QBI 1,486,964; taxable 4,337,854 → 124,000 + 12% × 3,097,854 = 495,742.
    const t = estimateTax(8_000_000);
    expect(t.seTaxCents).toBe(1_130_364);
    expect(t.federalTaxableCents).toBe(4_337_854);
    expect(t.federalIncomeTaxCents).toBe(495_742);
    expect(t.marginalRate).toBe(0.12);
    expect(t.totalTaxCents).toBe(2_170_506);
  });

  it('caps the Social Security portion at the 2026 wage base', () => {
    // $200,000: SE base 18,470,000, but only 18,450,000 is Socially taxable.
    const t = estimateTax(20_000_000);
    expect(t.seTaxCents).toBe(Math.round(18_450_000 * 0.124 + 18_470_000 * 0.029));
    expect(t.seTaxCents).toBe(2_823_430);
  });

  it('subtracts Schedule C expenses before computing every layer', () => {
    const t = estimateTax(2_000_000, { businessExpensesCents: 500_000 });
    expect(t.netProfitCents).toBe(1_500_000);
    expect(t.stateTaxCents).toBe(Math.round(0.0307 * 1_500_000));
    expect(t.cityTaxCents).toBe(Math.round(0.03735 * 1_500_000));
  });

  it('applies the reduced Philadelphia rate when flagged low-income', () => {
    const standard = estimateTax(1_500_000);
    const reduced = estimateTax(1_500_000, { philadelphiaLowIncome: true });
    expect(reduced.cityTaxCents).toBe(Math.round(0.015 * 1_500_000));
    expect(reduced.cityTaxCents).toBeLessThan(standard.cityTaxCents);
  });

  it('uses the non-resident rate when not a Philadelphia resident', () => {
    const resident = estimateTax(1_500_000);
    const nonResident = estimateTax(1_500_000, { resident: false });
    expect(nonResident.cityTaxCents).toBe(Math.round(0.03425 * 1_500_000));
    expect(nonResident.cityTaxCents).toBeLessThan(resident.cityTaxCents);
  });

  it('keeps the documented 15.3% split consistent', () => {
    expect(TAX_YEAR_2026.socialSecurityRate + TAX_YEAR_2026.medicareRate).toBeCloseTo(
      TAX_YEAR_2026.seTaxRate,
      10,
    );
  });

  it('defaults to a single Philadelphia resident with no expenses', () => {
    expect(DEFAULT_TAX_PROFILE).toMatchObject({
      filingStatus: 'single',
      resident: true,
      businessExpensesCents: 0,
      philadelphiaLowIncome: false,
    });
  });
});
