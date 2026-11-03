/**
 * Persisted reconciliation: runs the core engine, upserts discrepancies by fingerprint and
 * drives the review workflow  Detected → Under Review → Approved → Corrected → Verified.
 *
 * Re-running reconciliation never closes a discrepancy. When a condition is no longer
 * detected the row is flagged `currently_detected = false`, but it stays open until a
 * user verifies it. A verified discrepancy whose condition returns with different values
 * is reopened.
 */
import {
  detectDuplicatePayments, reconcile, toCents, toDecimalString, type DetectedDiscrepancy, type StoredDiscrepancy, type TrackerRow,
} from '@levacy/core';
import type { SessionUser } from '../auth/session.js';
import { HttpError } from '../auth/session.js';
import { audit } from '../audit.js';
import type { Db, Queryable } from '../db/pool.js';
import { withTx } from '../db/pool.js';
import { contentHash } from '../repo/ingest.js';
import { buildFinancials, ledgerPolicy, loadDataSet, mapPayment } from '../repo/data.js';

export const STATUSES = ['DETECTED', 'UNDER_REVIEW', 'APPROVED', 'CORRECTED', 'VERIFIED'] as const;
export type DiscrepancyStatus = (typeof STATUSES)[number];

/** Allowed transitions and the permission each requires. */
export const TRANSITIONS: Record<DiscrepancyStatus, Partial<Record<DiscrepancyStatus, 'reconciliation:review' | 'reconciliation:approve'>>> = {
  DETECTED: { UNDER_REVIEW: 'reconciliation:review', VERIFIED: 'reconciliation:approve' /* INFO acknowledgement only */ },
  UNDER_REVIEW: { APPROVED: 'reconciliation:approve', DETECTED: 'reconciliation:review' },
  APPROVED: { CORRECTED: 'reconciliation:approve', UNDER_REVIEW: 'reconciliation:approve' },
  CORRECTED: { VERIFIED: 'reconciliation:approve', UNDER_REVIEW: 'reconciliation:approve' },
  VERIFIED: { UNDER_REVIEW: 'reconciliation:approve' },
};

export async function loadActiveTrackerRows(db: Queryable): Promise<{ rows: TrackerRow[] | undefined; issues: any[] }> {
  const imp = (await db.query(`SELECT id FROM tracker_imports WHERE active ORDER BY imported_at DESC LIMIT 1`)).rows[0];
  if (!imp) return { rows: undefined, issues: [] };
  const rows = (await db.query(`SELECT * FROM tracker_rows WHERE import_id = $1 ORDER BY tab, row_number`, [imp.id])).rows;
  const issues = (await db.query(`SELECT * FROM tracker_issues WHERE import_id = $1`, [imp.id])).rows;
  return {
    rows: rows
      .filter((r) => !r.superseded_fields?.matterNumber)
      .map((r) => {
        const sup = r.superseded_fields ?? {};
        const money = Object.fromEntries(
          Object.entries(r.money as Record<string, string | null>)
            .filter(([k]) => !isSuperseded(sup, k))
            .map(([k, v]) => [k, v === null ? null : toCents(v)]),
        );
        return {
          tab: r.tab, role: r.role, rowNumber: r.row_number, ref: r.ref, monthGroup: r.month_group, matterNumber: r.matter_number,
          clientName: r.client_name, billingType: sup.billingType ? null : r.reported_billing_type, original: r.original, mapped: r.mapped, money, dates: r.dates,
        } as TrackerRow;
      }),
    issues: issues.map((i) => ({ code: i.code, tab: i.tab, ref: i.ref ?? undefined, matterNumber: i.matter_number, message: i.message, values: i.values ?? undefined })),
  };
}

/** Superseding a logical field hides the underlying tracker money fields it is computed from. */
function isSuperseded(sup: Record<string, unknown>, moneyField: string): boolean {
  if (sup[moneyField]) return true;
  if (sup.received && ['initialRetainer', 'paymentMade'].includes(moneyField)) return true;
  if (sup.outstanding && ['outstanding', 'remaining'].includes(moneyField)) return true;
  if (sup.remaining && moneyField === 'remaining') return true;
  return false;
}

