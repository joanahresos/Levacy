/**
 * Idempotent ingestion of source records.
 *
 * - Every payload version is stored in source_records (unique on content hash), so
 *   re-importing the same data is a no-op and every historical version is preserved.
 * - Normalised rows are upserted on (system, source_id). Changes to financial fields of
 *   an existing record are written to the audit log with before/after values.
 * - Nothing is ever deleted: Clio deletions/voids arrive as state changes.
 */
import { createHash } from 'node:crypto';
import type { Queryable } from '../db/pool.js';

export interface IngestContext {
  db: Queryable;
  runId: string;
  system: 'CLIO' | 'CSV_IMPORT' | 'SAMPLE';
  stats: Record<string, { inserted: number; updated: number; unchanged: number }>;
}

export function newContext(db: Queryable, runId: string, system: IngestContext['system']): IngestContext {
  return { db, runId, system, stats: {} };
}

function stable(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
}

export const contentHash = (payload: unknown) => createHash('sha256').update(stable(payload)).digest('hex');

export async function recordSource(ctx: IngestContext, recordType: string, recordId: string, payload: unknown, sourceUpdatedAt?: string | null) {
  await ctx.db.query(
    `INSERT INTO source_records(system, record_type, record_id, payload, payload_hash, source_updated_at, sync_run_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (system, record_type, record_id, payload_hash) DO NOTHING`,
    [ctx.system, recordType, recordId, JSON.stringify(payload), contentHash(payload), sourceUpdatedAt ?? null, ctx.runId],
  );
}

function bump(ctx: IngestContext, table: string, outcome: 'inserted' | 'updated' | 'unchanged') {
  const s = (ctx.stats[table] ??= { inserted: 0, updated: 0, unchanged: 0 });
  s[outcome]++;
}

/**
 * Generic upsert on (system, source_id). `financial` lists columns whose change is audited.
 * Returns the row id.
 */
