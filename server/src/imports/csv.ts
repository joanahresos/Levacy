/**
 * Controlled CSV import (Section 3) for fields the Clio API does not expose.
 *
 * - Strict column validation; a file with any invalid row is rejected as a whole (no partial guesses).
 * - Dry-run preview before commit.
 * - Idempotent: rows carrying a Clio ID are keyed to that Clio record (so they never duplicate API data);
 *   rows without one are keyed by a content hash, so re-importing the same file is a no-op.
 */
import { parse } from 'csv-parse/sync';
import { toCents, toDecimalString, multiplyHours } from '@levacy/core';
import type { Queryable } from '../db/pool.js';
import { markDuplicatePayments } from '../repo/data.js';
import {
  contentHash, finishRun, newContext, recordSource, startRun, upsertAllocation, upsertClient, upsertCreditNote, upsertInvoice,
  upsertMatter, upsertPayment, upsertTimeEntry,
} from '../repo/ingest.js';

export const CSV_TYPES = {
  matters: { required: ['matter_number', 'client_name'], optional: ['clio_id', 'description', 'responsible_attorney', 'status'] },
  payments: { required: ['matter_number', 'date', 'amount', 'account'], optional: ['clio_id', 'kind', 'reference', 'method', 'description'] },
  invoices: { required: ['matter_number', 'number', 'issued_date', 'total', 'state'], optional: ['clio_id', 'due_date', 'voided_date', 'clio_balance'] },
  allocations: { required: ['invoice_number', 'funding_account', 'amount', 'date'], optional: ['clio_id', 'payment_clio_id', 'payment_reference'] },
  time_entries: { required: ['matter_number', 'date', 'hours', 'rate'], optional: ['clio_id', 'amount', 'billable', 'billed', 'invoice_number', 'timekeeper', 'description'] },
  credit_notes: { required: ['matter_number', 'date', 'amount'], optional: ['clio_id', 'invoice_number', 'reason'] },
} as const;
export type CsvType = keyof typeof CSV_TYPES;

export interface CsvRowError { row: number; error: string }
export interface CsvPreview { type: CsvType; rows: number; errors: CsvRowError[]; sample: Record<string, string>[] }

