/**
 * Loads source records from PostgreSQL and builds matter ledgers with @levacy/core.
 * Balances are never read from storage — they are recomputed from source
 * transactions on every request so every figure stays traceable.
 */
import {
  buildMatterLedger,
  detectDuplicatePayments,
  todayET,
  toCents,
  tryCents,
  type Adjustment,
  type Allocation,
  type Bucket,
  type ClassificationDecision,
  type CreditNote,
  type FeeArrangement,
  type Invoice,
  type LedgerPolicy,
  type Matter,
  type MatterFinancials,
  type Payment,
  type SourceRef,
  type SourceSystem,
  type TimeEntry,
} from '@levacy/core';
import type { SessionUser } from '../auth/session.js';
import { can } from '../auth/rbac.js';
import type { Queryable } from '../db/pool.js';

export interface DataSet {
  matters: Matter[];
  arrangements: Map<string, FeeArrangement>;
  payments: Payment[];
  allocations: Allocation[];
  invoices: Invoice[];
  timeEntries: TimeEntry[];
  creditNotes: CreditNote[];
  adjustments: Adjustment[];
  decisions: ClassificationDecision[];
}

const src = (system: string, recordType: string, recordId: string, url?: string | null): SourceRef => ({
  system: system as SourceSystem,
  recordType,
  recordId,
  ...(url ? { url } : {}),
});
const money = (v: string | null) => (v === null ? undefined : toCents(v));

export interface Scope {
  matterIds?: string[];
  /** Restrict to matters where responsible_attorney = this name (ATTORNEY role). */
  attorneyName?: string | null;
}

export function scopeFor(user: SessionUser): Scope {
  if (can(user.role, 'matters:view_all')) return {};
  return { attorneyName: user.attorneyName ?? '__none__' };
}

