import { describe, expect, it } from 'vitest';
import {
  analyzeTracker,
  buildReport,
  formatDate,
  formatTimestampET,
  formatUSD,
  multiplyHours,
  parseMatterNumber,
  reconcile,
  relativeFormula,
  REPORTS,
  toCents,
  toDecimalString,
  validateAdjustment,
  validateDecision,
  type ReportId,
  type SheetTab,
} from '../src/index.js';
import { $, allocation, arrangement, credit, invoice, ledger, payment, time } from './helpers.js';

describe('money', () => {
  it('parses exactly without floating point', () => {
    expect(toCents('0.10') + toCents('0.20')).toBe(toCents('0.30'));
    expect(toCents('$1,234.56')).toBe(123456n);
    expect(toCents('(12.50)')).toBe(-1250n);
    expect(toCents('-$5')).toBe(-500n);
    expect(toCents('12.5000')).toBe(1250n);
    expect(toCents(117.5)).toBe(11750n);
    expect(() => toCents('12.345')).toThrow();
    expect(() => toCents('abc')).toThrow();
  });
  it('formats', () => {
    expect(formatUSD(137500n)).toBe('$1,375.00');
    expect(formatUSD(-50000n)).toBe('-$500.00');
    expect(toDecimalString(-5n)).toBe('-0.05');
  });
  it('multiplies hours by rate with half-up rounding', () => {
    expect(multiplyHours('1.25', toCents('275.00'))).toBe(toCents('343.75'));
    expect(multiplyHours('0.1', toCents('333.33'))).toBe(toCents('33.33'));
    expect(multiplyHours('0.15', toCents('100.01'))).toBe(toCents('15.00'));
  });
  it('formats dates and Eastern Time', () => {
    expect(formatDate('2026-11-03')).toBe('11/03/2026');
    expect(formatTimestampET('2026-07-01T16:30:00Z')).toBe('07/01/2026 12:30 PM ET');
    expect(formatTimestampET('2026-12-01T16:30:00Z')).toBe('12/01/2026 11:30 AM ET');
  });
});

