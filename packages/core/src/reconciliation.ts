/**
 * Reconciliation engine (Section 9).
 *
 * Compares Clio-reported values, the application ledger and the legacy tracker,
 * and returns discrepancies. Nothing here changes any record: every discrepancy
 * carries source values, the calculated value, the difference, an explanation
 * and a PROPOSED correction that must go through the review workflow.
 */
import type { DuplicateFindings } from './duplicates.js';
import type { MatterFinancials } from './ledger.js';
import { abs, formatUSD, min, toCents, toDecimalString, ZERO, type Cents } from './money.js';
import type { TrackerIssue, TrackerRow } from './tracker/audit.js';
import type { Payment, SourceRef } from './types.js';

export const DISCREPANCY_TYPES = [
  'PAYMENT_MISSING_FROM_TRACKER',
  'TRACKER_PAYMENT_NOT_IN_CLIO',
  'DUPLICATE_PAYMENT',
  'INVOICE_MISSING_FROM_TRACKER',
  'PAYMENT_TREATED_AS_RETAINER',
  'RETAINER_TREATED_AS_INVOICE_PAYMENT',
  'INVOICE_NOT_CREDITED',
  'CREDIT_APPLIED_MORE_THAN_ONCE',
  'INCORRECT_OUTSTANDING_BALANCE',
  'RETAINER_BALANCE_MISMATCH',
  'INCORRECT_MATTER_ASSOCIATION',
  'VOIDED_INVOICE',
  'OVERPAYMENT',
  'REFUND_OR_REVERSAL',
  'NEGATIVE_BALANCE',
  'INCORRECT_EUR_CLASSIFICATION',
  'BILLING_TYPE_MISMATCH',
  'CLIO_TRUST_BALANCE_MISMATCH',
  'UNAUTHORIZED_TRUST_APPLICATION',
  'TRACKER_DATA_QUALITY',
  'LEDGER_IDENTITY_VIOLATION',
] as const;
export type DiscrepancyType = (typeof DISCREPANCY_TYPES)[number];

export const DISCREPANCY_LABELS: Record<DiscrepancyType, string> = {
  PAYMENT_MISSING_FROM_TRACKER: 'Payment missing from tracker',
  TRACKER_PAYMENT_NOT_IN_CLIO: 'Tracker payment not found in Clio',
  DUPLICATE_PAYMENT: 'Duplicate payment',
  INVOICE_MISSING_FROM_TRACKER: 'Invoice missing from tracker',
  PAYMENT_TREATED_AS_RETAINER: 'Payment incorrectly treated as retainer',
  RETAINER_TREATED_AS_INVOICE_PAYMENT: 'Retainer incorrectly treated as invoice payment',
  INVOICE_NOT_CREDITED: 'Invoice not credited despite available funds',
  CREDIT_APPLIED_MORE_THAN_ONCE: 'Credit applied more than once',
  INCORRECT_OUTSTANDING_BALANCE: 'Incorrect outstanding balance',
  RETAINER_BALANCE_MISMATCH: 'Retainer balance mismatch',
  INCORRECT_MATTER_ASSOCIATION: 'Incorrect matter association',
  VOIDED_INVOICE: 'Voided / deleted invoice',
  OVERPAYMENT: 'Overpayment',
  REFUND_OR_REVERSAL: 'Refund or payment reversal',
  NEGATIVE_BALANCE: 'Negative balance',
  INCORRECT_EUR_CLASSIFICATION: 'Incorrect earned-upon-receipt classification',
  BILLING_TYPE_MISMATCH: 'Billing type mismatch',
  CLIO_TRUST_BALANCE_MISMATCH: 'Clio trust balance mismatch',
  UNAUTHORIZED_TRUST_APPLICATION: 'Unauthorised / unrecorded trust application',
  TRACKER_DATA_QUALITY: 'Tracker data quality',
  LEDGER_IDENTITY_VIOLATION: 'Ledger identity violation',
};

export type Severity = 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';

export type CorrectionAction =
  | { kind: 'PROPOSE_TRUST_APPLICATION'; amount: string; invoiceIds: string[] }
  | { kind: 'RECLASSIFY_PAYMENT'; paymentId: string; suggested?: string }
  | { kind: 'SUPERSEDE_TRACKER_VALUE'; trackerRef: string; field: string; correctValue: string | null }
  | { kind: 'EXCLUDE_DUPLICATE'; paymentId: string; duplicateOf: string }
  | { kind: 'CORRECT_IN_CLIO'; instruction: string }
  | { kind: 'VERIFY_ARRANGEMENT'; matterId: string }
  | { kind: 'ADJUSTMENT'; effects: Record<string, string> }
  | { kind: 'NONE' };

export interface SourceValue {
  source: 'CLIO' | 'LEDGER' | 'TRACKER';
  label: string;
  /** Decimal string for money, otherwise free text. */
  value: string;
}

export interface DetectedDiscrepancy {
  fingerprint: string;
  type: DiscrepancyType;
  severity: Severity;
  matterId: string | null;
  matterNumber: string | null;
  title: string;
  sourceValues: SourceValue[];
  /** The value this application calculates from source transactions (decimal string). */
  calculatedValue: string | null;
  /** Reported − calculated (decimal string). */
  difference: string | null;
  explanation: string;
  proposedCorrection: string;
  correctionAction: CorrectionAction;
  evidence: SourceRef[];
}