export async function loadDataSet(db: Queryable, scope: Scope = {}): Promise<DataSet> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (scope.matterIds) {
    params.push(scope.matterIds);
    where.push(`m.id = ANY($${params.length}::uuid[])`);
  }
  if (scope.attorneyName !== undefined) {
    params.push(scope.attorneyName);
    where.push(`m.responsible_attorney = $${params.length}`);
  }
  const mw = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const mrows = (await db.query(
    `SELECT m.*, c.name AS client_name FROM matters m LEFT JOIN clients c ON c.id = m.client_id ${mw} ORDER BY m.matter_number`, params,
  )).rows;
  const ids = mrows.map((r) => r.id as string);
  const q = (sql: string) => db.query(sql, [ids]).then((r) => r.rows);

  const [arr, pays, invs, allocs, times, credits, adjs, decs] = await Promise.all([
    q(`SELECT DISTINCT ON (matter_id) * FROM fee_arrangements WHERE matter_id = ANY($1::uuid[]) AND status <> 'SUPERSEDED' ORDER BY matter_id, version DESC`),
    q(`SELECT * FROM payments WHERE matter_id = ANY($1::uuid[]) ORDER BY date, id`),
    q(`SELECT * FROM invoices WHERE matter_id = ANY($1::uuid[]) ORDER BY issued_date, id`),
    q(`SELECT a.* FROM allocations a JOIN invoices i ON i.id = a.invoice_id LEFT JOIN payments p ON p.id = a.payment_id
        WHERE i.matter_id = ANY($1::uuid[]) OR p.matter_id = ANY($1::uuid[])`),
    q(`SELECT * FROM time_entries WHERE matter_id = ANY($1::uuid[])`),
    q(`SELECT * FROM credit_notes WHERE matter_id = ANY($1::uuid[])`),
    q(`SELECT a.*, u.email AS approver FROM adjustments a LEFT JOIN users u ON u.id = a.decided_by WHERE a.matter_id = ANY($1::uuid[]) AND a.status = 'APPROVED'`),
    q(`SELECT d.*, u.email AS decider FROM classification_decisions d JOIN users u ON u.id = d.decided_by JOIN payments p ON p.id = d.payment_id WHERE p.matter_id = ANY($1::uuid[]) ORDER BY d.decided_at, d.id`),
  ]);

  // Cross-matter allocations may reference invoices/payments outside the scope; load them for context.
  const extraInvoiceIds = allocs.map((a) => a.invoice_id).filter((id) => !invs.some((i) => i.id === id));
  const extraInvs = extraInvoiceIds.length ? (await db.query('SELECT * FROM invoices WHERE id = ANY($1::uuid[])', [extraInvoiceIds])).rows : [];

  return {
    matters: mrows.map((r) => ({
      id: r.id,
      clientId: r.client_id,
      clientName: r.client_name ?? '(unknown client)',
      matterNumber: r.matter_number,
      description: r.description,
      responsibleAttorney: r.responsible_attorney ?? undefined,
      status: r.status,
      source: src(r.system, 'matter', r.source_id, r.clio_url),
      clioTrustBalance: money(r.clio_trust_balance),
      lastSyncedAt: r.last_synced_at ? new Date(r.last_synced_at).toISOString() : undefined,
      syncError: r.sync_error ?? undefined,
    })),
    arrangements: new Map(arr.map((r) => [r.matter_id, {
      id: r.id,
      matterId: r.matter_id,
      classification: r.classification,
      status: r.status === 'APPROVED' ? 'APPROVED' : 'DRAFT',
      retainerAmount: money(r.retainer_amount),
      flatFeeAmount: money(r.flat_fee_amount),
      flatFeeEarnedOnReceipt: r.flat_fee_earned_on_receipt ?? undefined,
      earnedUponReceiptAmount: money(r.eur_amount),
      hourlyRate: money(r.hourly_rate),
      hybridRules: r.hybrid_rules ? parseHybrid(r.hybrid_rules) : undefined,
      agreementReference: r.agreement_reference ?? undefined,
      basis: r.basis ?? undefined,
      approvedBy: r.approved_by ?? undefined,
      approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : undefined,
    } satisfies FeeArrangement])),
    payments: pays.map(mapPayment),
    invoices: [...invs, ...extraInvs].map((r) => ({
      id: r.id,
      source: src(r.system, 'bill', r.source_id, r.clio_url),
      matterId: r.matter_id,
      number: r.number,
      issuedDate: r.issued_date,
      dueDate: r.due_date ?? undefined,
      total: toCents(r.total),
      state: r.state,
      voidedDate: r.voided_date ?? undefined,
      clioBalance: money(r.clio_balance),
      lineKinds: r.line_kinds ?? undefined,
    })),
    allocations: allocs.map((r) => ({
      id: r.id,
      source: src(r.system, 'allocation', r.source_id),
      invoiceId: r.invoice_id,
      paymentId: r.payment_id ?? undefined,
      fundingAccount: r.funding_account,
      amount: toCents(r.amount),
      date: r.date,
      authorization: r.authorization_status,
      authorizedBy: r.authorized_by ?? undefined,
      voided: r.voided,
      voidedDate: r.voided_date ?? undefined,
    })),
    timeEntries: times.map((r) => ({
      id: r.id,
      source: src(r.system, 'activity', r.source_id),
      matterId: r.matter_id,
      date: r.date,
      hours: r.hours,
      rate: toCents(r.rate),
      amount: toCents(r.amount),
      billable: r.billable,
      billed: r.billed,
      invoiceId: r.invoice_id ?? undefined,
      timekeeper: r.timekeeper ?? undefined,
      description: r.description ?? undefined,
    })),
    creditNotes: credits.map((r) => ({
      id: r.id,
      source: src(r.system, 'credit_memo', r.source_id),
      matterId: r.matter_id,
      invoiceId: r.invoice_id ?? undefined,
      date: r.date,
      amount: toCents(r.amount),
      reason: r.reason ?? undefined,
      voided: r.voided,
    })),
    adjustments: adjs.map((r) => ({
      id: r.id,
      matterId: r.matter_id,
      date: r.date,
      description: r.description,
      effects: Object.fromEntries(Object.entries(r.effects as Record<string, string>).map(([k, v]) => [k, toCents(v)])) as Partial<Record<Bucket, bigint>>,
      approvedBy: r.approver ?? 'unknown',
      approvedAt: new Date(r.decided_at).toISOString(),
      reason: r.reason,
      discrepancyId: r.discrepancy_id ?? undefined,
      reversesAdjustmentId: r.reverses_adjustment_id ?? undefined,
    })),
    decisions: decs.map((r) => ({
      paymentId: r.payment_id,
      classification: r.classification,
      status: r.status,
      decidedBy: r.decider,
      decidedAt: new Date(r.decided_at).toISOString(),
      reason: r.reason,
    })),
  };
}