describe('classification', () => {
  it('flags EUR payments deposited to trust', () => {
    const m = ledger({ arrangement: arrangement('EARNED_UPON_RECEIPT', { earnedUponReceiptAmount: $('5500.00') }), payments: [payment('5500.00', { account: 'TRUST' })] });
    expect(m.classifications[0]!.status).toBe('NEEDS_REVIEW');
    expect(m.balances.earnedFees).toBe(0n);
    expect(m.balances.unclassifiedFunds).toBe($('5500.00'));
  });
  it('flags EUR payments exceeding the agreed fee', () => {
    const m = ledger({ arrangement: arrangement('EARNED_UPON_RECEIPT', { earnedUponReceiptAmount: $('5000.00') }), payments: [payment('3000.00', { account: 'OPERATING', date: '2026-09-01' }), payment('3000.00', { account: 'OPERATING', date: '2026-09-15' })] });
    expect(m.classifications.map((c) => c.status)).toEqual(['AUTO', 'NEEDS_REVIEW']);
    expect(m.balances.earnedFees).toBe($('3000.00'));
  });
  it('disables auto-classification for unverified arrangements', () => {
    const m = ledger({ arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { status: 'DRAFT', retainerAmount: $('5500.00') }), payments: [payment('5500.00')] });
    expect(m.classifications[0]!.status).toBe('NEEDS_REVIEW');
    expect(m.classifications[0]!.engine.suggested).toBe('INITIAL_RETAINER');
    expect(m.balances.trustBalance).toBe(0n);
  });
  it('applies human decisions with audit fields and recognises replenishments', () => {
    const p1 = payment('5500.00', { date: '2026-09-01', reference: 'x' });
    const p2 = payment('2000.00', { date: '2026-10-01' });
    const m = ledger({
      arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5000.00') }),
      payments: [p1, p2],
      decisions: [{ paymentId: p1.id, classification: 'INITIAL_RETAINER', status: 'CORRECTED', decidedBy: 'billing.manager', decidedAt: '2026-10-02T10:00:00Z', reason: 'Per engagement letter amendment' }],
    });
    expect(m.classifications.map((c) => c.classification)).toEqual(['INITIAL_RETAINER', 'RETAINER_REPLENISHMENT']);
    expect(m.balances.trustBalance).toBe($('7500.00'));
  });
  it('rejects decisions incompatible with the recorded account', () => {
    expect(validateDecision(payment('1.00', { account: 'OPERATING' }), 'INITIAL_RETAINER')).toMatch(/trust/);
    expect(validateDecision(payment('1.00', { account: 'TRUST' }), 'EARNED_UPON_RECEIPT')).toMatch(/trust/);
    expect(validateDecision(payment('1.00', { account: 'TRUST' }), 'INITIAL_RETAINER')).toBeNull();
  });
  it('classifies fully allocated operating payments as invoice payments', () => {
    const inv = invoice('800.00');
    const p = payment('800.00', { account: 'OPERATING' });
    const m = ledger({ arrangement: arrangement('HOURLY_NO_RETAINER'), payments: [p], invoices: [inv], allocations: [allocation('800.00', inv.id, { fundingAccount: 'OPERATING', paymentId: p.id })] });
    expect(m.classifications[0]!.classification).toBe('INVOICE_PAYMENT');
    expect(m.balances.arOutstanding).toBe(0n);
    expect(m.balances.earnedFees).toBe($('800.00'));
  });
  it('requires approved rules for hybrid arrangements', () => {
    const m = ledger({ arrangement: arrangement('HYBRID'), payments: [payment('1000.00')] });
    expect(m.classifications[0]!.engine.reasons[0]).toMatch(/rule configuration/);
    const ok = ledger({ arrangement: arrangement('HYBRID', { hybridRules: { retainerAmount: $('1000.00'), flatFeeAmount: $('500.00'), flatFeeEarnedOnReceipt: true, hourlyBilling: true } }), payments: [payment('1000.00'), payment('500.00', { account: 'OPERATING', date: '2026-09-02' })] });
    expect(ok.balances.trustBalance).toBe($('1000.00'));
    expect(ok.balances.earnedFees).toBe($('500.00'));
  });
});

describe('ledger', () => {
  it('handles refunds from trust and reversals of receipts exactly', () => {
    const r = payment('5000.00', { id: 'ret', reference: 'retainer' });
    const bounced = payment('1000.00', { id: 'b1', account: 'OPERATING', date: '2026-09-05' });
    const m = ledger({
      arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5000.00') }),
      payments: [r, bounced, payment('1000.00', { kind: 'REVERSAL', account: 'OPERATING', reversesPaymentId: 'b1', date: '2026-09-07' }), payment('750.00', { kind: 'REFUND', date: '2026-10-01' })],
      decisions: [{ paymentId: 'b1', classification: 'UNIDENTIFIED', status: 'APPROVED', decidedBy: 'x', decidedAt: '2026-09-06T00:00:00Z', reason: 'client credit' }],
    });
    expect(m.identityViolations).toEqual([]);
    expect(m.balances.cashReceived).toBe($('5000.00'));
    expect(m.balances.refunds).toBe($('750.00'));
    expect(m.balances.trustBalance).toBe($('4250.00'));
    expect(m.balances.unappliedFunds).toBe(0n);
  });
  it('applies credit notes against receivables without touching cash', () => {
    const inv = invoice('1000.00');
    const m = ledger({ arrangement: arrangement('HOURLY_NO_RETAINER'), invoices: [inv], creditNotes: [credit('200.00', { invoiceId: inv.id })] });
    expect(m.balances.arOutstanding).toBe($('800.00'));
    expect(m.balances.creditsApplied).toBe($('200.00'));
    expect(m.balances.cashReceived).toBe(0n);
    expect(m.invoices[0]!.status).toBe('Partially Paid');
  });
  it('ignores draft invoices as charges', () => {
    const m = ledger({ invoices: [invoice('999.00', { state: 'DRAFT' })] });
    expect(m.balances.invoiced).toBe(0n);
    expect(m.invoices[0]!.status).toBe('Draft');
  });
  it('does not post cross-matter allocations', () => {
    const p = payment('300.00', { account: 'OPERATING', matterId: 'm1' });
    const inv = invoice('300.00', { matterId: 'other' });
    const m = ledger({ arrangement: arrangement('HOURLY_NO_RETAINER'), payments: [p], invoices: [inv], allocations: [allocation('300.00', inv.id, { fundingAccount: 'OPERATING', paymentId: p.id })] });
    expect(m.crossMatterAllocations).toHaveLength(1);
    expect(reconcile({ matters: [m] }).some((d) => d.type === 'INCORRECT_MATTER_ASSOCIATION')).toBe(true);
  });
  it('validates adjustments against ledger identities', () => {
    expect(validateAdjustment({ earnedFees: $('100.00') })).not.toEqual([]);
    expect(validateAdjustment({ earnedFees: $('-100.00'), unappliedFunds: $('100.00') })).toEqual([]);
  });
  it('computes unbilled WIP only for hourly arrangements', () => {
    const m = ledger({ arrangement: arrangement('HOURLY_NO_RETAINER'), timeEntries: [time('250.00'), time('100.00', { billed: true }), time('50.00', { billable: false })] });
    expect(m.unbilledWip).toBe($('250.00'));
    expect(m.totalBillableTime).toBe($('350.00'));
  });
});

