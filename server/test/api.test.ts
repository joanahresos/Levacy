/**
 * API integration tests against a real PostgreSQL database.
 * Requires TEST_DATABASE_URL (default postgres://postgres@localhost:5433/levacy_test). The schema is recreated.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { SecretBox } from '../src/crypto.js';
import { migrate } from '../src/db/migrate.js';
import { createPool, type Db } from '../src/db/pool.js';
import { SAMPLE_PASSWORD, seed } from '../src/seed.js';
import { runClioSync } from '../src/clio/sync.js';
import { ClioClient } from '../src/clio/client.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5433/levacy_test';
let db: Db;
let app: FastifyInstance;
const cfg = loadConfig({ NODE_ENV: 'test', DATABASE_URL: url } as NodeJS.ProcessEnv);

interface Session { cookie: string; csrf: string }
async function login(email: string): Promise<Session> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: SAMPLE_PASSWORD } });
  expect(r.statusCode, r.body).toBe(200);
  const cookie = String(r.headers['set-cookie']).split(';')[0]!;
  return { cookie, csrf: r.json().csrfToken };
}
const get = (s: Session, path: string) => app.inject({ method: 'GET', url: path, headers: { cookie: s.cookie } });
const post = (s: Session, path: string, payload?: unknown) => app.inject({ method: 'POST', url: path, payload: payload as object, headers: { cookie: s.cookie, 'x-csrf-token': s.csrf } });

let admin: Session, manager: Session, staff: Session, attorney: Session, readonly: Session;
const matterId = async (n: string) => (await db.query('SELECT id FROM matters WHERE matter_number = $1', [n])).rows[0].id as string;

beforeAll(async () => {
  db = createPool(url);
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  await seed(db);
  app = await buildApp({ cfg, db, box: new SecretBox(Buffer.alloc(32, 7).toString('base64'), false) });
  [admin, manager, staff, attorney, readonly] = await Promise.all(['admin', 'manager', 'staff', 'attorney', 'readonly'].map((u) => login(`${u}@sample.levacy.test`)));
});
afterAll(async () => {
  await app?.close();
  await db?.end();
});

describe('authentication and access control', () => {
  it('rejects unauthenticated access and bad passwords', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/dashboard' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@sample.levacy.test', password: 'wrong' } })).statusCode).toBe(401);
  });
  it('requires a CSRF token for state-changing requests', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/reconciliation/run', headers: { cookie: manager.cookie } });
    expect(r.statusCode).toBe(403);
  });
  it('enforces least privilege by role', async () => {
    expect((await get(readonly, '/api/dashboard')).statusCode).toBe(200);
    expect((await get(readonly, '/api/matters')).statusCode).toBe(403);
    expect((await get(staff, '/api/users')).statusCode).toBe(403);
    expect((await get(attorney, '/api/reports/ar-aging?format=csv')).statusCode).toBe(403);
    expect((await post(staff, '/api/reconciliation/run')).statusCode).toBe(200);
  });
  it('limits attorneys to their own matters', async () => {
    const all = (await get(manager, '/api/matters')).json().matters;
    const mine = (await get(attorney, '/api/matters')).json().matters;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.length).toBeLessThan(all.length);
    expect(mine.every((m: any) => m.responsibleAttorney === 'Sample Attorney One')).toBe(true);
    const other = all.find((m: any) => m.responsibleAttorney !== 'Sample Attorney One');
    expect((await get(attorney, `/api/matters/${other.id}`)).statusCode).toBe(404);
  });
});

describe('financial figures through the API', () => {
  it('matter profile: Test 1 and Test 2 figures', async () => {
    const m1 = (await get(manager, `/api/matters/${await matterId('01157')}?period=all`)).json();
    expect(m1.summary.availableRetainer).toBe('1375.00');
    expect(m1.summary.additionalAmountDue).toBe('0.00');
    expect(m1.summary.cashReceived).toBe('5500.00');
    expect(m1.ledger.map((e: any) => e.type)).toEqual(['RETAINER_DEPOSIT', 'INVOICE_ISSUED', 'TRUST_APPLIED']);
    const m2 = (await get(manager, `/api/matters/${await matterId('01158')}?period=all`)).json();
    expect(m2.summary.availableRetainer).toBe('0.00');
    expect(m2.summary.additionalAmountDue).toBe('500.00');
  });
  it('Test 9: dashboard metrics equal drilldown sums and report totals', async () => {
    const q = 'from=2026-01-01&to=2026-12-31';
    const d = (await get(manager, `/api/dashboard?${q}`)).json();
    const metric = (k: string) => d.metrics.find((m: any) => m.key === k).value;
    for (const k of ['paymentsReceived', 'feesEarned', 'arOutstanding', 'retainerAvailable', 'unbilledWip', 'pastDue']) {
      const dd = (await get(manager, `/api/dashboard/drilldown/${k}?${q}`)).json();
      expect(dd.total, k).toBe(metric(k));
    }
    const coll = (await get(manager, `/api/reports/monthly-collections?${q}`)).json();
    expect(coll.sections[0].totals.gross).toBe(metric('paymentsReceived'));
    const ret = (await get(manager, `/api/reports/retainer-balance?${q}`)).json();
    expect(ret.sections[0].totals.closing).toBe(metric('retainerAvailable'));
    expect(coll.reconciliation.status).toBe('PROVISIONAL');
    expect(d.provisional).toBe(true);
  });
  it('Test 6: duplicate CSV copy of a payment does not increase collections', async () => {
    const m = (await get(manager, `/api/matters/${await matterId('01162')}?period=all`)).json();
    expect(m.summary.cashReceived).toBe('1800.00');
    expect(m.duplicatesExcluded).toHaveLength(1);
  });
  it('exports reports as CSV, Excel and PDF with header metadata', async () => {
    for (const f of ['csv', 'xlsx', 'pdf']) {
      const r = await get(manager, `/api/reports/executive-summary?period=all&format=${f}`);
      expect(r.statusCode, f).toBe(200);
      expect(String(r.headers['content-disposition'])).toContain('PROVISIONAL');
    }
    const csv = (await get(manager, `/api/reports/ar-aging?period=all&format=csv`)).body;
    expect(csv).toContain('Accounting basis');
    expect(csv).toContain('Reconciliation status');
    expect(csv).toMatch(/\$500\.00/);
    const n = (await db.query(`SELECT count(*) FROM report_exports`)).rows[0].count;
    expect(Number(n)).toBeGreaterThanOrEqual(4);
  });
  it('global search finds clients, matters and invoices', async () => {
    const r = (await get(staff, '/api/search?q=SAMPLE-1002')).json();
    expect(r.invoices[0].number).toBe('SAMPLE-1002');
    expect((await get(staff, '/api/search?q=01160')).json().matters).toHaveLength(1);
  });
});

describe('review workflows', () => {
  it('Test 5: classifies a review-queue payment with an audit trail', async () => {
    const q = (await get(staff, '/api/review-queue')).json();
    const item = q.payments.find((p: any) => p.matterNumber === '01161');
    expect(item).toBeTruthy();
    expect(q.payments.some((p: any) => p.matterNumber === '01162')).toBe(false); // excluded duplicates are not review items
    const before = (await get(staff, `/api/matters/${item.matterId}?period=all`)).json();
    expect(before.summary.unclassifiedFunds).toBe('900.00');
    // Incompatible classification is rejected.
    const bad = await post(staff, `/api/payments/${item.paymentId}/classification`, { classification: 'INITIAL_RETAINER', reason: 'test' });
    expect(bad.statusCode).toBe(400);
    const ok = await post(staff, `/api/payments/${item.paymentId}/classification`, { classification: 'UNIDENTIFIED', reason: 'Confirmed with client: advance credit toward next invoice' });
    expect(ok.statusCode, ok.body).toBe(200);
    const after = (await get(staff, `/api/matters/${item.matterId}?period=all`)).json();
    expect(after.summary.unclassifiedFunds).toBe('0.00');
    expect(after.summary.unappliedFunds).toBe('900.00');
    const audit = (await get(admin, `/api/audit?entityType=payment&entityId=${item.paymentId}`)).json();
    expect(audit.events[0].action).toBe('PAYMENT_CLASSIFIED');
    expect(audit.events[0].reason).toMatch(/Confirmed/);
  });
  it('fee arrangements require a separate approver', async () => {
    const id = await matterId('01165');
    const d = await post(staff, `/api/matters/${id}/arrangements`, { classification: 'ADVANCE_RETAINER_HOURLY', retainerAmount: '2500.00', basis: 'Signed engagement letter (SAMPLE)' });
    expect(d.statusCode, d.body).toBe(200);
    expect((await post(staff, `/api/arrangements/${d.json().id}/approve`, { reason: 'self' })).statusCode).toBe(403);
    expect((await post(manager, `/api/arrangements/${d.json().id}/approve`, { reason: 'Reviewed engagement letter' })).statusCode).toBe(200);
    const m = (await get(manager, `/api/matters/${id}?period=all`)).json();
    expect(m.summary.availableRetainer).toBe('2500.00');
  });
  it('adjustments must preserve ledger identities and need a second approver', async () => {
    const id = await matterId('01166');
    const bad = await post(staff, `/api/matters/${id}/adjustments`, { date: '2026-10-31', description: 'x', effects: { earnedFees: '100.00' }, reason: 'test' });
    expect(bad.statusCode).toBe(400);
    const req = await post(manager, `/api/matters/${id}/adjustments`, { date: '2026-10-31', description: 'Reclassify', effects: { trustBalance: '-100.00', unappliedFunds: '100.00' }, reason: 'Per attorney memo' });
    expect(req.statusCode, req.body).toBe(200);
    expect((await post(manager, `/api/adjustments/${req.json().id}/decide`, { approve: true, reason: 'self approval' })).statusCode).toBe(409);
    expect((await post(admin, `/api/adjustments/${req.json().id}/decide`, { approve: false, reason: 'Not supported by documentation' })).statusCode).toBe(200);
  });
  it('Test 10 / Section 9: discrepancy workflow with verification by a different user', async () => {
    const list = (await get(manager, '/api/reconciliation')).json().discrepancies;
    const eur = list.find((d: any) => d.type === 'INCORRECT_EUR_CLASSIFICATION' && d.correctionAction.kind === 'SUPERSEDE_TRACKER_VALUE' && d.correctionAction.field === 'remaining');
    expect(eur.status).toBe('DETECTED');
    // Re-running reconciliation does not close it.
    await post(manager, '/api/reconciliation/run');
    expect((await get(manager, `/api/reconciliation/${eur.id}`)).json().discrepancy.status).toBe('DETECTED');
    expect((await post(staff, `/api/reconciliation/${eur.id}/transition`, { to: 'APPROVED', reason: 'skip ahead' })).statusCode).toBe(409);
    expect((await post(staff, `/api/reconciliation/${eur.id}/transition`, { to: 'UNDER_REVIEW', reason: 'Reviewing EUR treatment' })).statusCode).toBe(200);
    expect((await post(staff, `/api/reconciliation/${eur.id}/transition`, { to: 'APPROVED', reason: 'staff attempt' })).statusCode).toBe(403);
    expect((await post(manager, `/api/reconciliation/${eur.id}/transition`, { to: 'APPROVED', reason: 'Attorney confirmed fee earned on receipt' })).statusCode).toBe(200);
    const corr = await post(manager, `/api/reconciliation/${eur.id}/transition`, { to: 'CORRECTED', reason: 'Supersede tracker remaining' });
    expect(corr.statusCode, corr.body).toBe(200);
    // Still detected until reconciliation is re-run.
    expect((await post(admin, `/api/reconciliation/${eur.id}/transition`, { to: 'VERIFIED', reason: 'verify attempt' })).statusCode).toBe(409);
    await post(manager, '/api/reconciliation/run');
    expect((await post(manager, `/api/reconciliation/${eur.id}/transition`, { to: 'VERIFIED', reason: 'self' })).statusCode).toBe(409);
    expect((await post(admin, `/api/reconciliation/${eur.id}/transition`, { to: 'VERIFIED', reason: 'Independently confirmed' })).statusCode).toBe(200);
    const detail = (await get(manager, `/api/reconciliation/${eur.id}`)).json();
    expect(detail.events.map((e: any) => e.to_status).filter(Boolean)).toEqual(['DETECTED', 'UNDER_REVIEW', 'APPROVED', 'CORRECTED', 'VERIFIED']);
    // The tracker row is superseded in-app; the original values are preserved.
    const row = (await db.query(`SELECT money, superseded_fields FROM tracker_rows WHERE ref = 'Earned Upon Receipt!2'`)).rows[0];
    expect(row.money.remaining).toBe('1375.00');
    expect(row.superseded_fields.remaining.by).toBe('manager@sample.levacy.test');
  });
});

describe('imports and synchronisation', () => {
  const csv = 'matter_number,date,amount,account,reference\n01162,09/20/2026,1800.00,OPERATING,Check 1042\n';
  it('CSV import validates strictly, previews, and is idempotent', async () => {
    const bad = 'matter_number,date,amount,account\n01162,2026-13-45,abc,SAVINGS\n';
    const form = (body: string) => {
      const b = '----lbi';
      return { payload: `--${b}\r\nContent-Disposition: form-data; name="file"; filename="p.csv"\r\nContent-Type: text/csv\r\n\r\n${body}\r\n--${b}--\r\n`, headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
    };
    const send = (path: string, body: string) => app.inject({ method: 'POST', url: path, ...form(body), headers: { ...form(body).headers, cookie: manager.cookie, 'x-csrf-token': manager.csrf } });
    const pv = (await send('/api/imports/csv/payments/preview', bad)).json();
    expect(pv.errors.length).toBeGreaterThan(0);
    expect((await send('/api/imports/csv/payments/commit', bad)).statusCode).toBe(400);
    const before = (await get(manager, `/api/matters/${await matterId('01162')}?period=all`)).json().summary.cashReceived;
    expect((await send('/api/imports/csv/payments/commit', csv)).statusCode).toBe(200);
    expect((await send('/api/imports/csv/payments/commit', csv)).statusCode).toBe(200);
    const after = (await get(manager, `/api/matters/${await matterId('01162')}?period=all`)).json().summary.cashReceived;
    expect(after).toBe(before);
  });

  it('Clio sync maps records read-only and is idempotent', async () => {
    const calls: string[] = [];
    const pages: Record<string, any[]> = {
      contacts: [{ id: 501, name: 'Clio Sample Contact', primary_email_address: 'x@example.test' }],
      matters: [{ id: 601, display_number: '02001-ClioSample', description: 'Clio mapped matter', status: 'Open', client: { id: 501, name: 'Clio Sample Contact' }, responsible_attorney: { id: 1, name: 'Sample Attorney Two' }, account_balances: [{ id: 9, balance: 700, type: 'TrustAccount' }] }],
      bank_accounts: [{ id: 11, name: 'IOLTA', type: 'Trust' }, { id: 12, name: 'Operating', type: 'Operating' }],
      bills: [{ id: 701, number: 'CLIO-1', issued_at: '2026-10-01', due_at: '2026-10-31', total: 300, balance: 0, state: 'paid', matters: [{ id: 601 }] }],
      line_items: [{ id: 801, bill: { id: 701 }, kind: 'Service', total: 300 }],
      activities: [{ id: 901, type: 'TimeEntry', date: '2026-09-30', quantity_in_hours: 1, price: 300, total: 300, non_billable: false, billed: true, bill: { id: 701 }, matter: { id: 601 }, user: { name: 'TK' } }],
      bank_transactions: [
        { id: 1001, date: '2026-09-01', funds_in: 1000, bank_account: { id: 11 }, matter: { id: 601 }, client: { id: 501 }, description: 'Retainer' },
        { id: 1002, date: '2026-10-02', funds_out: 300, bank_account: { id: 11 }, matter: { id: 601 }, client: { id: 501 }, type: 'Transfer', description: 'Bill payment transfer' },
      ],
      credit_memos: [],
      allocations: [{ id: 1101, date: '2026-10-02', amount: 300, bill: { id: 701 }, matter: { id: 601 }, parent: { id: 1002, type: 'Payment' } }],
    };
    const fetchImpl = (async (u: URL | string, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      const path = new URL(String(u)).pathname;
      calls.push(path);
      const res = path.match(/\/api\/v4\/(\w+)\.json/)![1]!;
      return new Response(JSON.stringify({ data: pages[res] ?? [], meta: { paging: {} } }), { status: 200 });
    }) as typeof fetch;
    const client = new ClioClient({ baseUrl: 'https://app.clio.com', getAccessToken: async () => 'test-token', fetchImpl });
    const r1 = await runClioSync(db, cfg, client, 'HISTORICAL', null);
    expect(r1.status, r1.errors.join('\n')).toBe('SUCCEEDED');
    const r2 = await runClioSync(db, cfg, client, 'INCREMENTAL', null);
    expect(r2.status).toBe('SUCCEEDED');
    expect(calls.every((c) => c.startsWith('/api/v4/'))).toBe(true);
    const m = (await get(manager, `/api/matters/${await matterId('02001')}?period=all`)).json();
    expect(m.summary.cashReceived).toBe('1000.00');     // trust transfer is not a second receipt
    expect(m.summary.outstanding).toBe('0.00');
    // Arrangement unverified → deposit held pending classification; Clio's application draws on it.
    expect(m.summary.availableRetainer).toBe('0.00');
    expect(m.summary.unclassifiedFunds).toBe('700.00');
    expect(m.summary.earnedFees).toBe('300.00');
    const counts = (await db.query(`SELECT (SELECT count(*) FROM payments WHERE system='CLIO') p, (SELECT count(*) FROM source_records WHERE system='CLIO') s`)).rows[0];
    expect(Number(counts.p)).toBe(1);
    expect(Number(counts.s)).toBe(10); // re-sync of identical payloads adds no versions

    // A credit memo and its bill allocation arriving in different incremental runs still produce a credit note.
    for (const k of Object.keys(pages)) if (k !== 'bank_accounts') pages[k] = [];
    pages.bills = [{ id: 702, number: 'CLIO-2', issued_at: '2026-10-15', due_at: '2026-11-15', total: 200, balance: 150, state: 'awaiting_payment', matters: [{ id: 601 }] }];
    pages.credit_memos = [{ id: 1201, date: '2026-10-20', amount: 50, description: 'Courtesy credit' }];
    expect((await runClioSync(db, cfg, client, 'INCREMENTAL', null)).status).toBe('SUCCEEDED');
    pages.bills = [];
    pages.credit_memos = [];
    pages.allocations = [{ id: 1102, date: '2026-10-20', amount: 50, bill: { id: 702 }, matter: { id: 601 }, parent: { id: 1201, type: 'CreditMemo' } }];
    expect((await runClioSync(db, cfg, client, 'INCREMENTAL', null)).status).toBe('SUCCEEDED');
    const m2 = (await get(manager, `/api/matters/${await matterId('02001')}?period=all`)).json();
    expect(m2.summary.creditsApplied).toBe('50.00');
    expect(m2.summary.outstanding).toBe('150.00');
    expect(m2.invoices.find((i: any) => i.number === 'CLIO-2').clioBalance).toBe('150.00');
  });

  it('parses Clio display numbers without truncating non-standard formats', async () => {
    const { matterNumberFrom } = await import('../src/clio/mapper.js');
    expect(matterNumberFrom('01157-Surname', '1')).toBe('01157');
    expect(matterNumberFrom('00793 - Surname', '1')).toBe('00793');
    expect(matterNumberFrom('2026-0012', '1')).toBe('2026-0012');
    expect(matterNumberFrom('', '99')).toBe('99');
  });
});

describe('immutability', () => {
  it('blocks updates/deletes of audit log and deletion of financial records', async () => {
    await expect(db.query(`UPDATE audit_log SET action = 'x'`)).rejects.toThrow(/append-only/);
    await expect(db.query(`DELETE FROM payments`)).rejects.toThrow(/append-only/);
    await expect(db.query(`DELETE FROM source_records`)).rejects.toThrow(/append-only/);
  });
});
