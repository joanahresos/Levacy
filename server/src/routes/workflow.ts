/**
 * Review queue and approval workflows: payment classification, fee-arrangement
 * verification, adjustments, trust-application approval and reconciliation.
 * Every decision records user, timestamp, reason and before/after values.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  BILLING_CLASSIFICATIONS, BUCKETS, PAYMENT_CLASSES, toCents, toDecimalString, validateAdjustment, validateDecision, type Bucket,
} from '@levacy/core';
import type { AppDeps } from '../app.js';
import { audit } from '../audit.js';
import { can, REQUIRE_SEPARATE_APPROVER } from '../auth/rbac.js';
import { HttpError, requirePermission } from '../auth/session.js';
import { withTx } from '../db/pool.js';
import { mapPayment, scopeFor } from '../repo/data.js';
import { loadDiscrepancies, rowToStored, runReconciliation, transition, STATUSES } from '../services/reconciliation.js';
import { portfolio } from './data.js';

const Reason = z.string().trim().min(3, 'A reason is required').max(2000);
const Money = z.string().regex(/^-?\d+(\.\d{1,2})?$/, 'Use a decimal amount like 1375.00');
const uuid = (v: unknown) => z.string().uuid().parse(v);

async function assertMatterInScope(db: AppDeps['db'], user: Parameters<typeof scopeFor>[0], matterId: string) {
  const scope = scopeFor(user);
  if (scope.attorneyName === undefined) return;
  const r = await db.query(`SELECT 1 FROM matters WHERE id = $1 AND responsible_attorney = $2`, [matterId, scope.attorneyName]);
  if (!r.rowCount) throw new HttpError(404, 'Matter not found or not authorised');
}

export const workflowRoutes = ({ db }: AppDeps) => async (app: FastifyInstance) => {
  // ---------------------------------------------------------------- Review queue
  app.get('/api/review-queue', async (req) => {
    const user = requirePermission(req, 'matters:view');
    const p = await portfolio(db, user, { period: 'all' });
    const payments = p.all.flatMap((m) => m.classifications.filter((c) => c.status === 'NEEDS_REVIEW' && !m.duplicatesExcluded.some((d) => d.id === c.paymentId)).map((c) => {
      const e = m.entries.find((x) => x.paymentId === c.paymentId);
      return { paymentId: c.paymentId, matterId: m.matter.id, matterNumber: m.matter.matterNumber, clientName: m.matter.clientName, date: e?.date ?? null, amount: e ? e.effects.cashReceived ?? e.effects.refunds ?? 0n : null, account: c.engine.evidence.find((x) => x.label === 'Account')?.value, suggested: c.engine.suggested, confidence: c.engine.confidence, reasons: c.engine.reasons, evidence: c.engine.evidence, billingType: m.arrangement?.classification ?? null };
    }));
    const unassigned = can(user.role, 'matters:view_all') ? (await db.query(`SELECT * FROM payments WHERE matter_id IS NULL AND duplicate_of_id IS NULL ORDER BY date`)).rows.map((r) => ({ paymentId: r.id, matterId: null, matterNumber: null, clientName: null, date: r.date, amount: toCents(r.amount), account: r.account, suggested: 'UNIDENTIFIED', confidence: 'LOW', reasons: ['Payment is not associated with any matter.'], evidence: [{ label: 'Reference', value: r.reference ?? '' }], billingType: null })) : [];
    const methods = new Map((await db.query(`SELECT id, clio_billing_method FROM matters WHERE id = ANY($1::uuid[])`, [p.all.map((m) => m.matter.id)])).rows.map((r) => [r.id, r.clio_billing_method]));
    const arrangements = p.all.filter((m) => !m.arrangement || m.arrangement.status !== 'APPROVED').map((m) => ({ matterId: m.matter.id, matterNumber: m.matter.matterNumber, clientName: m.matter.clientName, attorney: m.matter.responsibleAttorney ?? null, arrangement: m.arrangement, clioBillingMethod: methods.get(m.matter.id) ?? null }));
    const adjustments = (await db.query(`SELECT a.*, m.matter_number, u.email AS requested_by_email FROM adjustments a JOIN matters m ON m.id = a.matter_id JOIN users u ON u.id = a.requested_by WHERE a.status = 'PENDING' AND a.matter_id = ANY($1::uuid[]) ORDER BY requested_at`, [p.all.map((m) => m.matter.id)])).rows;
    const trustApps = p.all.flatMap((m) => m.unpostedTrustApplications.filter((a) => a.authorization === 'RECORDED_IN_CLIO').map((a) => ({ ...a, matterId: m.matter.id, matterNumber: m.matter.matterNumber, clientName: m.matter.clientName })));
    return { payments: [...payments, ...unassigned], arrangements, adjustments, trustApplications: trustApps, classes: PAYMENT_CLASSES };
  });

  // ------------------------------------------------- Payment classification decisions
  app.post('/api/payments/:id/classification', async (req) => {
    const user = requirePermission(req, 'review:classify');
    const id = uuid((req.params as { id: string }).id);
    const body = z.object({ classification: z.enum(PAYMENT_CLASSES), reason: Reason, matterId: z.string().uuid().optional() }).parse(req.body);
    return withTx(db, async (tx) => {
      const row = (await tx.query(`SELECT * FROM payments WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!row) throw new HttpError(404, 'Payment not found');
      if (row.matter_id) await assertMatterInScope(db, user, row.matter_id);
      if (row.duplicate_of_id) throw new HttpError(409, 'Payment is excluded as a duplicate');
      if (!row.matter_id) throw new HttpError(409, 'Payment is not associated with a matter. Correct the matter association in Clio and re-sync; this application does not reassign Clio records.');
      const err = validateDecision(mapPayment(row), body.classification);
      if (err) throw new HttpError(400, err);
      const prev = (await tx.query(`SELECT classification FROM classification_decisions WHERE payment_id = $1 ORDER BY decided_at DESC, id DESC LIMIT 1`, [id])).rows[0]?.classification ?? null;
      // APPROVED when confirming the engine's suggestion; CORRECTED when choosing something else.
      const p = await portfolio(db, user, { matterId: row.matter_id, period: 'all' });
      const suggested = p.all.flatMap((m) => m.classifications).find((c) => c.paymentId === id)?.engine.suggested;
      const status = suggested === body.classification ? 'APPROVED' : 'CORRECTED';
      await tx.query(`INSERT INTO classification_decisions(payment_id, classification, status, previous_classification, decided_by, reason) VALUES ($1,$2,$3,$4,$5,$6)`, [id, body.classification, status, prev ?? suggested ?? null, user.id, body.reason]);
      await audit(tx, user, { action: 'PAYMENT_CLASSIFIED', entityType: 'payment', entityId: id, before: { classification: prev, suggested }, after: { classification: body.classification, status }, reason: body.reason }, req.ip);
      return { ok: true, status };
    });
  });

  // ------------------------------------------------------------- Fee arrangements
  const Arr = z.object({
    classification: z.enum(BILLING_CLASSIFICATIONS),
    retainerAmount: Money.optional(), flatFeeAmount: Money.optional(), flatFeeEarnedOnReceipt: z.boolean().optional(),
    earnedUponReceiptAmount: Money.optional(), hourlyRate: Money.optional(),
    hybridRules: z.object({ flatFeeAmount: Money.optional(), flatFeeEarnedOnReceipt: z.boolean().optional(), earnedUponReceiptAmount: Money.optional(), retainerAmount: Money.optional(), hourlyBilling: z.boolean() }).optional(),
    agreementReference: z.string().max(500).optional(),
    basis: z.string().trim().min(3, 'Record the basis (e.g. signed engagement letter dated …)').max(2000),
  });

  app.post('/api/matters/:id/arrangements', async (req) => {
    const user = requirePermission(req, 'arrangements:edit');
    const matterId = uuid((req.params as { id: string }).id);
    const b = Arr.parse(req.body);
    if (b.classification === 'HYBRID' && !b.hybridRules) throw new HttpError(400, 'Hybrid arrangements require a rule configuration');
    if (b.classification === 'EARNED_UPON_RECEIPT' && !b.earnedUponReceiptAmount) throw new HttpError(400, 'Earned-upon-receipt arrangements require the agreed fee amount');
    if (b.classification === 'FLAT_FEE' && !b.flatFeeAmount) throw new HttpError(400, 'Flat-fee arrangements require the agreed fee amount');
    return withTx(db, async (tx) => {
      const m = (await tx.query(`SELECT id FROM matters WHERE id = $1`, [matterId])).rows[0];
      if (!m) throw new HttpError(404, 'Matter not found');
      const v = (await tx.query(`SELECT COALESCE(MAX(version), 0) + 1 AS v FROM fee_arrangements WHERE matter_id = $1`, [matterId])).rows[0].v;
      // Drafts replace older drafts; approved versions remain until the new one is approved.
      await tx.query(`UPDATE fee_arrangements SET status = 'SUPERSEDED' WHERE matter_id = $1 AND status = 'DRAFT'`, [matterId]);
      const r = await tx.query(
        `INSERT INTO fee_arrangements(matter_id, version, classification, status, retainer_amount, flat_fee_amount, flat_fee_earned_on_receipt, eur_amount, hourly_rate, hybrid_rules, agreement_reference, basis, created_by)
         VALUES ($1,$2,$3,'DRAFT',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [matterId, v, b.classification, b.retainerAmount ?? null, b.flatFeeAmount ?? null, b.flatFeeEarnedOnReceipt ?? null, b.earnedUponReceiptAmount ?? null, b.hourlyRate ?? null, b.hybridRules ? JSON.stringify(b.hybridRules) : null, b.agreementReference ?? null, b.basis, user.id],
      );
      await audit(tx, user, { action: 'ARRANGEMENT_DRAFTED', entityType: 'fee_arrangement', entityId: r.rows[0].id, after: b, reason: b.basis }, req.ip);
      return { id: r.rows[0].id, version: v, status: 'DRAFT' };
    });
  });

  app.post('/api/arrangements/:id/approve', async (req) => {
    const user = requirePermission(req, 'arrangements:approve');
    const id = uuid((req.params as { id: string }).id);
    const { reason } = z.object({ reason: Reason }).parse(req.body);
    return withTx(db, async (tx) => {
      const a = (await tx.query(`SELECT * FROM fee_arrangements WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!a) throw new HttpError(404, 'Arrangement not found');
      if (a.status !== 'DRAFT') throw new HttpError(409, `Arrangement is ${a.status}`);
      if (REQUIRE_SEPARATE_APPROVER && a.created_by === user.id) throw new HttpError(409, 'The person who drafted an arrangement cannot approve it.');
      const prev = (await tx.query(`SELECT * FROM fee_arrangements WHERE matter_id = $1 AND status = 'APPROVED'`, [a.matter_id])).rows[0];
      if (prev) await tx.query(`UPDATE fee_arrangements SET status = 'SUPERSEDED' WHERE id = $1`, [prev.id]);
      await tx.query(`UPDATE fee_arrangements SET status = 'APPROVED', approved_by = $2, approved_at = now() WHERE id = $1`, [id, user.id]);
      await audit(tx, user, { action: 'ARRANGEMENT_APPROVED', entityType: 'fee_arrangement', entityId: id, before: prev ? { id: prev.id, classification: prev.classification } : null, after: { id, classification: a.classification }, reason }, req.ip);
      return { ok: true };
    });
  });

  // ------------------------------------------------------------------ Adjustments
  app.post('/api/matters/:id/adjustments', async (req) => {
    const user = requirePermission(req, 'adjustments:request');
    const matterId = uuid((req.params as { id: string }).id);
    const b = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), description: z.string().min(3).max(500), effects: z.partialRecord(z.enum(BUCKETS), Money), reason: Reason, discrepancyId: z.string().uuid().optional() }).parse(req.body);
    const effects = Object.fromEntries(Object.entries(b.effects).map(([k, v]) => [k, toCents(v)])) as Partial<Record<Bucket, bigint>>;
    const problems = validateAdjustment(effects);
    if (problems.length) throw new HttpError(400, `Adjustment would break ledger identities: ${problems.join('; ')}`);
    const r = await db.query(`INSERT INTO adjustments(matter_id, date, description, effects, reason, discrepancy_id, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [matterId, b.date, b.description, JSON.stringify(Object.fromEntries(Object.entries(effects).map(([k, v]) => [k, toDecimalString(v!)]))), b.reason, b.discrepancyId ?? null, user.id]);
    await audit(db, user, { action: 'ADJUSTMENT_REQUESTED', entityType: 'adjustment', entityId: r.rows[0].id, after: b, reason: b.reason }, req.ip);
    return { id: r.rows[0].id, status: 'PENDING' };
  });

  app.post('/api/adjustments/:id/decide', async (req) => {
    const user = requirePermission(req, 'adjustments:approve');
    const id = uuid((req.params as { id: string }).id);
    const b = z.object({ approve: z.boolean(), reason: Reason }).parse(req.body);
    return withTx(db, async (tx) => {
      const a = (await tx.query(`SELECT * FROM adjustments WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!a) throw new HttpError(404, 'Adjustment not found');
      if (a.status !== 'PENDING') throw new HttpError(409, `Adjustment is ${a.status}`);
      if (REQUIRE_SEPARATE_APPROVER && a.requested_by === user.id) throw new HttpError(409, 'The requester cannot approve their own adjustment.');
      const status = b.approve ? 'APPROVED' : 'REJECTED';
      await tx.query(`UPDATE adjustments SET status = $2, decided_by = $3, decided_at = now(), decision_reason = $4 WHERE id = $1`, [id, status, user.id, b.reason]);
      await audit(tx, user, { action: `ADJUSTMENT_${status}`, entityType: 'adjustment', entityId: id, before: { status: 'PENDING' }, after: { status, effects: a.effects }, reason: b.reason }, req.ip);
      return { ok: true, status };
    });
  });

  // --------------------------------------------- Trust application approval (policy)
  app.post('/api/allocations/:id/approve', async (req) => {
    const user = requirePermission(req, 'adjustments:approve');
    const id = uuid((req.params as { id: string }).id);
    const { reason } = z.object({ reason: Reason }).parse(req.body);
    const a = (await db.query(`SELECT * FROM allocations WHERE id = $1`, [id])).rows[0];
    if (!a) throw new HttpError(404, 'Allocation not found');
    if (a.funding_account !== 'TRUST' || a.authorization_status !== 'RECORDED_IN_CLIO') throw new HttpError(409, 'Only trust applications recorded in Clio can be approved. Proposed applications must first be executed in Clio.');
    await db.query(`UPDATE allocations SET authorization_status = 'RECORDED_AND_APPROVED', authorized_by = $2, authorized_at = now() WHERE id = $1`, [id, user.id]);
    await audit(db, user, { action: 'TRUST_APPLICATION_APPROVED', entityType: 'allocation', entityId: id, before: { authorization: a.authorization_status }, after: { authorization: 'RECORDED_AND_APPROVED' }, reason }, req.ip);
    return { ok: true };
  });

  // --------------------------------------------------------------- Reconciliation
  app.get('/api/reconciliation', async (req) => {
    const user = requirePermission(req, 'reconciliation:view');
    const q = z.object({ status: z.enum(STATUSES).optional(), type: z.string().optional(), includeInfo: z.coerce.boolean().optional() }).parse(req.query);
    const p = await portfolio(db, user, { period: 'all' });
    const all = can(user.role, 'matters:view_all') ? await loadDiscrepancies(db) : p.discrepancies;
    const list = all.filter((d) => (!q.status || d.status === q.status) && (!q.type || d.type === q.type) && (q.includeInfo || d.severity !== 'INFO'));
    const lastRun = (await db.query(`SELECT * FROM reconciliation_runs ORDER BY started_at DESC LIMIT 1`)).rows[0] ?? null;
    const counts = Object.fromEntries(STATUSES.map((s) => [s, all.filter((d) => d.status === s && d.severity !== 'INFO').length]));
    return { discrepancies: list, counts, lastRun };
  });

  app.get('/api/reconciliation/:id', async (req) => {
    const user = requirePermission(req, 'reconciliation:view');
    const id = uuid((req.params as { id: string }).id);
    const d = (await db.query(`SELECT * FROM discrepancies WHERE id = $1`, [id])).rows[0];
    if (!d) throw new HttpError(404, 'Not found');
    if (d.matter_id) await assertMatterInScope(db, user, d.matter_id);
    const events = (await db.query(`SELECT e.*, u.email FROM discrepancy_events e LEFT JOIN users u ON u.id = e.user_id WHERE discrepancy_id = $1 ORDER BY at, e.id`, [id])).rows;
    return { discrepancy: rowToStored(d), events };
  });

  app.post('/api/reconciliation/run', async (req) => {
    const user = requirePermission(req, 'reconciliation:review');
    return runReconciliation(db, user);
  });

  app.post('/api/reconciliation/:id/transition', async (req) => {
    const user = requirePermission(req, 'reconciliation:view');
    const id = uuid((req.params as { id: string }).id);
    const b = z.object({ to: z.enum(STATUSES), reason: Reason }).parse(req.body);
    return transition(db, user, id, b.to, b.reason, (p) => can(user.role, p));
  });
};