export async function runReconciliation(db: Db, user: SessionUser | null) {
  const ds = await loadDataSet(db);
  const matters = buildFinancials(ds, await ledgerPolicy(db));
  const tracker = await loadActiveTrackerRows(db);
  const allPayments = (await db.query('SELECT * FROM payments')).rows.map(mapPayment);
  const duplicates = detectDuplicatePayments(allPayments);
  // Duplicates already marked in the database are reported via their duplicate_of_id.
  for (const p of allPayments) if (p.duplicateOfId) duplicates.duplicates.set(p.id, p.duplicateOfId);
  const detected = reconcile({ matters, trackerRows: tracker.rows, trackerIssues: tracker.issues, duplicates, allPayments });

  return withTx(db, async (tx) => {
    const run = (await tx.query(`INSERT INTO reconciliation_runs(triggered_by) VALUES ($1) RETURNING id`, [user?.id ?? null])).rows[0].id as string;
    let created = 0, reopened = 0, updated = 0;
    const seen = new Set<string>();
    for (const d of detected) {
      if (seen.has(d.fingerprint)) continue;
      seen.add(d.fingerprint);
      const vh = contentHash({ s: d.sourceValues, c: d.calculatedValue, x: d.difference });
      const existing = (await tx.query(`SELECT id, status, values_hash FROM discrepancies WHERE fingerprint = $1`, [d.fingerprint])).rows[0];
      if (!existing) {
        const r = await tx.query(
          `INSERT INTO discrepancies(fingerprint, type, severity, matter_id, matter_number, title, source_values, calculated_value, difference, explanation, proposed_correction, correction_action, evidence, values_hash, last_run_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
          [d.fingerprint, d.type, d.severity, d.matterId, d.matterNumber, d.title, JSON.stringify(d.sourceValues), d.calculatedValue, d.difference, d.explanation, d.proposedCorrection, JSON.stringify(d.correctionAction), JSON.stringify(d.evidence), vh, run],
        );
        await tx.query(`INSERT INTO discrepancy_events(discrepancy_id, user_id, from_status, to_status, reason, after) VALUES ($1,$2,NULL,'DETECTED','Detected by reconciliation run',$3)`, [r.rows[0].id, user?.id ?? null, JSON.stringify(d.sourceValues)]);
        created++;
        continue;
      }
      const reopen = existing.status === 'VERIFIED' && existing.values_hash !== vh;
      await tx.query(
        `UPDATE discrepancies SET severity = $2, title = $3, source_values = $4, calculated_value = $5, difference = $6, explanation = $7, proposed_correction = $8,
           correction_action = $9, evidence = $10, values_hash = $11, currently_detected = TRUE, last_detected_at = now(), last_run_id = $12 ${reopen ? `, status = 'DETECTED'` : ''}
         WHERE id = $1`,
        [existing.id, d.severity, d.title, JSON.stringify(d.sourceValues), d.calculatedValue, d.difference, d.explanation, d.proposedCorrection, JSON.stringify(d.correctionAction), JSON.stringify(d.evidence), vh, run],
      );
      if (reopen) {
        await tx.query(`INSERT INTO discrepancy_events(discrepancy_id, from_status, to_status, reason, after) VALUES ($1,'VERIFIED','DETECTED','Condition re-detected with different values',$2)`, [existing.id, JSON.stringify(d.sourceValues)]);
        reopened++;
      } else updated++;
    }
    const cleared = await tx.query(
      `UPDATE discrepancies SET currently_detected = FALSE WHERE currently_detected AND fingerprint <> ALL($1::text[]) RETURNING id`,
      [[...seen]],
    );
    for (const r of cleared.rows) {
      await tx.query(`INSERT INTO discrepancy_events(discrepancy_id, reason) VALUES ($1, 'Condition no longer detected; remains open until verified')`, [r.id]);
    }
    const stats = { detected: seen.size, created, updated, reopened, noLongerDetected: cleared.rowCount };
    await tx.query(`UPDATE reconciliation_runs SET finished_at = now(), stats = $2 WHERE id = $1`, [run, JSON.stringify(stats)]);
    await audit(tx, user, { action: 'RECONCILIATION_RUN', entityType: 'reconciliation_run', entityId: run, after: stats });
    return { runId: run, ...stats };
  });
}

export function rowToStored(r: any): StoredDiscrepancy {
  return {
    id: r.id, fingerprint: r.fingerprint, type: r.type, severity: r.severity, matterId: r.matter_id, matterNumber: r.matter_number, title: r.title,
    sourceValues: r.source_values, calculatedValue: r.calculated_value, difference: r.difference, explanation: r.explanation,
    proposedCorrection: r.proposed_correction, correctionAction: r.correction_action, evidence: r.evidence, status: r.status,
    currentlyDetected: r.currently_detected, firstDetectedAt: new Date(r.first_detected_at).toISOString(),
  };
}

export async function loadDiscrepancies(db: Queryable, matterIds?: string[]): Promise<StoredDiscrepancy[]> {
  const r = matterIds
    ? await db.query(`SELECT * FROM discrepancies WHERE matter_id = ANY($1::uuid[]) ORDER BY first_detected_at DESC`, [matterIds])
    : await db.query(`SELECT * FROM discrepancies ORDER BY first_detected_at DESC`);
  return r.rows.map(rowToStored);
}

/**
 * Move a discrepancy through the workflow. Records user, timestamp, reason and before/after.
 * CORRECTED applies the approved in-app correction (tracker supersede / duplicate exclusion);
 * Clio-side corrections must be made in Clio and are confirmed by the next sync.
 */
export async function transition(db: Db, user: SessionUser, id: string, to: DiscrepancyStatus, reason: string, can: (p: 'reconciliation:review' | 'reconciliation:approve') => boolean) {
  if (!reason?.trim()) throw new HttpError(400, 'A reason is required');
  return withTx(db, async (tx) => {
    const d = (await tx.query(`SELECT * FROM discrepancies WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!d) throw new HttpError(404, 'Discrepancy not found');
    const perm = TRANSITIONS[d.status as DiscrepancyStatus]?.[to];
    if (!perm) throw new HttpError(409, `Cannot move from ${d.status} to ${to}`);
    if (!can(perm)) throw new HttpError(403, `Permission denied (${perm})`);
    if (d.status === 'DETECTED' && to === 'VERIFIED' && d.severity !== 'INFO') throw new HttpError(409, 'Only informational items can be acknowledged directly');

    const before = { status: d.status };
    let after: Record<string, unknown> = { status: to };
    if (to === 'CORRECTED') {
      after = { ...after, correction: await applyCorrection(tx, user, d, reason) };
    }
    if (to === 'VERIFIED' && d.status === 'CORRECTED') {
      if (d.currently_detected) throw new HttpError(409, 'The condition is still detected. Re-run reconciliation after the correction; verification requires independent confirmation.');
      const corrector = (await tx.query(`SELECT user_id FROM discrepancy_events WHERE discrepancy_id = $1 AND to_status = 'CORRECTED' ORDER BY at DESC LIMIT 1`, [id])).rows[0]?.user_id;
      if (corrector && corrector === user.id) throw new HttpError(409, 'Verification must be performed by a different user than the one who recorded the correction.');
    }
    await tx.query(`UPDATE discrepancies SET status = $2 WHERE id = $1`, [id, to]);
    await tx.query(`INSERT INTO discrepancy_events(discrepancy_id, user_id, from_status, to_status, reason, before, after) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, user.id, d.status, to, reason, JSON.stringify(before), JSON.stringify(after)]);
    await audit(tx, user, { action: 'DISCREPANCY_TRANSITION', entityType: 'discrepancy', entityId: id, before, after, reason });
    return { id, from: d.status, to, ...after };
  });
}

async function applyCorrection(tx: Queryable, user: SessionUser, d: any, reason: string) {
  const a = d.correction_action as DetectedDiscrepancy['correctionAction'];
  switch (a.kind) {
    case 'SUPERSEDE_TRACKER_VALUE': {
      const imp = (await tx.query(`SELECT id FROM tracker_imports WHERE active ORDER BY imported_at DESC LIMIT 1`)).rows[0];
      if (!imp) throw new HttpError(409, 'No active tracker import');
      const r = await tx.query(
        `UPDATE tracker_rows SET superseded_fields = superseded_fields || jsonb_build_object($3::text, jsonb_build_object('by', $4::text, 'at', now(), 'reason', $5::text, 'value', $6::text))
          WHERE import_id = $1 AND ref = $2 RETURNING id`,
        [imp.id, a.trackerRef, a.field, user.email, reason, a.correctValue],
      );
      if (!r.rowCount) throw new HttpError(409, `Tracker row ${a.trackerRef} not found in the active import`);
      return { kind: a.kind, trackerRef: a.trackerRef, field: a.field, note: 'Tracker value superseded in this application only. The Google Sheet is not modified.' };
    }
    case 'EXCLUDE_DUPLICATE': {
      const before = (await tx.query(`SELECT duplicate_of_id FROM payments WHERE id = $1`, [a.paymentId])).rows[0];
      await tx.query(`UPDATE payments SET duplicate_of_id = $2, duplicate_reason = $3, updated_at = now() WHERE id = $1`, [a.paymentId, a.duplicateOf, `Approved exclusion: ${reason}`]);
      await audit(tx, user, { action: 'PAYMENT_MARKED_DUPLICATE', entityType: 'payment', entityId: a.paymentId, before, after: { duplicate_of_id: a.duplicateOf }, reason });
      return { kind: a.kind, paymentId: a.paymentId };
    }
    case 'PROPOSE_TRUST_APPLICATION':
    case 'CORRECT_IN_CLIO':
      return { kind: a.kind, note: 'Attested as corrected in Clio. No transaction was created by this application; the next Clio sync must confirm it before verification.' };
    default:
      return { kind: a.kind };
  }
}

export { toDecimalString };