export interface ReconciliationInput {
  matters: MatterFinancials[];
  /** Tracker rows still in force (superseded rows are excluded by the caller). Omit if no tracker imported. */
  trackerRows?: TrackerRow[];
  trackerIssues?: TrackerIssue[];
  duplicates?: DuplicateFindings;
  allPayments?: Payment[];
}

const COMPARE_ROLES = new Set(['EUR_SUMMARY', 'PAID', 'FOLLOW_UP_INVOICES', 'EUR_LIST', 'FLAT_FEE_LIST', 'UNPAID_LIST', 'LOST_LEADS_AMOUNTS']);

/** What the tracker row reports as received from the client. */
export function trackerReceived(row: TrackerRow): Cents | null {
  const m = row.money;
  switch (row.role) {
    case 'EUR_SUMMARY':
    case 'PAID': {
      if (m.initialRetainer == null && m.paymentMade == null) return null;
      return (m.initialRetainer ?? ZERO) + (m.paymentMade ?? ZERO);
    }
    case 'EUR_LIST':
    case 'FLAT_FEE_LIST':
    case 'UNPAID_LIST':
    case 'LOST_LEADS_AMOUNTS':
      return m.paymentMade ?? m.initialRetainer ?? null;
    default:
      return null;
  }
}

/** What the tracker row reports as owed by the client. */
export function trackerOutstanding(row: TrackerRow): Cents | null {
  const m = row.money;
  if (m.outstanding != null) return m.outstanding;
  if (['FLAT_FEE_LIST', 'UNPAID_LIST', 'LOST_LEADS_AMOUNTS'].includes(row.role)) return m.remaining ?? null;
  return null;
}

/** What the tracker row reports as remaining retainer. */
export function trackerRemainingRetainer(row: TrackerRow): Cents | null {
  if (['EUR_SUMMARY', 'PAID', 'EUR_LIST'].includes(row.role)) return row.money.remaining ?? null;
  return null;
}

const d = toDecimalString;