async function upsert(
  ctx: IngestContext,
  table: string,
  sourceId: string,
  values: Record<string, unknown>,
  financial: string[] = [],
): Promise<string> {
  const cols = Object.keys(values);
  const existing = (await ctx.db.query(`SELECT * FROM ${table} WHERE system = $1 AND source_id = $2`, [ctx.system, sourceId])).rows[0];
  if (!existing) {
    const r = await ctx.db.query(
      `INSERT INTO ${table}(system, source_id, ${cols.join(', ')}) VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')})
       ON CONFLICT (system, source_id) DO UPDATE SET updated_at = ${table}.updated_at RETURNING id`,
      [ctx.system, sourceId, ...cols.map((c) => values[c])],
    );
    bump(ctx, table, 'inserted');
    return r.rows[0].id;
  }
  const norm = (v: unknown) => (v === undefined ? null : Array.isArray(v) ? JSON.stringify(v) : v instanceof Date ? v.toISOString() : v === null ? null : String(v));
  const changed = cols.filter((c) => norm(existing[c]) !== norm(values[c]));
  if (!changed.length) {
    bump(ctx, table, 'unchanged');
    return existing.id;
  }
  await ctx.db.query(
    `UPDATE ${table} SET ${changed.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
    [existing.id, ...changed.map((c) => values[c])],
  );
  const finChanged = changed.filter((c) => financial.includes(c));
  if (finChanged.length) {
    await ctx.db.query(
      `INSERT INTO audit_log(action, entity_type, entity_id, before, after, reason) VALUES ('SOURCE_RECORD_CHANGED', $1, $2, $3, $4, $5)`,
      [table, existing.id, JSON.stringify(Object.fromEntries(finChanged.map((c) => [c, existing[c]]))), JSON.stringify(Object.fromEntries(finChanged.map((c) => [c, values[c]]))), `Changed in ${ctx.system} (sync run ${ctx.runId})`],
    );
  }
  bump(ctx, table, 'updated');
  return existing.id;
}

export async function lookupId(db: Queryable, table: string, system: string, sourceId: string | null | undefined): Promise<string | null> {
  if (!sourceId) return null;
  const r = await db.query(`SELECT id FROM ${table} WHERE system = $1 AND source_id = $2`, [system, sourceId]);
  return r.rows[0]?.id ?? null;
}

export const upsertClient = (ctx: IngestContext, sourceId: string, v: { name: string; email?: string | null; clio_url?: string | null }) =>
  upsert(ctx, 'clients', sourceId, { name: v.name, email: v.email ?? null, clio_url: v.clio_url ?? null });

export const upsertMatter = (ctx: IngestContext, sourceId: string, v: {
  client_id: string | null; matter_number: string; description: string; responsible_attorney: string | null; status: string;
  clio_trust_balance?: string | null; clio_billing_method?: string | null; clio_url?: string | null;
}) => upsert(ctx, 'matters', sourceId, { ...v, clio_trust_balance: v.clio_trust_balance ?? null, clio_billing_method: v.clio_billing_method ?? null, clio_url: v.clio_url ?? null, last_synced_at: new Date(), sync_error: null }, ['clio_trust_balance']);

export const upsertInvoice = (ctx: IngestContext, sourceId: string, v: {
  matter_id: string; number: string; issued_date: string; due_date: string | null; total: string; state: string;
  voided_date?: string | null; clio_balance?: string | null; line_kinds?: string[] | null; clio_url?: string | null;
}) => upsert(ctx, 'invoices', sourceId, { ...v, voided_date: v.voided_date ?? null, clio_balance: v.clio_balance ?? null, line_kinds: v.line_kinds ?? null, clio_url: v.clio_url ?? null }, ['total', 'state', 'voided_date', 'issued_date']);

export const upsertPayment = (ctx: IngestContext, sourceId: string, v: {
  matter_id: string | null; client_id: string | null; date: string; amount: string; account: string; kind: string;
  reference?: string | null; method?: string | null; description?: string | null; reverses_payment_id?: string | null; clio_url?: string | null;
}) => upsert(ctx, 'payments', sourceId, { ...v, reference: v.reference ?? null, method: v.method ?? null, description: v.description ?? null, reverses_payment_id: v.reverses_payment_id ?? null, clio_url: v.clio_url ?? null }, ['amount', 'date', 'account', 'kind', 'matter_id']);

export const upsertAllocation = (ctx: IngestContext, sourceId: string, v: {
  invoice_id: string; payment_id: string | null; funding_account: string; amount: string; date: string; authorization_status: string; voided: boolean; voided_date?: string | null;
}) => upsert(ctx, 'allocations', sourceId, { ...v, voided_date: v.voided_date ?? null }, ['amount', 'invoice_id', 'payment_id', 'voided', 'funding_account']);

export const upsertTimeEntry = (ctx: IngestContext, sourceId: string, v: {
  matter_id: string; date: string; hours: string; rate: string; amount: string; billable: boolean; billed: boolean; invoice_id: string | null; timekeeper: string | null; description: string | null;
}) => upsert(ctx, 'time_entries', sourceId, v, ['amount', 'billed', 'billable']);

export const upsertCreditNote = (ctx: IngestContext, sourceId: string, v: {
  matter_id: string; invoice_id: string | null; date: string; amount: string; reason: string | null; voided: boolean;
}) => upsert(ctx, 'credit_notes', sourceId, v, ['amount', 'voided', 'invoice_id']);

export async function startRun(db: Queryable, source: string, kind: string, userId: string | null, params: unknown = {}): Promise<string> {
  const r = await db.query(`INSERT INTO sync_runs(source, kind, triggered_by, params) VALUES ($1,$2,$3,$4) RETURNING id`, [source, kind, userId, JSON.stringify(params)]);
  return r.rows[0].id;
}

export async function finishRun(db: Queryable, id: string, status: 'SUCCEEDED' | 'FAILED' | 'PARTIAL', stats: unknown, error?: string) {
  await db.query(`UPDATE sync_runs SET status = $2, stats = $3, error = $4, finished_at = now() WHERE id = $1`, [id, status, JSON.stringify(stats), error ?? null]);
}