function parseHybrid(j: Record<string, unknown>) {
  return {
    flatFeeAmount: tryCents(j.flatFeeAmount) ?? undefined,
    flatFeeEarnedOnReceipt: j.flatFeeEarnedOnReceipt === true,
    earnedUponReceiptAmount: tryCents(j.earnedUponReceiptAmount) ?? undefined,
    retainerAmount: tryCents(j.retainerAmount) ?? undefined,
    hourlyBilling: j.hourlyBilling === true,
  };
}

export function mapPayment(r: Record<string, any>): Payment {
  return {
    id: r.id,
    source: src(r.system, 'payment', r.source_id, r.clio_url),
    matterId: r.matter_id,
    clientId: r.client_id,
    date: r.date,
    amount: toCents(r.amount),
    account: r.account,
    kind: r.kind,
    reference: r.reference ?? undefined,
    method: r.method ?? undefined,
    description: r.description ?? undefined,
    reversesPaymentId: r.reverses_payment_id ?? undefined,
    duplicateOfId: r.duplicate_of_id ?? undefined,
  };
}

export async function ledgerPolicy(db: Queryable): Promise<LedgerPolicy> {
  const r = await db.query(`SELECT value FROM settings WHERE key = 'ledger.trustApplicationPolicy'`);
  const v = r.rows[0]?.value;
  return { trustApplication: v === 'REQUIRE_APP_APPROVAL' ? 'REQUIRE_APP_APPROVAL' : 'CLIO_RECORD_IS_AUTHORIZATION' };
}

export function buildFinancials(ds: DataSet, policy: LedgerPolicy, asOf?: string): MatterFinancials[] {
  const today = todayET();
  const byMatter = <T extends { matterId: string | null }>(items: T[], id: string) => items.filter((x) => x.matterId === id);
  const invMatter = new Map(ds.invoices.map((i) => [i.id, i.matterId]));
  const payMatter = new Map(ds.payments.map((p) => [p.id, p.matterId]));
  return ds.matters.map((m) =>
    buildMatterLedger(
      {
        matter: m,
        arrangement: ds.arrangements.get(m.id) ?? null,
        payments: byMatter(ds.payments, m.id),
        allocations: ds.allocations.filter((a) => invMatter.get(a.invoiceId) === m.id || (a.paymentId && payMatter.get(a.paymentId) === m.id)),
        invoices: ds.invoices.filter((i) => i.matterId === m.id || ds.allocations.some((a) => a.invoiceId === i.id && a.paymentId && payMatter.get(a.paymentId) === m.id)),
        timeEntries: byMatter(ds.timeEntries, m.id),
        creditNotes: byMatter(ds.creditNotes, m.id),
        adjustments: ds.adjustments.filter((a) => a.matterId === m.id),
        decisions: ds.decisions.filter((d) => payMatter.get(d.paymentId) === m.id),
      },
      { asOf, today: asOf && asOf < today ? asOf : today, policy },
    ),
  );
}

/** Flag cross-source duplicate payments (Clio takes precedence). Idempotent. */
export async function markDuplicatePayments(db: Queryable): Promise<number> {
  const rows = (await db.query('SELECT * FROM payments WHERE duplicate_of_id IS NULL')).rows;
  const found = detectDuplicatePayments(rows.map(mapPayment));
  for (const [dup, of] of found.duplicates) {
    await db.query(`UPDATE payments SET duplicate_of_id = $2, duplicate_reason = 'Cross-source duplicate of Clio record', updated_at = now() WHERE id = $1 AND duplicate_of_id IS NULL`, [dup, of]);
  }
  return found.duplicates.size;
}