export function reconcile(input: ReconciliationInput): DetectedDiscrepancy[] {
  const out: DetectedDiscrepancy[] = [];
  const byNumber = new Map(input.matters.map((m) => [m.matter.matterNumber, m]));
  const trackerByMatter = new Map<string, TrackerRow[]>();
  const tracker = input.trackerRows?.filter((r) => COMPARE_ROLES.has(r.role));
  for (const r of tracker ?? []) {
    if (!r.matterNumber) continue;
    trackerByMatter.set(r.matterNumber, [...(trackerByMatter.get(r.matterNumber) ?? []), r]);
  }

  const push = (x: DetectedDiscrepancy) => out.push(x);

  for (const mf of input.matters) {
    const { matter, balances: b, arrangement } = mf;
    const base = { matterId: matter.id, matterNumber: matter.matterNumber };
    const L = (label: string, v: Cents): SourceValue => ({ source: 'LEDGER', label, value: d(v) });

    // --- Ledger integrity ----------------------------------------------------
    for (const v of mf.identityViolations) {
      push({ ...base, fingerprint: `LEDGER_IDENTITY_VIOLATION|${matter.id}|${v.split(':')[0]}`, type: 'LEDGER_IDENTITY_VIOLATION', severity: 'HIGH',
        title: 'Ledger identity violated', sourceValues: [], calculatedValue: null, difference: null, explanation: v,
        proposedCorrection: 'Engineering review required; figures for this matter must not be relied on.', correctionAction: { kind: 'NONE' }, evidence: [] });
    }

    // --- Negative balances ---------------------------------------------------
    const negatives: Array<[keyof typeof b, string]> = [
      ['trustBalance', 'Trust / retainer funds'],
      ['unappliedFunds', 'Unapplied funds'],
      ['unclassifiedFunds', 'Unclassified funds'],
      ['earnedFees', 'Earned fees'],
    ];
    for (const [k, label] of negatives) {
      if (b[k] < ZERO) {
        push({ ...base, fingerprint: `NEGATIVE_BALANCE|${matter.id}|${k}`, type: 'NEGATIVE_BALANCE', severity: k === 'trustBalance' ? 'HIGH' : 'MEDIUM',
          title: `${label} balance is negative`, sourceValues: [L(label, b[k])], calculatedValue: d(b[k]), difference: d(b[k]),
          explanation: `${label} for matter ${matter.matterNumber} calculates to ${formatUSD(b[k])}. ${k === 'trustBalance' ? 'Trust funds applied or refunded exceed recorded trust deposits — a deposit may be missing from Clio, or funds were applied from another matter.' : 'More was applied or refunded than was received under this treatment.'}`,
          proposedCorrection: 'Locate the missing deposit or the mis-posted application in Clio and correct it there; then re-sync.',
          correctionAction: { kind: 'CORRECT_IN_CLIO', instruction: `Review ${label.toLowerCase()} transactions on matter ${matter.matterNumber}.` }, evidence: [matter.source] });
      }
    }

    // --- Overpayment ---------------------------------------------------------
    for (const inv of mf.invoices) {
      if (inv.balance < ZERO && inv.status !== 'Void') {
        push({ ...base, fingerprint: `OVERPAYMENT|invoice:${inv.invoiceId}`, type: 'OVERPAYMENT', severity: 'MEDIUM',
          title: `Invoice ${inv.number} is overpaid`, sourceValues: [L('Invoice total', inv.total), L('Applied', inv.applied), L('Credited', inv.credited)],
          calculatedValue: d(inv.balance), difference: d(inv.balance),
          explanation: `Payments and credits applied to invoice ${inv.number} exceed its total by ${formatUSD(-inv.balance)}.`,
          proposedCorrection: 'Confirm whether the excess should be refunded, held as client credit, or re-allocated to another invoice; correct allocations in Clio.',
          correctionAction: { kind: 'CORRECT_IN_CLIO', instruction: `Re-allocate ${formatUSD(-inv.balance)} on invoice ${inv.number}.` }, evidence: [inv.source] });
      }
    }

    // --- Credits applied more than once -------------------------------------
    const appEntries = mf.entries.filter((e) => e.type === 'PAYMENT_APPLIED' || e.type === 'TRUST_APPLIED' || e.type === 'CREDIT_NOTE');
    const seen = new Map<string, typeof appEntries>();
    for (const e of appEntries) {
      const amt = (e.effects.paymentsApplied ?? e.effects.creditsApplied ?? ZERO).toString();
      const k = `${e.type}|${e.invoiceId}|${e.paymentId ?? ''}|${amt}|${e.date}`;
      seen.set(k, [...(seen.get(k) ?? []), e]);
    }
    for (const [k, list] of seen) {
      if (list.length < 2) continue;
      const amount = list[0]!.effects.paymentsApplied ?? list[0]!.effects.creditsApplied ?? ZERO;
      push({ ...base, fingerprint: `CREDIT_APPLIED_MORE_THAN_ONCE|${matter.id}|${k}`, type: 'CREDIT_APPLIED_MORE_THAN_ONCE', severity: 'HIGH',
        title: 'Same application recorded more than once', sourceValues: [{ source: 'CLIO', label: 'Identical applications', value: String(list.length) }, L('Each', amount)],
        calculatedValue: d(amount), difference: d(amount * BigInt(list.length - 1)),
        explanation: `${list.length} identical applications of ${formatUSD(amount)} on ${list[0]!.date} to the same invoice. One or more may be a duplicate.`,
        proposedCorrection: 'Confirm in Clio whether more than one application is genuine; void the duplicate application in Clio.',
        correctionAction: { kind: 'CORRECT_IN_CLIO', instruction: 'Void duplicate application(s).' }, evidence: list.flatMap((e) => e.sources) });
    }

    // --- Clio balance vs ledger ----------------------------------------------
    for (const inv of mf.invoices) {
      if (inv.clioBalance === undefined || inv.status === 'Draft') continue;
      const ledgerBal = inv.status === 'Void' ? ZERO : inv.balance;
      if (inv.clioBalance !== ledgerBal) {
        push({ ...base, fingerprint: `INCORRECT_OUTSTANDING_BALANCE|clio-invoice:${inv.invoiceId}`, type: 'INCORRECT_OUTSTANDING_BALANCE', severity: 'HIGH',
          title: `Invoice ${inv.number}: Clio balance differs from ledger`,
          sourceValues: [{ source: 'CLIO', label: 'Clio balance', value: d(inv.clioBalance) }, L('Ledger balance', ledgerBal)],
          calculatedValue: d(ledgerBal), difference: d(inv.clioBalance - ledgerBal),
          explanation: 'The balance Clio reports does not match total − recorded applications − credits. An allocation or credit may be missing from the synchronised data, or was recorded outside the supported API.',
          proposedCorrection: 'Re-run a full sync for this matter; if the difference persists, import the missing allocation via controlled CSV or correct in Clio.',
          correctionAction: { kind: 'CORRECT_IN_CLIO', instruction: `Compare invoice ${inv.number} payment history in Clio.` }, evidence: [inv.source] });
      }
    }
    if (matter.clioTrustBalance !== undefined && matter.clioTrustBalance !== b.trustBalance) {
      push({ ...base, fingerprint: `CLIO_TRUST_BALANCE_MISMATCH|${matter.id}`, type: 'CLIO_TRUST_BALANCE_MISMATCH', severity: 'HIGH',
        title: 'Trust balance differs from Clio', sourceValues: [{ source: 'CLIO', label: 'Clio trust balance', value: d(matter.clioTrustBalance) }, L('Ledger trust balance', b.trustBalance)],
        calculatedValue: d(b.trustBalance), difference: d(matter.clioTrustBalance - b.trustBalance),
        explanation: 'Trust balance recomputed from deposits, applications and refunds does not equal the balance Clio reports. A trust transaction may be unclassified (held for review), missing, or mis-associated.',
        proposedCorrection: 'Resolve pending classifications on this matter, then compare the Clio trust ledger line by line.',
        correctionAction: { kind: 'CORRECT_IN_CLIO', instruction: 'Compare Clio matter trust ledger.' }, evidence: [matter.source] });
    }

    // --- Invoice not credited despite available funds ------------------------
    const retainerArrangement = arrangement?.status === 'APPROVED' && (arrangement.classification === 'ADVANCE_RETAINER_HOURLY' || (arrangement.classification === 'HYBRID' && arrangement.hybridRules?.retainerAmount !== undefined));
    if (retainerArrangement && b.trustBalance > ZERO && b.arOutstanding > ZERO) {
      const amount = min(b.trustBalance, b.arOutstanding);
      const open = mf.invoices.filter((i) => i.balance > ZERO && i.status !== 'Void' && i.status !== 'Draft');
      push({ ...base, fingerprint: `INVOICE_NOT_CREDITED|${matter.id}`, type: 'INVOICE_NOT_CREDITED', severity: 'MEDIUM',
        title: 'Open invoice(s) with retainer funds available', sourceValues: [L('Available retainer', b.trustBalance), L('Outstanding invoices', b.arOutstanding)],
        calculatedValue: d(amount), difference: null,
        explanation: `${formatUSD(b.trustBalance)} is held in trust under an advance-retainer arrangement while ${formatUSD(b.arOutstanding)} is outstanding on invoice(s) ${open.map((i) => i.number).join(', ')}. No application has been recorded.`,
        proposedCorrection: `If authorised by the responsible attorney, apply ${formatUSD(amount)} from trust in Clio. This application does NOT perform the transfer; the next sync will record it.`,
        correctionAction: { kind: 'PROPOSE_TRUST_APPLICATION', amount: d(amount), invoiceIds: open.map((i) => i.invoiceId) }, evidence: open.map((i) => i.source) });
    }

    // --- Unauthorised trust applications ------------------------------------
    for (const a of mf.unpostedTrustApplications) {
      push({ ...base, fingerprint: `UNAUTHORIZED_TRUST_APPLICATION|alloc:${a.id}`, type: 'UNAUTHORIZED_TRUST_APPLICATION', severity: a.authorization === 'PROPOSED' ? 'LOW' : 'HIGH',
        title: a.authorization === 'PROPOSED' ? 'Proposed trust application (not executed)' : 'Trust application lacks required authorisation',
        sourceValues: [{ source: 'CLIO', label: 'Application amount', value: d(a.amount) }, { source: 'CLIO', label: 'Authorisation', value: a.authorization }],
        calculatedValue: '0.00', difference: d(a.amount),
        explanation: 'Trust funds are applied to an invoice in the ledger only when the transaction is recorded and authorised. This application has not affected any balance.',
        proposedCorrection: a.authorization === 'PROPOSED' ? 'Execute in Clio after attorney authorisation, then re-sync.' : 'Billing manager approval required before this application posts.',
        correctionAction: { kind: 'NONE' }, evidence: [a.source] });
    }

    // --- Cross-matter allocations --------------------------------------------
    for (const a of mf.crossMatterAllocations) {
      push({ ...base, fingerprint: `INCORRECT_MATTER_ASSOCIATION|alloc:${a.id}`, type: 'INCORRECT_MATTER_ASSOCIATION', severity: 'HIGH',
        title: 'Allocation links records on different matters', sourceValues: [{ source: 'CLIO', label: 'Allocation amount', value: d(a.amount) }],
        calculatedValue: null, difference: null,
        explanation: 'A payment from one matter is applied to an invoice on another matter (or the referenced payment/invoice is missing). The allocation has not been posted to either ledger.',
        proposedCorrection: 'Confirm the correct matter in Clio and re-allocate; if the cross-matter application is intended, record client authorisation.',
        correctionAction: { kind: 'CORRECT_IN_CLIO', instruction: 'Correct matter association for allocation.' }, evidence: [a.source] });
    }

    // --- Voided invoices -----------------------------------------------------
    for (const inv of mf.invoices.filter((i) => i.status === 'Void')) {
      const trows = trackerByMatter.get(matter.matterNumber) ?? [];
      const trackerOwed = trows.map(trackerOutstanding).find((v) => v !== null && v > ZERO) ?? null;
      const problem = inv.applied > ZERO || trackerOwed !== null;
      push({ ...base, fingerprint: `VOIDED_INVOICE|invoice:${inv.invoiceId}`, type: 'VOIDED_INVOICE', severity: problem ? 'MEDIUM' : 'INFO',
        title: `Invoice ${inv.number} is voided/deleted in Clio`,
        sourceValues: [{ source: 'CLIO', label: 'Original total', value: d(inv.total) }, L('Applied before void', inv.applied), ...(trackerOwed !== null ? [{ source: 'TRACKER' as const, label: 'Tracker outstanding', value: d(trackerOwed) }] : [])],
        calculatedValue: '0.00', difference: trackerOwed !== null ? d(trackerOwed) : null,
        explanation: `The invoice charge is reversed by a dated reversal entry; history is preserved.${inv.applied > ZERO ? ` ${formatUSD(inv.applied)} remains applied to the voided invoice.` : ''}${trackerOwed !== null ? ' The tracker still reports an outstanding balance for this matter.' : ''}`,
        proposedCorrection: problem ? 'Re-allocate any applied funds in Clio and mark the tracker value as superseded.' : 'No action required; confirm void was intended.',
        correctionAction: { kind: problem ? 'CORRECT_IN_CLIO' : 'NONE', instruction: `Review voided invoice ${inv.number}.` } as CorrectionAction, evidence: [inv.source] });
    }

    // --- Refunds / reversals -------------------------------------------------
    for (const e of mf.entries.filter((x) => x.type === 'REFUND' || x.type === 'REVERSAL')) {
      const amt = e.type === 'REFUND' ? e.effects.refunds ?? ZERO : -(e.effects.cashReceived ?? ZERO);
      push({ ...base, fingerprint: `REFUND_OR_REVERSAL|${e.key}`, type: 'REFUND_OR_REVERSAL', severity: e.warnings?.length ? 'MEDIUM' : 'INFO',
        title: e.type === 'REFUND' ? 'Refund recorded' : 'Payment reversal recorded', sourceValues: [{ source: 'CLIO', label: 'Amount', value: d(amt) }],
        calculatedValue: d(amt), difference: null, explanation: `${e.description}.${e.warnings?.length ? ' ' + e.warnings.join(' ') : ''}`,
        proposedCorrection: e.warnings?.length ? 'Confirm accounting treatment of the refund/reversal.' : 'Confirm the tracker reflects this refund/reversal.',
        correctionAction: { kind: 'NONE' }, evidence: e.sources });
    }

    // --- EUR matters with time-based invoices -------------------------------
    if (arrangement?.status === 'APPROVED' && arrangement.classification === 'EARNED_UPON_RECEIPT') {
      const w = mf.warnings.find((x) => x.includes('time-based invoice'));
      if (w) {
        push({ ...base, fingerprint: `INCORRECT_EUR_CLASSIFICATION|${matter.id}|time-invoice`, type: 'INCORRECT_EUR_CLASSIFICATION', severity: 'HIGH',
          title: 'Time-based invoice on earned-upon-receipt matter', sourceValues: [L('Outstanding receivable', b.arOutstanding)], calculatedValue: null, difference: null,
          explanation: `${w} Time recorded on an EUR matter measures work against the agreed scope and does not by itself create a second receivable.`,
          proposedCorrection: 'Attorney to confirm whether the invoice is for work outside the EUR scope (keep) or duplicates the EUR fee (void in Clio).',
          correctionAction: { kind: 'VERIFY_ARRANGEMENT', matterId: matter.id }, evidence: [matter.source] });
      }
    }

    // --- Tracker comparisons -------------------------------------------------
    if (!input.trackerRows) continue;
    const rows = trackerByMatter.get(matter.matterNumber) ?? [];
    const netCash = b.cashReceived - b.refunds;

    if (rows.length === 0) {
      for (const inv of mf.invoices.filter((i) => i.balance > ZERO && i.status !== 'Void' && i.status !== 'Draft')) {
        push({ ...base, fingerprint: `INVOICE_MISSING_FROM_TRACKER|invoice:${inv.invoiceId}`, type: 'INVOICE_MISSING_FROM_TRACKER', severity: 'MEDIUM',
          title: `Unpaid invoice ${inv.number} not in tracker`, sourceValues: [{ source: 'CLIO', label: 'Invoice balance', value: d(inv.balance) }, { source: 'TRACKER', label: 'Tracker', value: 'not listed' }],
          calculatedValue: d(inv.balance), difference: d(-inv.balance),
          explanation: `Invoice ${inv.number} has an outstanding balance of ${formatUSD(inv.balance)} but matter ${matter.matterNumber} does not appear on any tracker tab.`,
          proposedCorrection: 'No tracker change required once the application is the system of record; confirm the receivable is being followed up.',
          correctionAction: { kind: 'NONE' }, evidence: [inv.source] });
      }
      if (netCash > ZERO && mf.invoices.length === 0) {
        push({ ...base, fingerprint: `PAYMENT_MISSING_FROM_TRACKER|matter:${matter.id}`, type: 'PAYMENT_MISSING_FROM_TRACKER', severity: 'MEDIUM',
          title: 'Payments on matter not in tracker', sourceValues: [L('Payments received', netCash), { source: 'TRACKER', label: 'Tracker', value: 'not listed' }],
          calculatedValue: d(netCash), difference: d(-netCash), explanation: `Matter ${matter.matterNumber} has ${formatUSD(netCash)} of recorded payments but is not on the tracker.`,
          proposedCorrection: 'Confirm classification of the payments in the review queue.', correctionAction: { kind: 'NONE' }, evidence: [matter.source] });
      }
      continue;
    }

    for (const row of rows) {
      const tv = (label: string, v: Cents): SourceValue => ({ source: 'TRACKER', label: `${label} (${row.ref})`, value: d(v) });
      const ev: SourceRef[] = [{ system: 'TRACKER', recordType: 'tracker_row', recordId: row.ref }];
      const eur = arrangement?.classification === 'EARNED_UPON_RECEIPT';

      // Billing type vs verified arrangement
      if (arrangement?.status === 'APPROVED' && row.billingType) {
        const expected = { ADVANCE_RETAINER_HOURLY: ['RETAINER', 'HOURLY'], EARNED_UPON_RECEIPT: ['EARNED_UPON_RECEIPT'], FLAT_FEE: ['FLAT_FEE'], HOURLY_NO_RETAINER: ['HOURLY'], HYBRID: ['RETAINER', 'HOURLY', 'FLAT_FEE', 'EARNED_UPON_RECEIPT', 'OTHER'] }[arrangement.classification];
        if (!expected.includes(row.billingType)) {
          const eurInvolved = row.billingType === 'EARNED_UPON_RECEIPT' || eur;
          push({ ...base, fingerprint: `${eurInvolved ? 'INCORRECT_EUR_CLASSIFICATION' : 'BILLING_TYPE_MISMATCH'}|${row.ref}|type`, type: eurInvolved ? 'INCORRECT_EUR_CLASSIFICATION' : 'BILLING_TYPE_MISMATCH', severity: 'HIGH',
            title: `Tracker billing type "${String(row.mapped.billingType)}" conflicts with verified arrangement`, sourceValues: [{ source: 'TRACKER', label: `Billing type (${row.ref})`, value: String(row.mapped.billingType) }, { source: 'LEDGER', label: 'Verified arrangement', value: arrangement.classification }],
            calculatedValue: null, difference: null, explanation: 'The tracker categorises this matter differently from the verified fee arrangement; tracker-derived balances for this row are unreliable.',
            proposedCorrection: 'Mark the tracker billing type as superseded by the verified arrangement.', correctionAction: { kind: 'SUPERSEDE_TRACKER_VALUE', trackerRef: row.ref, field: 'billingType', correctValue: arrangement.classification }, evidence: ev });
        }
      }

      // Received
      const tRecv = trackerReceived(row);
      if (tRecv !== null && tRecv !== netCash) {
        const missing = netCash > tRecv;
        const hasRefunds = b.refunds > ZERO || mf.entries.some((e) => e.type === 'REVERSAL');
        const retainerCountedTwice = !missing && b.retainerConsumed > ZERO && tRecv - netCash === b.retainerConsumed;
        const type: DiscrepancyType = missing ? 'PAYMENT_MISSING_FROM_TRACKER' : retainerCountedTwice ? 'RETAINER_TREATED_AS_INVOICE_PAYMENT' : hasRefunds ? 'REFUND_OR_REVERSAL' : 'TRACKER_PAYMENT_NOT_IN_CLIO';
        push({ ...base, fingerprint: `${type}|${row.ref}|received`, type, severity: 'MEDIUM',
          title: missing ? 'Tracker understates payments received' : retainerCountedTwice ? 'Retainer application counted again as a payment' : 'Tracker reports payments not recorded in Clio',
          sourceValues: [tv('Reported received', tRecv), L('Received per Clio (net of refunds)', netCash)], calculatedValue: d(netCash), difference: d(tRecv - netCash),
          explanation: retainerCountedTwice
            ? `The tracker reports ${formatUSD(tRecv)} received: the ${formatUSD(netCash)} retainer plus the ${formatUSD(b.retainerConsumed)} applied from that retainer to invoices. The application is not new money — the retainer has been counted twice and collections are overstated by ${formatUSD(b.retainerConsumed)}.`
            : missing
            ? `Clio records ${formatUSD(netCash)} received (net), the tracker row reports ${formatUSD(tRecv)}. ${formatUSD(netCash - tRecv)} of payments are missing from the tracker.`
            : `The tracker row reports ${formatUSD(tRecv)} received but Clio records ${formatUSD(netCash)}.${hasRefunds ? ' A refund or reversal on this matter may not be reflected in the tracker.' : ' A payment may be missing from Clio, recorded on another matter, or double-counted in the tracker (e.g. retainer counted again as a payment).'}`,
          proposedCorrection: missing ? 'Supersede tracker value with the ledger figure.' : 'Locate the payment in Clio; if not found, supersede the tracker value.',
          correctionAction: { kind: 'SUPERSEDE_TRACKER_VALUE', trackerRef: row.ref, field: 'received', correctValue: d(netCash) }, evidence: ev });
      }

      // Outstanding
      const tOwed = trackerOutstanding(row);
      if (tOwed !== null && tOwed !== b.arOutstanding) {
        const eurIssue = eur && tOwed > ZERO && b.arOutstanding === ZERO;
        const type: DiscrepancyType = eurIssue ? 'INCORRECT_EUR_CLASSIFICATION' : 'INCORRECT_OUTSTANDING_BALANCE';
        push({ ...base, fingerprint: `${type}|${row.ref}|outstanding`, type, severity: 'HIGH',
          title: eurIssue ? 'Tracker reports amount owed on earned-upon-receipt fee' : 'Tracker outstanding balance differs from ledger',
          sourceValues: [tv('Reported outstanding', tOwed), L('Outstanding receivables (ledger)', b.arOutstanding)], calculatedValue: d(b.arOutstanding), difference: d(tOwed - b.arOutstanding),
          explanation: eurIssue
            ? `The tracker shows ${formatUSD(tOwed)} outstanding, computed as fee − time recorded. Under the verified earned-upon-receipt arrangement, time recorded does not create a receivable; no invoice is outstanding.`
            : `The tracker reports ${formatUSD(tOwed)} outstanding; issued invoices less recorded applications and credits total ${formatUSD(b.arOutstanding)}.`,
          proposedCorrection: 'Supersede the tracker value with the ledger figure.',
          correctionAction: { kind: 'SUPERSEDE_TRACKER_VALUE', trackerRef: row.ref, field: 'outstanding', correctValue: d(b.arOutstanding) }, evidence: ev });
      }

      // Remaining retainer
      const tRem = trackerRemainingRetainer(row);
      if (tRem !== null && tRem !== b.trustBalance) {
        const eurIssue = eur && tRem > ZERO;
        const retainerWrong = !eur && arrangement?.status === 'APPROVED' && (arrangement.classification === 'FLAT_FEE' || arrangement.classification === 'HOURLY_NO_RETAINER') && tRem > ZERO;
        const type: DiscrepancyType = eurIssue ? 'INCORRECT_EUR_CLASSIFICATION' : retainerWrong ? 'PAYMENT_TREATED_AS_RETAINER' : 'RETAINER_BALANCE_MISMATCH';
        push({ ...base, fingerprint: `${type}|${row.ref}|remaining`, type, severity: 'HIGH',
          title: eurIssue ? 'Tracker shows refundable remainder on earned-upon-receipt fee' : retainerWrong ? 'Payment treated as retainer in tracker' : 'Remaining retainer differs from trust ledger',
          sourceValues: [tv('Reported remaining', tRem), L('Retainer funds available (trust)', b.trustBalance)], calculatedValue: d(b.trustBalance), difference: d(tRem - b.trustBalance),
          explanation: eurIssue
            ? `The tracker shows ${formatUSD(tRem)} "remaining" (fee − time). The fee was earned on receipt under the verified arrangement; no trust funds are held. Work utilisation is ${mf.workUtilization ? formatUSD(mf.workUtilization.timeValue) + ' of ' + formatUSD(mf.workUtilization.feeAmount) : 'n/a'} — informational only.`
            : retainerWrong
              ? `The tracker reports ${formatUSD(tRem)} of remaining retainer, but the verified arrangement (${arrangement!.classification}) has no retainer component.`
              : `The tracker reports ${formatUSD(tRem)} remaining; trust deposits less authorised applications and refunds total ${formatUSD(b.trustBalance)}.`,
          proposedCorrection: 'Supersede the tracker value with the ledger figure.',
          correctionAction: { kind: 'SUPERSEDE_TRACKER_VALUE', trackerRef: row.ref, field: 'remaining', correctValue: d(b.trustBalance) }, evidence: ev });
      }

      // Retainer treated as invoice payment
      const initialIsRetainer = mf.initialPaymentId && mf.classifications.find((c) => c.paymentId === mf.initialPaymentId)?.classification === 'INITIAL_RETAINER';
      if (initialIsRetainer && (row.money.initialRetainer ?? ZERO) === ZERO && (row.money.paymentMade ?? ZERO) >= (mf.initialPayment ?? ZERO) && (row.money.paymentMade ?? ZERO) > ZERO) {
        push({ ...base, fingerprint: `RETAINER_TREATED_AS_INVOICE_PAYMENT|${row.ref}`, type: 'RETAINER_TREATED_AS_INVOICE_PAYMENT', severity: 'HIGH',
          title: 'Retainer recorded as invoice payment in tracker', sourceValues: [tv('Reported payment', row.money.paymentMade!), L('Initial retainer (trust)', mf.initialPayment!)],
          calculatedValue: d(mf.initialPayment!), difference: null,
          explanation: 'The initial trust retainer appears in the tracker as a payment against invoices, with no retainer recorded. This overstates collections applied and understates available retainer.',
          proposedCorrection: 'Supersede the tracker payment value; retainer funds are applied only by recorded trust applications.',
          correctionAction: { kind: 'SUPERSEDE_TRACKER_VALUE', trackerRef: row.ref, field: 'paymentMade', correctValue: d(b.paymentsApplied) }, evidence: ev });
      }

      // Client name mismatch
      if (row.clientName && !namesCompatible(row.clientName, matter.clientName)) {
        push({ ...base, fingerprint: `INCORRECT_MATTER_ASSOCIATION|${row.ref}|client`, type: 'INCORRECT_MATTER_ASSOCIATION', severity: 'MEDIUM',
          title: 'Tracker client does not match Clio matter client', sourceValues: [{ source: 'TRACKER', label: `Client (${row.ref})`, value: row.clientName }, { source: 'CLIO', label: 'Matter client', value: matter.clientName }],
          calculatedValue: null, difference: null, explanation: `Tracker row ${row.ref} references matter ${matter.matterNumber} but names a different client.`,
          proposedCorrection: 'Confirm the matter number on the tracker row.', correctionAction: { kind: 'NONE' }, evidence: ev });
      }
    }
  }

  // --- Tracker rows whose matter number is not in Clio ----------------------
  for (const r of tracker ?? []) {
    if (r.matterNumber && !byNumber.has(r.matterNumber)) {
      push({ fingerprint: `INCORRECT_MATTER_ASSOCIATION|${r.ref}|not-in-clio`, type: 'INCORRECT_MATTER_ASSOCIATION', severity: 'MEDIUM', matterId: null, matterNumber: r.matterNumber,
        title: `Tracker matter ${r.matterNumber} not found in Clio`, sourceValues: [{ source: 'TRACKER', label: `Matter (${r.ref})`, value: String(r.mapped.matterText ?? '') }],
        calculatedValue: null, difference: null, explanation: 'The matter number on this tracker row does not exist in the synchronised Clio data (deleted, merged, mistyped, or not yet synced).',
        proposedCorrection: 'Confirm the matter in Clio; correct or supersede the tracker row.', correctionAction: { kind: 'SUPERSEDE_TRACKER_VALUE', trackerRef: r.ref, field: 'matterNumber', correctValue: null },
        evidence: [{ system: 'TRACKER', recordType: 'tracker_row', recordId: r.ref }] });
    }
  }

  // --- Tracker data quality --------------------------------------------------
  for (const i of input.trackerIssues ?? []) {
    if (i.code === 'UNMAPPED_COLUMN') continue;
    const m = i.matterNumber ? byNumber.get(i.matterNumber) : undefined;
    push({ fingerprint: `TRACKER_DATA_QUALITY|${i.code}|${i.ref ?? i.tab}`, type: 'TRACKER_DATA_QUALITY', severity: i.code.startsWith('FORMULA') || i.code === 'CONFLICTING_TABS' || i.code === 'EUR_REMAINDER_REPORTED' ? 'MEDIUM' : 'LOW',
      matterId: m?.matter.id ?? null, matterNumber: i.matterNumber ?? null, title: `Tracker: ${i.code.replace(/_/g, ' ').toLowerCase()}`,
      sourceValues: Object.entries(i.values ?? {}).map(([label, value]) => ({ source: 'TRACKER' as const, label, value })),
      calculatedValue: null, difference: null, explanation: i.message, proposedCorrection: 'Historical tracker data issue. Do not import this value; mark as reviewed once acknowledged.',
      correctionAction: { kind: 'NONE' }, evidence: [{ system: 'TRACKER', recordType: 'tracker_row', recordId: i.ref ?? i.tab }] });
  }

  // --- Duplicates ------------------------------------------------------------
  const payById = new Map((input.allPayments ?? []).map((p) => [p.id, p]));
  for (const [dup, of] of input.duplicates?.duplicates ?? []) {
    const p = payById.get(dup);
    const m = input.matters.find((x) => x.matter.id === p?.matterId);
    push({ fingerprint: `DUPLICATE_PAYMENT|${dup}`, type: 'DUPLICATE_PAYMENT', severity: 'LOW', matterId: m?.matter.id ?? null, matterNumber: m?.matter.matterNumber ?? null,
      title: 'Duplicate imported payment excluded', sourceValues: p ? [{ source: p.source.system === 'CLIO' ? 'CLIO' : 'TRACKER', label: `Duplicate (${p.source.system} ${p.source.recordId})`, value: d(p.amount) }] : [],
      calculatedValue: '0.00', difference: p ? d(p.amount) : null, explanation: `Record ${dup} duplicates ${of} (Clio record takes precedence). It is excluded from collections and balances.`,
      proposedCorrection: 'Confirm exclusion.', correctionAction: { kind: 'EXCLUDE_DUPLICATE', paymentId: dup, duplicateOf: of }, evidence: p ? [p.source] : [] });
  }
  for (const pair of input.duplicates?.possible ?? []) {
    const p = payById.get(pair.b);
    const m = input.matters.find((x) => x.matter.id === p?.matterId);
    push({ fingerprint: `DUPLICATE_PAYMENT|possible|${pair.a}|${pair.b}`, type: 'DUPLICATE_PAYMENT', severity: 'HIGH', matterId: m?.matter.id ?? null, matterNumber: m?.matter.matterNumber ?? null,
      title: 'Possible duplicate payment', sourceValues: p ? [{ source: 'CLIO', label: 'Amount', value: d(p.amount) }] : [], calculatedValue: null, difference: p ? d(p.amount) : null,
      explanation: `${pair.reason} Both are currently counted. If one is a duplicate, collections are overstated by ${p ? formatUSD(p.amount) : 'its amount'}.`,
      proposedCorrection: 'Confirm with the bank record; if a duplicate, void it in Clio (preferred) or approve exclusion here.',
      correctionAction: { kind: 'EXCLUDE_DUPLICATE', paymentId: pair.b, duplicateOf: pair.a }, evidence: [payById.get(pair.a)?.source, p?.source].filter(Boolean) as SourceRef[] });
  }

  return out;
}

function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((t) => t.length > 2 && !['llc', 'inc', 'the', 'and', 'corp'].includes(t)));
}

export function namesCompatible(a: string, b: string): boolean {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return true;
  for (const t of ta) if (tb.has(t)) return true;
  return false;
}

export function summarizeDiscrepancies(list: DetectedDiscrepancy[]) {
  const byType = new Map<DiscrepancyType, number>();
  let amount = ZERO;
  for (const x of list) {
    byType.set(x.type, (byType.get(x.type) ?? 0) + 1);
    if (x.difference && x.severity !== 'INFO') amount += abs(toCents(x.difference));
  }
  return { count: list.length, byType, amount };
}