const date = (v: string | undefined): string | null => {
  if (!v) return null;
  const s = v.trim();
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}`;
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? s : null;
};
const amt = (v: string | undefined): string | null => {
  if (!v || !v.trim()) return null;
  try { return toDecimalString(toCents(v)); } catch { return null; }
};
const bool = (v: string | undefined, dflt: boolean) => (v === undefined || v.trim() === '' ? dflt : /^(true|yes|y|1)$/i.test(v.trim()));
const STATES = ['DRAFT', 'AWAITING_APPROVAL', 'AWAITING_PAYMENT', 'PAID', 'VOID', 'DELETED'];

export function parseCsv(text: string): Record<string, string>[] {
  return parse(text, { columns: (h: string[]) => h.map((x) => x.trim().toLowerCase().replace(/\s+/g, '_')), skip_empty_lines: true, trim: true, bom: true });
}

function validateRow(type: CsvType, r: Record<string, string>): string | null {
  for (const c of CSV_TYPES[type].required) if (!r[c]?.trim()) return `missing ${c}`;
  for (const c of ['date', 'issued_date', 'due_date', 'voided_date']) if (r[c] && !date(r[c])) return `invalid ${c} "${r[c]}" (use MM/DD/YYYY)`;
  for (const c of ['amount', 'total', 'rate', 'clio_balance']) if (r[c] && amt(r[c]) === null) return `invalid ${c} "${r[c]}"`;
  if (r.amount && amt(r.amount) && toCents(amt(r.amount)!) <= 0n) return 'amount must be positive (use kind=REFUND or REVERSAL for outflows)';
  if (r.account && !['TRUST', 'OPERATING', 'UNKNOWN'].includes(r.account.toUpperCase())) return 'account must be TRUST, OPERATING or UNKNOWN';
  if (r.funding_account && !['TRUST', 'OPERATING'].includes(r.funding_account.toUpperCase())) return 'funding_account must be TRUST or OPERATING';
  if (r.kind && !['RECEIPT', 'REFUND', 'REVERSAL'].includes(r.kind.toUpperCase())) return 'kind must be RECEIPT, REFUND or REVERSAL';
  if (r.state && !STATES.includes(r.state.toUpperCase())) return `state must be one of ${STATES.join(', ')}`;
  if (r.hours && !/^\d+(\.\d{1,2})?$/.test(r.hours)) return 'hours must be a decimal with up to 2 places';
  if (type === 'allocations' && (r.funding_account ?? '').toUpperCase() === 'OPERATING' && !r.payment_clio_id && !r.payment_reference) return 'operating allocations require payment_clio_id or payment_reference';
  return null;
}

export function previewCsv(type: CsvType, text: string): CsvPreview {
  const rows = parseCsv(text);
  const errors: CsvRowError[] = [];
  const header = rows[0] ? Object.keys(rows[0]) : [];
  for (const c of CSV_TYPES[type].required) if (rows.length && !header.includes(c)) errors.push({ row: 1, error: `missing column ${c}` });
  rows.forEach((r, i) => {
    const e = validateRow(type, r);
    if (e) errors.push({ row: i + 2, error: e });
  });
  return { type, rows: rows.length, errors, sample: rows.slice(0, 5) };
}

async function matterId(db: Queryable, number: string): Promise<string> {
  const r = await db.query('SELECT id FROM matters WHERE matter_number = $1', [number.trim()]);
  if (r.rows.length !== 1) throw new Error(r.rows.length ? `matter number ${number} is ambiguous` : `matter ${number} not found`);
  return r.rows[0].id;
}
async function invoiceId(db: Queryable, number: string | undefined): Promise<string | null> {
  if (!number) return null;
  const r = await db.query('SELECT id FROM invoices WHERE number = $1', [number.trim()]);
  if (r.rows.length !== 1) throw new Error(r.rows.length ? `invoice ${number} is ambiguous` : `invoice ${number} not found`);
  return r.rows[0].id;
}

/** Commit a CSV import inside the caller's transaction. Throws (rolling back) on any row error. */
export async function importCsv(db: Queryable, type: CsvType, text: string, userId: string, fileName: string) {
  const preview = previewCsv(type, text);
  if (preview.errors.length) throw Object.assign(new Error('CSV validation failed'), { details: preview.errors });
  const runId = await startRun(db, 'CSV_IMPORT', 'IMPORT', userId, { type, fileName, rows: preview.rows });
  const rows = parseCsv(text);
  for (const [i, r] of rows.entries()) {
    const system = r.clio_id ? 'CLIO' : 'CSV_IMPORT';
    const ctx = newContext(db, runId, system);
    const sourceId = r.clio_id?.trim() || `csv:${contentHash({ type, ...r })}`;
    try {
      await recordSource(ctx, `${type}_csv`, sourceId, { ...r, _file: fileName, _row: i + 2 });
      switch (type) {
        case 'matters': {
          const clientId = await upsertClient(newContext(db, runId, 'CSV_IMPORT'), `csv:client:${r.client_name!.toLowerCase()}`, { name: r.client_name! });
          await upsertMatter(ctx, sourceId, { client_id: clientId, matter_number: r.matter_number!, description: r.description ?? '', responsible_attorney: r.responsible_attorney || null, status: (r.status ?? 'OPEN').toUpperCase() });
          break;
        }
        case 'payments': {
          const m = await matterId(db, r.matter_number!);
          const client = (await db.query('SELECT client_id FROM matters WHERE id = $1', [m])).rows[0].client_id;
          await upsertPayment(ctx, sourceId, { matter_id: m, client_id: client, date: date(r.date)!, amount: amt(r.amount)!, account: r.account!.toUpperCase(), kind: (r.kind || 'RECEIPT').toUpperCase(), reference: r.reference || null, method: r.method || null, description: r.description || null });
          break;
        }
        case 'invoices':
          await upsertInvoice(ctx, sourceId, { matter_id: await matterId(db, r.matter_number!), number: r.number!, issued_date: date(r.issued_date)!, due_date: date(r.due_date), total: amt(r.total)!, state: r.state!.toUpperCase(), voided_date: date(r.voided_date), clio_balance: amt(r.clio_balance) });
          break;
        case 'allocations': {
          const inv = (await invoiceId(db, r.invoice_number))!;
          let pay: string | null = null;
          if (r.payment_clio_id) pay = (await db.query(`SELECT id FROM payments WHERE system = 'CLIO' AND source_id = $1`, [r.payment_clio_id])).rows[0]?.id ?? null;
          else if (r.payment_reference) {
            const found = (await db.query(`SELECT id FROM payments WHERE reference = $1`, [r.payment_reference])).rows;
            if (found.length > 1) throw new Error(`payment reference ${r.payment_reference} is ambiguous`);
            pay = found[0]?.id ?? null;
          }
          if (r.funding_account!.toUpperCase() === 'OPERATING' && !pay) throw new Error('funding payment not found');
          await upsertAllocation(ctx, sourceId, { invoice_id: inv, payment_id: pay, funding_account: r.funding_account!.toUpperCase(), amount: amt(r.amount)!, date: date(r.date)!, authorization_status: 'RECORDED_IN_CLIO', voided: false });
          break;
        }
        case 'time_entries': {
          const rate = amt(r.rate)!;
          const amount = amt(r.amount) ?? toDecimalString(multiplyHours(r.hours!, toCents(rate)));
          await upsertTimeEntry(ctx, sourceId, { matter_id: await matterId(db, r.matter_number!), date: date(r.date)!, hours: r.hours!, rate, amount, billable: bool(r.billable, true), billed: bool(r.billed, false), invoice_id: await invoiceId(db, r.invoice_number), timekeeper: r.timekeeper || null, description: r.description || null });
          break;
        }
        case 'credit_notes':
          await upsertCreditNote(ctx, sourceId, { matter_id: await matterId(db, r.matter_number!), invoice_id: await invoiceId(db, r.invoice_number), date: date(r.date)!, amount: amt(r.amount)!, reason: r.reason || null, voided: false });
          break;
      }
    } catch (e) {
      throw Object.assign(new Error(`Row ${i + 2}: ${(e as Error).message}`), { details: [{ row: i + 2, error: (e as Error).message }] });
    }
  }
  const dups = await markDuplicatePayments(db);
  await finishRun(db, runId, 'SUCCEEDED', { rows: rows.length, duplicatesMarked: dups });
  return { runId, rows: rows.length, duplicatesMarked: dups };
}
