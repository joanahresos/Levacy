/**
 * SAMPLE DATA — FICTIONAL. Seeds the prototype with clearly labelled sample clients and
 * matters covering every Section 15 acceptance scenario. No real client data is used.
 *
 * Usage: npm run db:seed   (refuses to run when NODE_ENV=production)
 */
import { pathToFileURL } from 'node:url';
import type { SheetCell, SheetTab } from '@levacy/core';
import { loadConfig } from './config.js';
import { hashPassword } from './crypto.js';
import { migrate } from './db/migrate.js';
import { createPool, withTx, type Db } from './db/pool.js';
import { storeTrackerImport } from './imports/tracker.js';
import { markDuplicatePayments } from './repo/data.js';
import {
  finishRun, newContext, startRun, upsertAllocation, upsertClient, upsertCreditNote, upsertInvoice, upsertMatter, upsertPayment, upsertTimeEntry,
} from './repo/ingest.js';
import { runReconciliation } from './services/reconciliation.js';

export const SAMPLE_PASSWORD = 'Sample-Password-2026';

export const SAMPLE_USERS = [
  { email: 'admin@sample.levacy.test', name: 'Sample Administrator', role: 'ADMINISTRATOR', attorney: null },
  { email: 'manager@sample.levacy.test', name: 'Sample Billing Manager', role: 'BILLING_MANAGER', attorney: null },
  { email: 'staff@sample.levacy.test', name: 'Sample Billing Staff', role: 'BILLING_STAFF', attorney: null },
  { email: 'attorney@sample.levacy.test', name: 'Sample Attorney One', role: 'ATTORNEY', attorney: 'Sample Attorney One' },
  { email: 'readonly@sample.levacy.test', name: 'Sample Read-Only', role: 'READ_ONLY', attorney: null },
] as const;