describe('reconciliation', () => {
  it('detects invoices not credited despite available retainer', () => {
    const inv = invoice('1000.00');
    const m = ledger({ arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5500.00') }), payments: [payment('5500.00')], invoices: [inv] });
    const d = reconcile({ matters: [m] }).find((x) => x.type === 'INVOICE_NOT_CREDITED')!;
    expect(d.correctionAction).toEqual({ kind: 'PROPOSE_TRUST_APPLICATION', amount: '1000.00', invoiceIds: [inv.id] });
    // Detection never changes balances.
    expect(m.balances.trustBalance).toBe($('5500.00'));
  });
  it('detects Clio balance mismatches, negative trust and duplicate applications', () => {
    const inv = invoice('1000.00', { clioBalance: $('0.00') });
    const m = ledger({
      arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('500.00') }),
      payments: [payment('500.00')],
      invoices: [inv],
      allocations: [allocation('400.00', inv.id, { id: 'a1' }), allocation('400.00', inv.id, { id: 'a2' })],
    });
    const types = reconcile({ matters: [m] }).map((d) => d.type);
    expect(types).toContain('INCORRECT_OUTSTANDING_BALANCE');
    expect(types).toContain('NEGATIVE_BALANCE');
    expect(types).toContain('CREDIT_APPLIED_MORE_THAN_ONCE');
  });
  it('lists unpaid Clio invoices missing from the tracker', () => {
    const m = ledger({ arrangement: arrangement('HOURLY_NO_RETAINER'), invoices: [invoice('100.00')] });
    expect(reconcile({ matters: [m], trackerRows: [] }).map((d) => d.type)).toContain('INVOICE_MISSING_FROM_TRACKER');
  });
});

