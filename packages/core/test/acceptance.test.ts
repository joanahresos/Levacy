/**
 * Section 15 acceptance tests. Each test corresponds to the numbered scenario in the
 * project specification and must pass before any release.
 */
import { describe, expect, it } from 'vitest';
import {
  buildReport,
  computeMetrics,
  detectDuplicatePayments,
  drilldown,
  METRIC_KEYS,
  reconcile,
  sumBy,
  type MatterFinancials,
  type Payment,
} from '../src/index.js';
import { $, allocation, arrangement, invoice, ledger, matter, payment, time } from './helpers.js';

const noIdentityViolations = (m: MatterFinancials) => expect(m.identityViolations).toEqual([]);

describe('Acceptance tests', () => {
  it('Test 1: $5,500 advance retainer, $4,125 invoices fully covered by authorised retainer applications → $1,375 available, $0 due', () => {
    const inv = invoice('4125.00');
    const m = ledger({
      arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5500.00') }),
      payments: [payment('5500.00', { reference: 'Initial retainer' })],
      invoices: [inv],
      allocations: [allocation('4125.00', inv.id)],
    });
    noIdentityViolations(m);
    expect(m.availableRetainer).toBe($('1375.00'));
    expect(m.additionalAmountDue).toBe(0n);
    expect(m.balances.arOutstanding).toBe(0n);
    // The initial payment is counted once; satisfying the invoice does not count it again.
    expect(m.balances.cashReceived).toBe($('5500.00'));
    expect(m.balances.earnedFees).toBe($('4125.00'));
    expect(m.balances.retainerConsumed).toBe($('4125.00'));
    expect(m.invoices[0]!.status).toBe('Paid');
    // $1,375 is never reported as an outstanding invoice.
    expect(m.invoices.every((i) => i.balance === 0n)).toBe(true);
    expect(m.initialPayment).toBe($('5500.00'));
  });

  it('Test 2: $5,500 retainer, $6,000 invoiced, $5,500 applied → $0 available, $500 due', () => {
    const inv = invoice('6000.00');
    const m = ledger({
      arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5500.00') }),
      payments: [payment('5500.00')],
      invoices: [inv],
      allocations: [allocation('5500.00', inv.id)],
    });
    noIdentityViolations(m);
    expect(m.availableRetainer).toBe(0n);
    expect(m.additionalAmountDue).toBe($('500.00'));
    expect(m.invoices[0]!.status).toBe('Partially Paid');
    expect(m.invoices[0]!.balance).toBe($('500.00'));
    expect(m.balances.cashReceived).toBe($('5500.00'));
  });

  it('Test 3: $525 flat-fee invoice paid in full → $0 outstanding, no duplicate revenue', () => {
    const inv = invoice('525.00');
    const pay = payment('525.00', { account: 'OPERATING', reference: 'Flat fee consultation' });
    const m = ledger({
      arrangement: arrangement('FLAT_FEE', { flatFeeAmount: $('525.00') }),
      payments: [pay],
      invoices: [inv],
      allocations: [allocation('525.00', inv.id, { fundingAccount: 'OPERATING', paymentId: pay.id })],
    });
    noIdentityViolations(m);
    expect(m.balances.arOutstanding).toBe(0n);
    expect(m.balances.earnedFees).toBe($('525.00')); // once, not $1,050
    expect(m.balances.cashReceived).toBe($('525.00'));
    expect(m.balances.unappliedFunds).toBe(0n);
    expect(m.invoices[0]!.status).toBe('Paid');
  });

  it('Test 3b: flat fee earned on receipt with no invoice also earns once', () => {
    const m = ledger({
      arrangement: arrangement('FLAT_FEE', { flatFeeAmount: $('525.00'), flatFeeEarnedOnReceipt: true }),
      payments: [payment('525.00', { account: 'OPERATING' })],
    });
    expect(m.balances.earnedFees).toBe($('525.00'));
    expect(m.balances.arOutstanding).toBe(0n);
  });

  it('Test 4: $5,500 earned-upon-receipt with $4,125 time → no $1,375 refundable retainer, no second $4,125 receivable', () => {
    const m = ledger({
      arrangement: arrangement('EARNED_UPON_RECEIPT', { earnedUponReceiptAmount: $('5500.00') }),
      payments: [payment('5500.00', { account: 'OPERATING', reference: 'Earned upon receipt fee' })],
      timeEntries: [time('2000.00'), time('2125.00')],
    });
    noIdentityViolations(m);
    expect(m.availableRetainer).toBe(0n); // no refundable retainer
    expect(m.balances.trustBalance).toBe(0n);
    expect(m.balances.arOutstanding).toBe(0n); // no second receivable
    expect(m.additionalAmountDue).toBe(0n);
    expect(m.balances.earnedFees).toBe($('5500.00'));
    expect(m.unbilledWip).toBe(0n); // EUR time is not WIP
    expect(m.workUtilization).toMatchObject({ feeAmount: $('5500.00'), timeValue: $('4125.00'), scopeValueRemaining: $('1375.00') });
  });

  it('Test 5: an unclassifiable payment enters the review queue without changing balances improperly', () => {
    const baseInputs = {
      arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5500.00') }),
      payments: [payment('5500.00')] as Payment[],
    };
    const before = ledger(baseInputs);
    const mystery = payment('900.00', { account: 'UNKNOWN', reference: '' });
    const after = ledger({ ...baseInputs, payments: [...baseInputs.payments, mystery] });
    noIdentityViolations(after);
    const c = after.classifications.find((x) => x.paymentId === mystery.id)!;
    expect(c.status).toBe('NEEDS_REVIEW');
    expect(c.engine.reasons.join(' ')).toMatch(/account/i);
    expect(after.pendingReview).toBe(1);
    // Cash is recorded (it was received) but it is NOT retainer, earned, applied, or unapplied credit.
    expect(after.balances.cashReceived - before.balances.cashReceived).toBe($('900.00'));
    expect(after.balances.unclassifiedFunds).toBe($('900.00'));
    expect(after.balances.trustBalance).toBe(before.balances.trustBalance);
    expect(after.balances.earnedFees).toBe(before.balances.earnedFees);
    expect(after.balances.arOutstanding).toBe(before.balances.arOutstanding);
    expect(after.balances.unappliedFunds).toBe(before.balances.unappliedFunds);
  });

  it('Test 5b: the earliest payment is not automatically treated as the retainer', () => {
    const m = ledger({
      arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5500.00') }),
      payments: [payment('1200.00', { reference: 'payment' })],
    });
    expect(m.classifications[0]!.status).toBe('NEEDS_REVIEW');
    expect(m.balances.trustBalance).toBe(0n);
  });

  it('Test 6: a duplicate imported payment does not increase collections', () => {
    const clio = payment('5500.00', { id: 'clio-1', source: { system: 'CLIO', recordType: 'payment', recordId: '1' } });
    const csvCopy = payment('5500.00', { id: 'csv-1', source: { system: 'CSV_IMPORT', recordType: 'payment', recordId: 'row-7' } });
    const found = detectDuplicatePayments([clio, csvCopy]);
    expect(found.duplicates.get('csv-1')).toBe('clio-1');
    const payments = [clio, { ...csvCopy, duplicateOfId: found.duplicates.get('csv-1') }];
    const m = ledger({ arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5500.00') }), payments });
    expect(m.balances.cashReceived).toBe($('5500.00'));
    expect(m.duplicatesExcluded.map((p) => p.id)).toEqual(['csv-1']);
    const metrics = computeMetrics([m], {});
    expect(metrics.find((x) => x.key === 'paymentsReceived')!.value).toBe($('5500.00'));
  });

  it('Test 7: a voided invoice is handled by a traceable reversal, not deletion', () => {
    const inv = invoice('1000.00', { state: 'VOID', voidedDate: '2026-09-30' });
    const m = ledger({ arrangement: arrangement('HOURLY_NO_RETAINER'), invoices: [inv] });
    noIdentityViolations(m);
    const types = m.entries.map((e) => e.type);
    expect(types).toEqual(['INVOICE_ISSUED', 'INVOICE_VOIDED']);
    expect(m.entries[0]!.effects.invoiced).toBe($('1000.00'));
    expect(m.entries[1]!.effects.invoiced).toBe($('-1000.00'));
    expect(m.entries[1]!.sources[0]!.recordId).toBe(inv.id);
    expect(m.balances.arOutstanding).toBe(0n);
    expect(m.invoices[0]!.status).toBe('Void');
    // As of a date before the void, the invoice was outstanding: history is preserved.
    const earlier = ledger({ arrangement: arrangement('HOURLY_NO_RETAINER'), invoices: [inv] }, { asOf: '2026-09-20' });
    expect(earlier.balances.arOutstanding).toBe($('1000.00'));
  });

  it('Test 8: trust funds cannot be applied to an invoice unless the transaction is authorised and recorded', () => {
    const inv = invoice('2000.00');
    const base = {
      arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5000.00') }),
      payments: [payment('5000.00', { reference: 'retainer' })],
      invoices: [inv],
    };
    // Proposed (not executed in Clio): no effect.
    const proposed = ledger({ ...base, allocations: [allocation('2000.00', inv.id, { authorization: 'PROPOSED' })] });
    expect(proposed.balances.trustBalance).toBe($('5000.00'));
    expect(proposed.balances.arOutstanding).toBe($('2000.00'));
    expect(proposed.unpostedTrustApplications).toHaveLength(1);
    // Policy requiring in-app approval: recorded-only application does not post.
    const strict = ledger({ ...base, allocations: [allocation('2000.00', inv.id)] }, { policy: { trustApplication: 'REQUIRE_APP_APPROVAL' } });
    expect(strict.balances.trustBalance).toBe($('5000.00'));
    expect(strict.balances.arOutstanding).toBe($('2000.00'));
    // Recorded and approved: posts.
    const ok = ledger({ ...base, allocations: [allocation('2000.00', inv.id, { authorization: 'RECORDED_AND_APPROVED', authorizedBy: 'attorney' })] }, { policy: { trustApplication: 'REQUIRE_APP_APPROVAL' } });
    expect(ok.balances.trustBalance).toBe($('3000.00'));
    expect(ok.balances.arOutstanding).toBe(0n);
    // A trust receipt recorded as directly allocated to an invoice is flagged, not applied.
    const p = payment('500.00', { id: 'direct' });
    const direct = ledger({ ...base, payments: [...base.payments, p], allocations: [allocation('500.00', inv.id, { paymentId: 'direct', fundingAccount: 'OPERATING' })] });
    expect(direct.classifications.find((c) => c.paymentId === 'direct')!.status).toBe('NEEDS_REVIEW');
  });

  it('Test 9: dashboard totals reconcile to the ledger and to generated reports', () => {
    const inv1 = invoice('4125.00', { id: 'inv1' });
    const m1 = ledger({
      arrangement: arrangement('ADVANCE_RETAINER_HOURLY', { retainerAmount: $('5500.00') }),
      payments: [payment('5500.00', { id: 'r1' })],
      invoices: [inv1],
      allocations: [allocation('4125.00', 'inv1')],
      timeEntries: [time('300.00')],
    });
    const p2 = payment('525.00', { id: 'f1', account: 'OPERATING', matterId: 'm2' });
    const inv2 = invoice('525.00', { id: 'inv2', matterId: 'm2' });
    const m2 = ledger({
      matter: { ...matter('m2', '01153'), clientId: 'c2', clientName: 'Second Sample' },
      arrangement: { ...arrangement('FLAT_FEE', { flatFeeAmount: $('525.00') }), matterId: 'm2' },
      payments: [p2],
      invoices: [inv2],
      allocations: [allocation('525.00', 'inv2', { fundingAccount: 'OPERATING', paymentId: 'f1' })],
    });
    const p3 = payment('700.00', { id: 'x1', account: 'UNKNOWN', matterId: 'm3' });
    const inv3 = invoice('1500.00', { id: 'inv3', matterId: 'm3', dueDate: '2026-09-30' });
    const m3 = ledger({ matter: { ...matter('m3', '01200'), clientName: 'Third Sample' }, arrangement: { ...arrangement('HOURLY_NO_RETAINER'), matterId: 'm3' }, payments: [p3], invoices: [inv3] }, { today: '2026-11-01' });
    const matters = [m1, m2, m3];
    const f = { from: '2026-01-01', to: '2026-12-31' };
    const metrics = computeMetrics(matters, f);
    for (const key of METRIC_KEYS) {
      if (key === 'discrepancies') continue;
      const metric = metrics.find((x) => x.key === key)!;
      const rows = drilldown(key, matters, f);
      expect(sumBy(rows, (r) => r.amount), key).toBe(metric.value);
    }
    const v = (k: string) => metrics.find((x) => x.key === k)!.value;
    expect(v('paymentsReceived')).toBe($('6725.00'));
    expect(v('feesEarned')).toBe($('4650.00'));
    expect(v('retainerAvailable')).toBe($('1375.00'));
    expect(v('unclassifiedFunds')).toBe($('700.00'));
    expect(v('arOutstanding')).toBe($('1500.00'));
    expect(v('pastDue')).toBe($('1500.00'));
    expect(v('unbilledWip')).toBe($('300.00'));
    // Report totals equal dashboard totals.
    const ctx = { matters, filter: { ...f }, generatedAt: '2026-11-03T14:00:00Z', generatedBy: 'test', discrepancies: [], sourceRecords: {} };
    const coll = buildReport('monthly-collections', ctx);
    expect(coll.sections[0]!.totals!.gross).toBe(v('paymentsReceived'));
    const earned = buildReport('earned-fees', ctx);
    expect(earned.sections[0]!.totals!.total).toBe(v('feesEarned'));
    const ret = buildReport('retainer-balance', ctx);
    expect(ret.sections[0]!.totals!.closing).toBe(v('retainerAvailable'));
    const aging = buildReport('ar-aging', ctx);
    expect(aging.sections[0]!.totals!.balance).toBe(v('arOutstanding'));
    const trust = buildReport('trust-operating', ctx);
    expect(trust.sections[0]!.rows.at(-1)!.amount).toBe(v('retainerAvailable'));
    // Unreconciled items in scope → provisional, never presented as final.
    expect(coll.reconciliation.status).toBe('PROVISIONAL');
  });

  it('Test 10: historical tracker discrepancies remain visible until independently resolved', () => {
    const m = ledger({
      arrangement: arrangement('EARNED_UPON_RECEIPT', { earnedUponReceiptAmount: $('5500.00') }),
      payments: [payment('5500.00', { account: 'OPERATING' })],
      timeEntries: [time('4125.00')],
    });
    const trackerRow = {
      tab: 'Earned Upon Receipt', role: 'EUR_LIST' as const, rowNumber: 2, ref: 'Earned Upon Receipt!2', monthGroup: null, matterNumber: '01157', clientName: 'Sample Client',
      billingType: 'EARNED_UPON_RECEIPT' as const, original: {}, mapped: { billingType: 'Earned Upon Receipt' },
      money: { initialRetainer: $('5500.00'), runningBill: $('4125.00'), remaining: $('1375.00'), outstanding: $('1375.00') }, dates: {},
    };
    const run = () => reconcile({ matters: [m], trackerRows: [trackerRow] });
    const first = run();
    const eur = first.filter((d) => d.type === 'INCORRECT_EUR_CLASSIFICATION');
    expect(eur.length).toBeGreaterThanOrEqual(2); // remaining + outstanding
    expect(eur.every((d) => d.correctionAction.kind === 'SUPERSEDE_TRACKER_VALUE')).toBe(true);
    // Re-running detection yields the same stable fingerprints: nothing is silently dropped or corrected.
    expect(run().map((d) => d.fingerprint).sort()).toEqual(first.map((d) => d.fingerprint).sort());
    // Only once the tracker row is superseded (independently resolved) does detection stop.
    expect(reconcile({ matters: [m], trackerRows: [] }).filter((d) => d.type === 'INCORRECT_EUR_CLASSIFICATION')).toHaveLength(0);
    // The ledger itself was never altered by reconciliation.
    expect(m.balances.earnedFees).toBe($('5500.00'));
  });
});