export async function seed(db: Db, opts: { reconcile?: boolean } = {}) {
  const ids: Record<string, string> = {};
  for (const u of SAMPLE_USERS) {
    const r = await db.query(
      `INSERT INTO users(email, name, role, attorney_name, password_hash) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [u.email, u.name, u.role, u.attorney, await hashPassword(SAMPLE_PASSWORD)],
    );
    ids[u.role] = r.rows[0].id;
  }

  await withTx(db, async (tx) => {
    const runId = await startRun(tx, 'SAMPLE', 'IMPORT', ids.ADMINISTRATOR!, { note: 'SAMPLE DATA — FICTIONAL' });
    const ctx = newContext(tx, runId, 'SAMPLE');
    const A1 = 'Sample Attorney One';
    const A2 = 'Sample Attorney Two';

    const client = (sid: string, name: string) => upsertClient(ctx, sid, { name: `${name} (SAMPLE)` });
    const matter = (sid: string, clientId: string, num: string, desc: string, attorney: string, trust?: string) =>
      upsertMatter(ctx, sid, { client_id: clientId, matter_number: num, description: `SAMPLE — ${desc}`, responsible_attorney: attorney, status: 'OPEN', clio_trust_balance: trust ?? null });
    const arrangement = async (matterId: string, a: Record<string, unknown>, approve = true) => {
      const exists = (await tx.query(`SELECT 1 FROM fee_arrangements WHERE matter_id = $1`, [matterId])).rowCount;
      if (exists) return;
      await tx.query(
        `INSERT INTO fee_arrangements(matter_id, version, classification, status, retainer_amount, flat_fee_amount, flat_fee_earned_on_receipt, eur_amount, hourly_rate, agreement_reference, basis, created_by, approved_by, approved_at)
         VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [matterId, a.classification, approve ? 'APPROVED' : 'DRAFT', a.retainer ?? null, a.flat ?? null, a.flatEarned ?? null, a.eur ?? null, a.rate ?? null,
          'SAMPLE engagement letter', 'SAMPLE DATA — fictional engagement letter', ids.BILLING_STAFF, approve ? ids.BILLING_MANAGER : null, approve ? new Date() : null],
      );
    };
    const inv = (sid: string, matterId: string, number: string, total: string, extra: Partial<Parameters<typeof upsertInvoice>[2]> = {}) =>
      upsertInvoice(ctx, sid, { matter_id: matterId, number, issued_date: '2026-09-15', due_date: '2026-10-15', total, state: 'AWAITING_PAYMENT', ...extra });
    const pay = (sid: string, matterId: string, clientId: string, date: string, amount: string, account: string, extra: Partial<Parameters<typeof upsertPayment>[2]> = {}) =>
      upsertPayment(ctx, sid, { matter_id: matterId, client_id: clientId, date, amount, account, kind: 'RECEIPT', ...extra });
    const alloc = (sid: string, invoiceId: string, amount: string, date: string, funding: 'TRUST' | 'OPERATING', paymentId: string | null = null, authorization = 'RECORDED_IN_CLIO') =>
      upsertAllocation(ctx, sid, { invoice_id: invoiceId, payment_id: paymentId, funding_account: funding, amount, date, authorization_status: authorization, voided: false });
    const time = (sid: string, matterId: string, date: string, hours: string, rate: string, amount: string, billed = false, invoiceId: string | null = null) =>
      upsertTimeEntry(ctx, sid, { matter_id: matterId, date, hours, rate, amount, billable: true, billed, invoice_id: invoiceId, timekeeper: 'Sample Timekeeper', description: 'SAMPLE work' });

    // 1. Test 1 — advance retainer $5,500, $4,125 invoiced and applied from trust → $1,375 available, $0 due
    const cA = await client('c-a', 'Sample Client A');
    const m1 = await matter('m-01157', cA, '01157', 'Advance retainer applied against hourly fees', A1, '1375.00');
    await arrangement(m1, { classification: 'ADVANCE_RETAINER_HOURLY', retainer: '5500.00', rate: '275.00' });
    await pay('p-01157-1', m1, cA, '2026-08-04', '5500.00', 'TRUST', { reference: 'Initial retainer' });
    const i1 = await inv('b-01157-1', m1, 'SAMPLE-1001', '4125.00', { issued_date: '2026-09-01', due_date: '2026-10-01', state: 'PAID', clio_balance: '0.00', line_kinds: ['TIME'] });
    await time('t-01157-1', m1, '2026-08-20', '15.00', '275.00', '4125.00', true, i1);
    await alloc('a-01157-1', i1, '4125.00', '2026-09-03', 'TRUST');

    // 2. Test 2 — $5,500 retainer, $6,000 invoiced, $5,500 applied → $0 available, $500 due (past due)
    const cB = await client('c-b', 'Sample Client B');
    const m2 = await matter('m-01158', cB, '01158', 'Advance retainer exceeded by invoiced fees', A1, '0.00');
    await arrangement(m2, { classification: 'ADVANCE_RETAINER_HOURLY', retainer: '5500.00', rate: '300.00' });
    await pay('p-01158-1', m2, cB, '2026-07-10', '5500.00', 'TRUST', { reference: 'Retainer deposit' });
    const i2 = await inv('b-01158-1', m2, 'SAMPLE-1002', '6000.00', { issued_date: '2026-09-02', due_date: '2026-10-02', clio_balance: '500.00', line_kinds: ['TIME'] });
    await alloc('a-01158-1', i2, '5500.00', '2026-09-05', 'TRUST');

    // 3. Test 3 — $525 flat-fee invoice paid in full
    const m3 = await matter('m-01153', cA, '01153', 'Legal consultation (flat fee)', A2);
    await arrangement(m3, { classification: 'FLAT_FEE', flat: '525.00', flatEarned: false });
    const i3 = await inv('b-01153-1', m3, 'SAMPLE-1003', '525.00', { issued_date: '2026-08-01', due_date: '2026-08-15', state: 'PAID', clio_balance: '0.00', line_kinds: ['FLAT_FEE'] });
    const p3 = await pay('p-01153-1', m3, cA, '2026-08-01', '525.00', 'OPERATING', { reference: 'Flat fee consultation' });
    await alloc('a-01153-1', i3, '525.00', '2026-08-01', 'OPERATING', p3);

    // 4. Test 4 — $5,500 earned upon receipt with $4,125 time recorded
    const cC = await client('c-c', 'Sample Client C');
    const m4 = await matter('m-01160', cC, '01160', 'Sale of property — earned-upon-receipt fee', A1);
    await arrangement(m4, { classification: 'EARNED_UPON_RECEIPT', eur: '5500.00' });
    await pay('p-01160-1', m4, cC, '2026-08-12', '5500.00', 'OPERATING', { reference: 'Earned upon receipt fee' });
    await time('t-01160-1', m4, '2026-08-25', '8.00', '275.00', '2200.00');
    await time('t-01160-2', m4, '2026-09-18', '7.00', '275.00', '1925.00');

    // 5. Test 5 — payment that cannot be classified (account unknown)
    const cD = await client('c-d', 'Sample Client D');
    const m5 = await matter('m-01161', cD, '01161', 'Hourly representation — unidentified deposit', A2);
    await arrangement(m5, { classification: 'HOURLY_NO_RETAINER', rate: '250.00' });
    await pay('p-01161-1', m5, cD, '2026-10-06', '900.00', 'UNKNOWN', { reference: 'Zelle 4471' });
    await time('t-01161-1', m5, '2026-10-01', '3.00', '250.00', '750.00');

    // 6. Test 6 — duplicate imported payment (same payment arrives from Clio and from a CSV export)
    const cE = await client('c-e', 'Sample Client E');
    const m6 = await matter('m-01162', cE, '01162', 'Contract review — hourly', A2);
    await arrangement(m6, { classification: 'HOURLY_NO_RETAINER', rate: '250.00' });
    const i6 = await inv('b-01162-1', m6, 'SAMPLE-1006', '1800.00', { issued_date: '2026-09-10', due_date: '2026-10-10', state: 'PAID', clio_balance: '0.00', line_kinds: ['TIME'] });
    const p6 = await pay('p-01162-1', m6, cE, '2026-09-20', '1800.00', 'OPERATING', { reference: 'Check 1042' });
    await alloc('a-01162-1', i6, '1800.00', '2026-09-20', 'OPERATING', p6);
    const csvCtx = newContext(tx, runId, 'CSV_IMPORT');
    await upsertPayment(csvCtx, 'csv:sample-row-12', { matter_id: m6, client_id: cE, date: '2026-09-20', amount: '1800.00', account: 'OPERATING', kind: 'RECEIPT', reference: 'CHECK #1042' });

    // 7. Test 7 — voided invoice, replaced by a corrected invoice
    const cF = await client('c-f', 'Sample Client F');
    const m7 = await matter('m-01163', cF, '01163', 'Lease negotiation — invoice voided and reissued', A1);
    await arrangement(m7, { classification: 'HOURLY_NO_RETAINER', rate: '275.00' });
    await inv('b-01163-1', m7, 'SAMPLE-1007', '2475.00', { issued_date: '2026-08-20', due_date: '2026-09-20', state: 'VOID', voided_date: '2026-08-28', clio_balance: '0.00' });
    await inv('b-01163-2', m7, 'SAMPLE-1008', '2200.00', { issued_date: '2026-08-28', due_date: '2026-09-28', clio_balance: '2200.00', line_kinds: ['TIME'] });
    await upsertCreditNote(ctx, 'cm-01163-1', { matter_id: m7, invoice_id: null, date: '2026-09-30', amount: '200.00', reason: 'SAMPLE courtesy discount', voided: false });

    // 8. Test 8 — retainer funds available but application only proposed (not executed in Clio)
    const cG = await client('c-g', 'Sample Client G');
    const m8 = await matter('m-01164', cG, '01164', 'Advance retainer — invoice awaiting trust application', A1, '3000.00');
    await arrangement(m8, { classification: 'ADVANCE_RETAINER_HOURLY', retainer: '3000.00', rate: '275.00' });
    await pay('p-01164-1', m8, cG, '2026-09-01', '3000.00', 'TRUST', { reference: 'Retainer' });
    const i8 = await inv('b-01164-1', m8, 'SAMPLE-1009', '1237.50', { issued_date: '2026-10-01', due_date: '2026-10-31', clio_balance: '1237.50', line_kinds: ['TIME'] });
    await alloc('a-01164-1', i8, '1237.50', '2026-10-02', 'TRUST', null, 'PROPOSED');
    await time('t-01164-1', m8, '2026-10-10', '2.50', '275.00', '687.50');

    // 9. Unverified arrangement — trust deposit held pending verification
    const cH = await client('c-h', 'Sample Client H');
    const m9 = await matter('m-01165', cH, '01165', 'New engagement — arrangement not yet verified', A2, '2500.00');
    await arrangement(m9, { classification: 'ADVANCE_RETAINER_HOURLY', retainer: '2500.00' }, false);
    await pay('p-01165-1', m9, cH, '2026-10-20', '2500.00', 'TRUST', { reference: 'Retainer' });

    // 10. Refund from trust and unbilled WIP
    const cI = await client('c-i', 'Sample Client I');
    const m10 = await matter('m-01166', cI, '01166', 'Litigation — partial refund of unused retainer', A2, '1500.00');
    await arrangement(m10, { classification: 'ADVANCE_RETAINER_HOURLY', retainer: '2000.00', rate: '300.00' });
    await pay('p-01166-1', m10, cI, '2026-06-15', '2000.00', 'TRUST', { reference: 'Retainer' });
    await upsertPayment(ctx, 'p-01166-r', { matter_id: m10, client_id: cI, date: '2026-10-15', amount: '500.00', account: 'TRUST', kind: 'REFUND', reference: 'Refund of unused retainer' });
    await time('t-01166-1', m10, '2026-10-20', '7.50', '300.00', '2250.00');

    // 11. Clio balance mismatch — Clio shows paid but no application was recorded in synchronised data
    const cJ = await client('c-j', 'Sample Client J');
    const m11 = await matter('m-01167', cJ, '01167', 'Corporate formation — missing application', A1);
    await arrangement(m11, { classification: 'HOURLY_NO_RETAINER', rate: '250.00' });
    await inv('b-01167-1', m11, 'SAMPLE-1011', '950.00', { issued_date: '2026-09-25', due_date: '2026-10-25', state: 'PAID', clio_balance: '0.00', line_kinds: ['TIME'] });

    await finishRun(tx, runId, 'SUCCEEDED', ctx.stats);
  });
  await markDuplicatePayments(db);

  // Sample legacy tracker (fictional rows mirroring the real workbook's structure and known issues).
  const c = (v: string | number | null, t?: SheetCell['t'], f?: string): SheetCell => ({ v, t: t ?? (typeof v === 'number' ? 'n' : 's'), f });
  const tabs: SheetTab[] = [
    { name: 'Earned Upon Receipt', rows: [
      ['Client Name', 'Matter', 'Fee Type', 'Initial Retainer', 'Running Bill', "What's Left", 'Amount Paid', 'Outstanding Balance', 'Paid / Unpaid'].map((h) => c(h)),
      [c('Sample Client C (SAMPLE)'), c('01160-SampleC – Sale of property'), c('Earned Upon Receipt'), c(5500), c(4125), c(1375, 'n', '=D2-E2'), c(null), c(1375, 'n', '=F2'), c('Paid')],
    ] },
    { name: 'PAID', rows: [
      ['', 'Client Name', 'Email', 'Matter', 'Signup Date', 'Type of Billing', 'Hours Paid Upfront', 'Rate', 'Initial Retainer', 'Consumed', '', 'Discount', 'Left', 'Payment', 'Payment Date', 'Outstanding Balance', 'Matter Status', 'Assigned Attorney'].map((h) => c(h)),
      [c('August'), c('Sample Client A (SAMPLE)'), c('sample-a@example.test'), c('01157-SampleA – Advance retainer'), c('8/4/2026'), c('Retainer'), c(20), c(275), c(5500), c(4125), c(null), c(null), c(1375, 'n', '=I2-J2'), c(4125), c('9/3/2026'), c(0), c('Active'), c(A1())],
      [c(''), c('Sample Client D (SAMPLE)'), c('sample-d@example.test'), c('01161-SampleD – Hourly'), c('10/6/2026'), c('Hourly'), c(3), c(250), c(null), c(750), c(null), c(null), c(0), c(0), c('10/6/2026'), c(0), c('Active'), c(A1())],
    ] },
    { name: 'Unpaid', rows: [
      ['Client Name', 'Matter', 'Fee Type', 'Initial Retainer', 'Running Bill', "What's Left", 'Amount Paid'].map((h) => c(h)),
      [c('Sample Client B (SAMPLE)'), c('01158-SampleB – Retainer exceeded'), c('Retainer'), c(5500), c(6000), c(5500), c(5500)],
      [c('Sample Client F (SAMPLE)'), c('01163-SampleF – Lease'), c('Hourly'), c(null), c(2475), c('2475', 's'), c(0)],
    ] },
    { name: 'Flat Fee', rows: [
      ['Client Name', 'Matter', 'Fee Type', 'Initial Retainer', 'Running Bill', "What's Left", 'Amount Paid', 'Paid / Unpaid'].map((h) => c(h)),
      [c('Sample Client A (SAMPLE)'), c('01153-SampleA – Legal Consultation'), c('Flat Fee'), c(null), c(525), c(0), c(525), c('Paid')],
      [c('Sample Client Z (SAMPLE)'), c('09999-SampleZ – Unknown matter'), c('Flat Fee'), c(null), c(300), c(300), c(0), c('Unpaid')],
    ] },
    { name: 'Unpaid – New Leads', rows: [
      ['', 'Client Name', 'Email', 'Matter', 'Type of Billing', 'Hours Paid Upfront', 'Rate', 'Total'].map((h) => c(h)),
      [c('October'), c('Sample Prospect (SAMPLE)'), c('prospect@example.test'), c('Legal Consultation'), c('Flat Fee'), c(1), c(500), c(500)],
    ] },
    { name: 'Reporting Dashboard', rows: [[c('Levacy Legal — Billing Dashboard (SAMPLE)')]] },
  ];
  function A1() { return 'Sample Attorney One'; }
  const hasTracker = (await db.query('SELECT 1 FROM tracker_imports LIMIT 1')).rowCount;
  if (!hasTracker) await withTx(db, (tx) => storeTrackerImport(tx, tabs, { sourceName: 'SAMPLE Bill Tracker (fictional)', userId: ids.ADMINISTRATOR! }));
  if (opts.reconcile !== false) await runReconciliation(db, null);
  return ids;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const cfg = loadConfig();
  if (cfg.NODE_ENV === 'production') {
    console.error('Refusing to seed SAMPLE data in production.');
    process.exit(1);
  }
  const db = createPool(cfg.DATABASE_URL);
  migrate(db)
    .then(() => seed(db))
    .then(() => {
      console.log('SAMPLE DATA seeded (fictional). Sign in with any of:');
      for (const u of SAMPLE_USERS) console.log(`  ${u.role.padEnd(16)} ${u.email}  password: ${SAMPLE_PASSWORD}`);
    })
    .finally(() => db.end());
}