describe('tracker audit', () => {
  const cell = (v: string | number | null, f?: string, t?: 's' | 'n') => ({ v, f, t });
  const tabs: SheetTab[] = [
    {
      name: 'Earned Upon Receipt',
      rows: [
        ['Client Name', 'Matter', 'Fee Type', 'Initial Retainer', 'Running Bill', "What's Left", 'Amount Paid', 'Outstanding Balance', 'Paid / Unpaid'].map((h) => cell(h)),
        [cell('Sample A'), cell('01157-Sample – Sale of property'), cell('Earned Upon Receipt'), cell(5500, undefined, 'n'), cell(4125, undefined, 'n'), cell(1375, '=D2-E2', 'n'), cell(null), cell(1375, '=F2', 'n'), cell('Paid')],
        [cell('Sample B'), cell('00793-Sample – Buyer rep'), cell('Earned Upon Receipt'), cell(12017.5, undefined, 'n'), cell(12017.5, undefined, 'n'), cell(12017.5, '=E3', 'n'), cell(12017.5, undefined, 'n'), cell(null), cell('Paid')],
        [cell('Sample C'), cell('01200-Sample – Lease'), cell('Flat Fee'), cell(null), cell(500, undefined, 'n'), cell('500', undefined, 's'), cell(0, undefined, 'n'), cell(null), cell('Unpaid')],
      ],
    },
    { name: 'PAID', rows: [['', 'Client Name', 'Matter', 'Payment', 'Payment Date'].map((h) => cell(h)), [cell(''), cell('Sample D'), cell('01200-Sample – Lease'), cell(0, undefined, 'n'), cell('10/6/2026')]] },
    { name: 'Unpaid', rows: [['Client Name', 'Matter'].map((h) => cell(h)), [cell('Sample C'), cell('01200-Sample – Lease')]] },
    { name: 'Jo', rows: [[cell('People Who Owe Us Money')]] },
  ];
  const a = analyzeTracker(tabs);
  const codes = a.issues.map((i) => i.code);
  it('maps rows with source references and original values', () => {
    const r = a.rows.find((x) => x.matterNumber === '01157')!;
    expect(r.ref).toBe('Earned Upon Receipt!2');
    expect(r.money.remaining).toBe($('1375.00'));
    expect(r.original['Initial Retainer']!.v).toBe(5500);
    expect(a.tabs.find((t) => t.name === 'Jo')!.role).toBe('WORKING');
  });
  it('flags data-quality issues', () => {
    expect(codes).toContain('EUR_REMAINDER_REPORTED');
    expect(codes).toContain('PAID_WITH_OUTSTANDING');
    expect(codes).toContain('INCONSISTENT_ROW');
    expect(codes).toContain('NUMBER_STORED_AS_TEXT');
    expect(codes).toContain('ZERO_PAYMENT_WITH_DATE');
    expect(codes).toContain('CONFLICTING_TABS');
    expect(codes).toContain('FORMULA_INCONSISTENT');
  });
  it('normalises formulas relative to their row', () => {
    expect(relativeFormula('=D2-E2', 2, 5)).toBe(relativeFormula('=D9-E9', 9, 5));
    expect(relativeFormula('=$D$2', 2, 5)).not.toBe(relativeFormula('=$D$2', 9, 5) + 'x');
  });
  it('parses matter numbers', () => {
    expect(parseMatterNumber('01157-McX – General Representation')).toBe('01157');
    expect(parseMatterNumber('Legal Consultation')).toBeNull();
  });
});

describe('reports', () => {
  it('builds every report with basis, period and reconciliation status', () => {
    const inv = invoice('4125.00');
    const m = ledger({ arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5500.00') }), payments: [payment('5500.00')], invoices: [inv], allocations: [allocation('4125.00', inv.id)] });
    for (const id of Object.keys(REPORTS) as ReportId[]) {
      const r = buildReport(id, { matters: [m], filter: { from: '2026-01-01', to: '2026-12-31' }, generatedAt: '2026-11-03T00:00:00Z', generatedBy: 't', discrepancies: [], sourceRecords: { CLIO: 4 } });
      expect(r.accountingBasis).toMatch(/cash basis/i);
      expect(r.period.label).toBe('01/01/2026 – 12/31/2026');
      expect(r.reconciliation.status).toBe('RECONCILED');
      expect(r.sections.length).toBeGreaterThan(0);
    }
  });
});

describe('hours', () => {
  it('parses hours exactly', async () => {
    const { hoursToHundredths, formatHours } = await import('../src/index.js');
    expect(formatHours(hoursToHundredths('1.5') + hoursToHundredths('0.25'))).toBe('1.75');
    expect(() => hoursToHundredths('1.257')).toThrow();
  });
});
