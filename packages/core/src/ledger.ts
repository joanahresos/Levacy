/**
 * Matter-level ledger engine (Section 5).
 *
 * Builds a deterministic, chronological ledger for a matter from immutable source
 * records (Clio payments, allocations, invoices, credit notes), human classification
 * decisions and approved adjustments. Balances are never stored as truth; they are
 * always recomputed from source transactions so that every figure is traceable.
 *
 * Ledger identities (checked after every entry):
 *   (1) cashReceived − refunds = trustBalance + unappliedFunds + unclassifiedFunds + earnedFees
 *   (2) arOutstanding          = invoiced − paymentsApplied − creditsApplied
 */
import { classifyMatterPayments, type EffectiveClassification } from './classification.js';
import { formatUSD, max, min, sumBy, ZERO, type Cents } from './money.js';
import {
  BUCKETS,
  type Adjustment,
  type Allocation,
  type Bucket,
  type BucketValues,
  type ClassificationDecision,
  type CreditNote,
  type FeeArrangement,
  type ISODate,
  type Invoice,
  type LedgerEntry,
  type LedgerEntryType,
  type Matter,
  type Payment,
  type PaymentClass,
  type SourceRef,
  type TimeEntry,
} from './types.js';

export interface LedgerPolicy {
  /**
   * CLIO_RECORD_IS_AUTHORIZATION: a trust-to-invoice application recorded in Clio is treated as authorised.
   * REQUIRE_APP_APPROVAL: it must additionally be approved in this application before it affects balances.
   */
  trustApplication: 'CLIO_RECORD_IS_AUTHORIZATION' | 'REQUIRE_APP_APPROVAL';
}

export const DEFAULT_POLICY: LedgerPolicy = { trustApplication: 'CLIO_RECORD_IS_AUTHORIZATION' };

export interface MatterLedgerInput {
  matter: Matter;
  arrangement: FeeArrangement | null;
  payments: Payment[];
  allocations: Allocation[];
  invoices: Invoice[];
  timeEntries: TimeEntry[];
  creditNotes: CreditNote[];
  adjustments: Adjustment[];
  decisions: ClassificationDecision[];
}

export interface LedgerOptions {
  /** Include only events dated on or before this date. */
  asOf?: ISODate;
  /** "Today" for past-due calculations. Defaults to asOf, else the latest event date. */
  today?: ISODate;
  policy?: LedgerPolicy;
}

export type InvoiceStatusLabel = 'Draft' | 'Unpaid' | 'Partially Paid' | 'Paid' | 'Overpaid' | 'Void';

export interface InvoicePosition {
  invoiceId: string;
  number: string;
  issuedDate: ISODate;
  dueDate?: ISODate;
  total: Cents;
  applied: Cents;
  appliedFromTrust: Cents;
  credited: Cents;
  /** Calculated balance from the ledger. */
  balance: Cents;
  clioBalance?: Cents;
  status: InvoiceStatusLabel;
  pastDue: boolean;
  daysPastDue: number;
  source: SourceRef;
}

export interface WorkUtilization {
  /** Agreed fixed / earned-upon-receipt fee. */
  feeAmount: Cents;
  /** Value of time recorded against the agreed scope. Not a receivable and not a credit. */
  timeValue: Cents;
  /** feeAmount − timeValue. Informational only: NOT a refundable retainer and NOT an amount due. */
  scopeValueRemaining: Cents;
  percentUsed: string | null;
}

export interface MatterFinancials {
  matter: Matter;
  arrangement: FeeArrangement | null;
  entries: LedgerEntry[];
  balances: BucketValues;
  classifications: EffectiveClassification[];
  invoices: InvoicePosition[];
  initialPayment: Cents | null;
  initialPaymentId: string | null;
  additionalPayments: Cents;
  totalBillableTime: Cents;
  unbilledTime: Cents;
  /** Unbilled time that is expected to be invoiced (hourly arrangements only). */
  unbilledWip: Cents;
  workUtilization: WorkUtilization | null;
  availableRetainer: Cents;
  additionalAmountDue: Cents;
  pastDueAmount: Cents;
  lastPaymentDate: ISODate | null;
  /** Payments awaiting classification review. */
  pendingReview: number;
  /** Trust applications present in source data that did not post (unauthorised / proposed). */
  unpostedTrustApplications: Allocation[];
  /** Allocations that reference an invoice or payment on another matter (not posted; see reconciliation). */
  crossMatterAllocations: Allocation[];
  duplicatesExcluded: Payment[];
  /** Time entries in range (all, billable and non-billable). */
  timeEntries: TimeEntry[];
  warnings: string[];
  identityViolations: string[];
}

export function zeroBuckets(): BucketValues {
  return Object.fromEntries(BUCKETS.map((b) => [b, ZERO])) as BucketValues;
}

function applyEffects(b: BucketValues, effects: Partial<Record<Bucket, Cents>>): BucketValues {
  const next = { ...b };
  for (const [k, v] of Object.entries(effects) as [Bucket, Cents][]) next[k] += v;
  return next;
}

/** Returns a description of any ledger identity violated by a set of deltas (or balances). */
export function checkIdentities(b: Partial<Record<Bucket, Cents>>): string[] {
  const g = (k: Bucket) => b[k] ?? ZERO;
  const problems: string[] = [];
  const lhs1 = g('cashReceived') - g('refunds');
  const rhs1 = g('trustBalance') + g('unappliedFunds') + g('unclassifiedFunds') + g('earnedFees');
  if (lhs1 !== rhs1) {
    problems.push(`Cash identity: received − refunds (${formatUSD(lhs1)}) ≠ trust + unapplied + unclassified + earned (${formatUSD(rhs1)})`);
  }
  const lhs2 = g('arOutstanding');
  const rhs2 = g('invoiced') - g('paymentsApplied') - g('creditsApplied');
  if (lhs2 !== rhs2) {
    problems.push(`Receivable identity: AR (${formatUSD(lhs2)}) ≠ invoiced − applied − credits (${formatUSD(rhs2)})`);
  }
  if (g('retainerConsumed') !== ZERO && !('paymentsApplied' in b)) {
    problems.push('Retainer consumed must be accompanied by payments applied.');
  }
  return problems;
}

/** Validate an adjustment before it is approved. */
export function validateAdjustment(effects: Partial<Record<Bucket, Cents>>): string[] {
  const nonZero = Object.values(effects).some((v) => v !== undefined && v !== ZERO);
  if (!nonZero) return ['Adjustment has no effect.'];
  return checkIdentities(effects);
}

const ISSUED_STATES = new Set(['AWAITING_PAYMENT', 'PAID', 'VOID', 'DELETED']);

const ORDER: Record<string, number> = {
  invoice: 1,
  receipt: 2,
  allocation: 3,
  credit: 4,
  refund: 5,
  reversal: 6,
  void: 7,
  adjustment: 8,
};

interface Event {
  date: ISODate;
  order: number;
  id: string;
  run: () => void;
}

export function buildMatterLedger(input: MatterLedgerInput, options: LedgerOptions = {}): MatterFinancials {
  const policy = options.policy ?? DEFAULT_POLICY;
  const asOf = options.asOf;
  const inRange = (d: ISODate | undefined) => !!d && (!asOf || d <= asOf);
  const { matter, arrangement } = input;
  const warnings: string[] = [];
  const identityViolations: string[] = [];

  const duplicatesExcluded = input.payments.filter((p) => p.duplicateOfId);
  const payments = input.payments.filter((p) => !p.duplicateOfId);
  const paymentById = new Map(payments.map((p) => [p.id, p]));
  const invoiceById = new Map(input.invoices.map((i) => [i.id, i]));

  const classifications = classifyMatterPayments(
    input.payments,
    { arrangement, allocations: input.allocations, invoices: input.invoices },
    input.decisions,
  );

  let balances = zeroBuckets();
  const entries: LedgerEntry[] = [];
  const invoiceApplied = new Map<string, Cents>();
  const invoiceTrustApplied = new Map<string, Cents>();
  const invoiceCredited = new Map<string, Cents>();
  /** Where each receipt's not-yet-applied funds sit. */
  const pool = new Map<string, { bucket: 'unappliedFunds' | 'unclassifiedFunds'; remaining: Cents }>();
  /** Receipt entry effects, for exact reversal. */
  const receiptEffects = new Map<string, Partial<Record<Bucket, Cents>>>();
  const unpostedTrustApplications: Allocation[] = [];
  const crossMatterAllocations: Allocation[] = [];

  const post = (
    key: string,
    date: ISODate,
    type: LedgerEntryType,
    description: string,
    effects: Partial<Record<Bucket, Cents>>,
    sources: SourceRef[],
    extra: Partial<LedgerEntry> = {},
  ) => {
    balances = applyEffects(balances, effects);
    const v = checkIdentities(balances);
    if (v.length) identityViolations.push(...v.map((x) => `${key}: ${x}`));
    const entryWarnings = [...(extra.warnings ?? [])];
    if (balances.trustBalance < ZERO) entryWarnings.push(`Trust balance is negative (${formatUSD(balances.trustBalance)}).`);
    entries.push({
      seq: entries.length + 1,
      key,
      matterId: matter.id,
      date,
      type,
      description,
      effects,
      balances: { ...balances },
      sources,
      ...extra,
      warnings: entryWarnings.length ? entryWarnings : undefined,
    });
  };

  const events: Event[] = [];

  // --- Invoices -----------------------------------------------------------
  const ownInvoices = input.invoices.filter((i) => i.matterId === matter.id);
  for (const inv of ownInvoices) {
    if (!ISSUED_STATES.has(inv.state)) continue; // drafts / awaiting approval are not charges
    if (inRange(inv.issuedDate)) {
      events.push({
        date: inv.issuedDate,
        order: ORDER.invoice!,
        id: inv.id,
        run: () =>
          post(`inv:${inv.id}`, inv.issuedDate, 'INVOICE_ISSUED', `Invoice ${inv.number} issued (${formatUSD(inv.total)})`,
            { invoiced: inv.total, arOutstanding: inv.total }, [inv.source], { invoiceId: inv.id }),
      });
    }
    if (inv.state === 'VOID' || inv.state === 'DELETED') {
      const vd = inv.voidedDate ?? inv.issuedDate;
      if (!inv.voidedDate) warnings.push(`Invoice ${inv.number} is ${inv.state.toLowerCase()} but has no void date; reversal dated at issue date.`);
      if (inRange(vd)) {
        events.push({
          date: vd,
          order: ORDER.void!,
          id: inv.id,
          run: () => {
            const applied = invoiceApplied.get(inv.id) ?? ZERO;
            const w = applied > ZERO
              ? [`${formatUSD(applied)} remains applied to this ${inv.state.toLowerCase()} invoice; review required.`]
              : undefined;
            post(`void:${inv.id}`, vd, 'INVOICE_VOIDED',
              `Invoice ${inv.number} ${inv.state === 'VOID' ? 'voided' : 'deleted'} in Clio — reversal of ${formatUSD(inv.total)} (history preserved)`,
              { invoiced: -inv.total, arOutstanding: -inv.total }, [inv.source], { invoiceId: inv.id, warnings: w });
          },
        });
      }
    }
  }

  // --- Payments -----------------------------------------------------------
  for (const p of payments) {
    if (!inRange(p.date)) continue;
    const eff = classifications.get(p.id)!;
    if (p.kind === 'RECEIPT') {
      events.push({ date: p.date, order: ORDER.receipt!, id: p.id, run: () => postReceipt(p, eff) });
    } else if (p.kind === 'REFUND') {
      events.push({ date: p.date, order: ORDER.refund!, id: p.id, run: () => postRefund(p, eff) });
    } else {
      events.push({ date: p.date, order: ORDER.reversal!, id: p.id, run: () => postReversal(p, eff) });
    }
  }

  const effectiveAllocs = input.allocations.filter((a) => !a.voided);
  const postedAllocationIds = new Set<string>();
  for (const a of effectiveAllocs) {
    if (!inRange(a.date)) continue;
    const inv = invoiceById.get(a.invoiceId);
    const pay = a.paymentId ? paymentById.get(a.paymentId) : undefined;
    const invOnMatter = inv?.matterId === matter.id;
    const payOnMatter = !a.paymentId || a.fundingAccount === 'TRUST' || pay?.matterId === matter.id;
    if (!inv || !invOnMatter || !payOnMatter || (a.fundingAccount === 'OPERATING' && !pay)) {
      crossMatterAllocations.push(a);
      continue;
    }
    if (a.authorization === 'PROPOSED') {
      if (a.fundingAccount === 'TRUST') unpostedTrustApplications.push(a);
      continue;
    }
    if (a.fundingAccount === 'TRUST' && policy.trustApplication === 'REQUIRE_APP_APPROVAL' && a.authorization !== 'RECORDED_AND_APPROVED') {
      unpostedTrustApplications.push(a);
      continue;
    }
    events.push({ date: a.date, order: ORDER.allocation!, id: a.id, run: () => postAllocation(a, inv, pay) });
    postedAllocationIds.add(a.id);
  }
  if (crossMatterAllocations.length) {
    warnings.push(`${crossMatterAllocations.length} allocation(s) reference an invoice or payment on another matter (or a missing record) and were not posted.`);
  }
  if (unpostedTrustApplications.length) {
    warnings.push(`${unpostedTrustApplications.length} trust application(s) are not authorised and recorded; they do not affect balances.`);
  }

  for (const c of input.creditNotes) {
    if (c.voided || !inRange(c.date)) continue;
    events.push({
      date: c.date,
      order: ORDER.credit!,
      id: c.id,
      run: () => {
        if (c.invoiceId) invoiceCredited.set(c.invoiceId, (invoiceCredited.get(c.invoiceId) ?? ZERO) + c.amount);
        const inv = c.invoiceId ? invoiceById.get(c.invoiceId) : undefined;
        post(`credit:${c.id}`, c.date, 'CREDIT_NOTE',
          `Credit note ${formatUSD(c.amount)}${inv ? ` on invoice ${inv.number}` : ''}${c.reason ? ` — ${c.reason}` : ''}`,
          { arOutstanding: -c.amount, creditsApplied: c.amount }, [c.source], { invoiceId: c.invoiceId });
      },
    });
  }

  for (const adj of input.adjustments) {
    if (!inRange(adj.date)) continue;
    events.push({
      date: adj.date,
      order: ORDER.adjustment!,
      id: adj.id,
      run: () => {
        const problems = validateAdjustment(adj.effects);
        if (problems.length) {
          warnings.push(`Adjustment ${adj.id} not posted: ${problems.join('; ')}`);
          return;
        }
        post(`adj:${adj.id}`, adj.date, 'ADJUSTMENT', `Approved adjustment — ${adj.description} (approved by ${adj.approvedBy})`,
          adj.effects, [{ system: 'MANUAL', recordType: 'adjustment', recordId: adj.id }]);
      },
    });
  }

  // --- Posting functions ----------------------------------------------------
  function postReceipt(p: Payment, eff: EffectiveClassification) {
    const cls = eff.classification;
    const allocated = sumBy(
      effectiveAllocs.filter((a) => a.paymentId === p.id && a.fundingAccount === 'OPERATING' && a.authorization !== 'PROPOSED' && !crossMatterAllocations.includes(a)),
      (a) => a.amount,
    );
    const base = { paymentId: p.id, classification: cls ?? undefined, classificationStatus: eff.status };
    const desc = (label: string) => `${label} — ${formatUSD(p.amount)} received (${p.account.toLowerCase()})${p.reference ? ` ref "${p.reference}"` : ''}`;
    let effects: Partial<Record<Bucket, Cents>>;
    let type: LedgerEntryType;
    let label: string;
    const w: string[] = [];

    if (cls === null) {
      effects = { cashReceived: p.amount, unclassifiedFunds: p.amount };
      type = 'RECEIPT_UNCLASSIFIED';
      label = 'NEEDS REVIEW: unclassified receipt';
      pool.set(p.id, { bucket: 'unclassifiedFunds', remaining: p.amount });
    } else if (cls === 'INITIAL_RETAINER' || cls === 'RETAINER_REPLENISHMENT' || cls === 'TRUST_DEPOSIT') {
      if (p.account !== 'TRUST') {
        w.push(`${cls} requires a trust deposit but the payment is recorded in ${p.account}; held as unclassified.`);
        effects = { cashReceived: p.amount, unclassifiedFunds: p.amount };
        type = 'RECEIPT_UNCLASSIFIED';
        label = 'NEEDS REVIEW: account conflict';
        pool.set(p.id, { bucket: 'unclassifiedFunds', remaining: p.amount });
      } else {
        effects = { cashReceived: p.amount, trustBalance: p.amount };
        type = cls === 'TRUST_DEPOSIT' ? 'TRUST_DEPOSIT' : 'RETAINER_DEPOSIT';
        label = cls === 'INITIAL_RETAINER' ? 'Initial retainer deposited to trust' : cls === 'RETAINER_REPLENISHMENT' ? 'Retainer replenishment deposited to trust' : 'Trust deposit';
      }
    } else if (cls === 'EARNED_UPON_RECEIPT' || (cls === 'FLAT_FEE_PAYMENT' && flatFeeEarnedOnReceipt(arrangement))) {
      const earnedNow = p.amount - allocated;
      effects = { cashReceived: p.amount, earnedFees: earnedNow, unappliedFunds: allocated };
      type = cls === 'EARNED_UPON_RECEIPT' ? 'EARNED_UPON_RECEIPT' : 'FLAT_FEE_EARNED';
      label = cls === 'EARNED_UPON_RECEIPT' ? 'Earned-upon-receipt fee received' : 'Flat fee received (earned on receipt per agreement)';
      if (allocated > ZERO) label += `; ${formatUSD(allocated)} applied to invoice(s) separately`;
      pool.set(p.id, { bucket: 'unappliedFunds', remaining: allocated });
    } else if (cls === 'REFUND_REVERSAL') {
      w.push('A receipt cannot be a refund/reversal; held as unclassified.');
      effects = { cashReceived: p.amount, unclassifiedFunds: p.amount };
      type = 'RECEIPT_UNCLASSIFIED';
      label = 'NEEDS REVIEW: invalid classification';
      pool.set(p.id, { bucket: 'unclassifiedFunds', remaining: p.amount });
    } else {
      // INVOICE_PAYMENT, FLAT_FEE_PAYMENT (earned when applied), UNIDENTIFIED (approved as unapplied credit)
      effects = { cashReceived: p.amount, unappliedFunds: p.amount };
      type = 'RECEIPT_UNAPPLIED';
      label = cls === 'INVOICE_PAYMENT' ? 'Payment received toward invoice(s)' : cls === 'FLAT_FEE_PAYMENT' ? 'Flat-fee payment received (earned when applied to invoice)' : 'Unallocated payment held as client credit';
      pool.set(p.id, { bucket: 'unappliedFunds', remaining: p.amount });
    }
    receiptEffects.set(p.id, effects);
    post(`pay:${p.id}`, p.date, type, desc(label), effects, [p.source], { ...base, warnings: w.length ? w : undefined });
  }

  function postAllocation(a: Allocation, inv: Invoice, pay: Payment | undefined) {
    const w: string[] = [];
    if (inv.state === 'VOID' || inv.state === 'DELETED') w.push(`Applied to ${inv.state.toLowerCase()} invoice ${inv.number}.`);
    const already = invoiceApplied.get(inv.id) ?? ZERO;
    if (already + a.amount > inv.total) w.push(`Applications to invoice ${inv.number} (${formatUSD(already + a.amount)}) exceed its total (${formatUSD(inv.total)}).`);
    if (inv.issuedDate > a.date) w.push(`Applied on ${a.date}, before invoice ${inv.number} was issued (${inv.issuedDate}).`);
    invoiceApplied.set(inv.id, already + a.amount);

    if (a.fundingAccount === 'TRUST') {
      // Draw on classified trust funds first, then on trust receipts still pending classification
      // (Clio has applied them, so they have left trust), and only then allow trust to go negative.
      const fromTrust = balances.trustBalance > ZERO ? min(balances.trustBalance, a.amount) : ZERO;
      let remaining = a.amount - fromTrust;
      let fromPending = ZERO;
      for (const [pid, pl] of pool) {
        if (remaining === ZERO) break;
        if (pl.bucket !== 'unclassifiedFunds' || pl.remaining <= ZERO || paymentById.get(pid)?.account !== 'TRUST') continue;
        const take = min(pl.remaining, remaining);
        pl.remaining -= take;
        remaining -= take;
        fromPending += take;
      }
      if (fromPending > ZERO) w.push(`${formatUSD(fromPending)} was applied from trust receipts still pending classification; resolve the review item.`);
      if (remaining > ZERO) w.push(`Trust application of ${formatUSD(a.amount)} exceeds recorded trust funds by ${formatUSD(remaining)}.`);
      invoiceTrustApplied.set(inv.id, (invoiceTrustApplied.get(inv.id) ?? ZERO) + a.amount);
      const effects: Partial<Record<Bucket, Cents>> = { trustBalance: -(fromTrust + remaining), arOutstanding: -a.amount, paymentsApplied: a.amount, retainerConsumed: a.amount, earnedFees: a.amount };
      if (fromPending > ZERO) effects.unclassifiedFunds = -fromPending;
      post(`alloc:${a.id}`, a.date, 'TRUST_APPLIED',
        `Retainer applied from trust to invoice ${inv.number} — ${formatUSD(a.amount)} (${a.authorization === 'RECORDED_AND_APPROVED' ? 'recorded & approved' : 'recorded in Clio'})`,
        effects, [a.source, inv.source], { invoiceId: inv.id, warnings: w.length ? w : undefined });
      return;
    }
    const pl = pool.get(pay!.id);
    const bucket = pl?.bucket ?? 'unclassifiedFunds';
    if (!pl || pl.remaining < a.amount) {
      w.push(`Allocation exceeds the unapplied remainder of payment ${pay!.id}.`);
    }
    if (pl) pl.remaining -= a.amount;
    post(`alloc:${a.id}`, a.date, 'PAYMENT_APPLIED', `Payment applied to invoice ${inv.number} — ${formatUSD(a.amount)}`,
      { [bucket]: -a.amount, arOutstanding: -a.amount, paymentsApplied: a.amount, earnedFees: a.amount },
      [a.source, pay!.source, inv.source], { invoiceId: inv.id, paymentId: pay!.id, warnings: w.length ? w : undefined });
  }

  function postRefund(p: Payment, eff: EffectiveClassification) {
    const w: string[] = [];
    let effects: Partial<Record<Bucket, Cents>>;
    if (p.account === 'TRUST') {
      effects = { refunds: p.amount, trustBalance: -p.amount };
      if (balances.trustBalance < p.amount) w.push('Refund exceeds trust funds available.');
    } else if (p.account === 'OPERATING') {
      const fromUnapplied = balances.unappliedFunds > ZERO ? (balances.unappliedFunds < p.amount ? balances.unappliedFunds : p.amount) : ZERO;
      const fromEarned = p.amount - fromUnapplied;
      effects = { refunds: p.amount, unappliedFunds: -fromUnapplied, earnedFees: -fromEarned };
      if (fromEarned > ZERO) w.push(`Refund reduces previously earned fees by ${formatUSD(fromEarned)}; confirm accounting treatment.`);
    } else {
      effects = { refunds: p.amount, unclassifiedFunds: -p.amount };
      w.push('Refund account unknown; recorded against unclassified funds pending review.');
    }
    post(`pay:${p.id}`, p.date, 'REFUND', `Refund to client — ${formatUSD(p.amount)} (${p.account.toLowerCase()})`, effects, [p.source], {
      paymentId: p.id, classification: eff.classification ?? undefined, classificationStatus: eff.status, warnings: w.length ? w : undefined,
    });
  }

  function postReversal(p: Payment, eff: EffectiveClassification) {
    const orig = p.reversesPaymentId ? receiptEffects.get(p.reversesPaymentId) : undefined;
    const w: string[] = [];
    let effects: Partial<Record<Bucket, Cents>>;
    if (orig && paymentById.get(p.reversesPaymentId!)?.amount === p.amount) {
      effects = Object.fromEntries(Object.entries(orig).map(([k, v]) => [k, -(v as Cents)]));
      const pl = pool.get(p.reversesPaymentId!);
      const origAmount = paymentById.get(p.reversesPaymentId!)!.amount;
      const origUnapplied = (orig.unappliedFunds ?? ZERO) + (orig.unclassifiedFunds ?? ZERO);
      if (pl && pl.remaining < origUnapplied) {
        w.push(`Reversed receipt had ${formatUSD(origUnapplied - pl.remaining)} applied to invoices; those applications must be reversed in Clio.`);
      }
      if (pl) pl.remaining = ZERO;
      void origAmount;
    } else {
      effects = { cashReceived: -p.amount, unclassifiedFunds: -p.amount };
      w.push('Original receipt not found or amount differs; reversal recorded against unclassified funds pending review.');
    }
    post(`pay:${p.id}`, p.date, 'REVERSAL', `Payment reversal — ${formatUSD(p.amount)}${p.reversesPaymentId ? ` (reverses ${p.reversesPaymentId})` : ''}`,
      effects, [p.source], { paymentId: p.id, classification: eff.classification ?? undefined, classificationStatus: eff.status, warnings: w.length ? w : undefined });
  }

  events.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.order !== b.order ? a.order - b.order : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const e of events) e.run();

  // --- Derived matter metrics ------------------------------------------------
  const lastEventDate = events.length ? events[events.length - 1]!.date : undefined;
  const today = options.today ?? asOf ?? lastEventDate ?? '1970-01-01';

  const invoices: InvoicePosition[] = ownInvoices
    .filter((inv) => inRange(inv.issuedDate) || !ISSUED_STATES.has(inv.state))
    .map((inv) => {
      const issued = ISSUED_STATES.has(inv.state);
      const voided = inv.state === 'VOID' || inv.state === 'DELETED';
      const applied = invoiceApplied.get(inv.id) ?? ZERO;
      const credited = invoiceCredited.get(inv.id) ?? ZERO;
      const voidedInRange = voided && inRange(inv.voidedDate ?? inv.issuedDate);
      const balance = !issued || voidedInRange ? ZERO - (voidedInRange ? applied + credited : ZERO) : inv.total - applied - credited;
      let status: InvoiceStatusLabel;
      if (!issued) status = 'Draft';
      else if (voidedInRange) status = 'Void';
      else if (balance === ZERO) status = 'Paid';
      else if (balance < ZERO) status = 'Overpaid';
      else if (applied + credited > ZERO) status = 'Partially Paid';
      else status = 'Unpaid';
      const pastDue = !!inv.dueDate && balance > ZERO && inv.dueDate < today && status !== 'Void';
      return {
        invoiceId: inv.id,
        number: inv.number,
        issuedDate: inv.issuedDate,
        dueDate: inv.dueDate,
        total: inv.total,
        applied,
        appliedFromTrust: invoiceTrustApplied.get(inv.id) ?? ZERO,
        credited,
        balance,
        clioBalance: inv.clioBalance,
        status,
        pastDue,
        daysPastDue: pastDue ? daysBetween(inv.dueDate!, today) : 0,
        source: inv.source,
      };
    });

  const effList = [...classifications.values()];
  const receiptsInRange = payments.filter((p) => p.kind === 'RECEIPT' && inRange(p.date)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
  const initialClasses: PaymentClass[] = arrangement?.classification === 'EARNED_UPON_RECEIPT'
    ? ['EARNED_UPON_RECEIPT']
    : arrangement?.classification === 'FLAT_FEE'
      ? ['FLAT_FEE_PAYMENT']
      : ['INITIAL_RETAINER'];
  const initial = receiptsInRange.find((p) => {
    const c = classifications.get(p.id)?.classification;
    return c !== null && c !== undefined && initialClasses.includes(c);
  });

  const time = input.timeEntries.filter((t) => inRange(t.date) && t.billable);
  const totalBillableTime = sumBy(time, (t) => t.amount);
  const unbilledTime = sumBy(time.filter((t) => !t.billed), (t) => t.amount);
  const hourly = isHourly(arrangement);
  let workUtilization: WorkUtilization | null = null;
  const fixedFee = arrangement?.classification === 'EARNED_UPON_RECEIPT'
    ? arrangement.earnedUponReceiptAmount
    : arrangement?.classification === 'FLAT_FEE'
      ? arrangement.flatFeeAmount
      : undefined;
  if (fixedFee !== undefined) {
    workUtilization = {
      feeAmount: fixedFee,
      timeValue: totalBillableTime,
      scopeValueRemaining: fixedFee - totalBillableTime,
      percentUsed: fixedFee === ZERO ? null : `${((totalBillableTime * 1000n) / fixedFee / 10n).toString()}.${(((totalBillableTime * 1000n) / fixedFee) % 10n).toString()}%`,
    };
  }

  if (!arrangement) warnings.push('No fee arrangement on file for this matter.');
  else if (arrangement.status !== 'APPROVED') warnings.push('Fee arrangement is not verified; figures are provisional.');
  if (arrangement && !hourly && invoices.some((i) => i.status !== 'Draft' && i.status !== 'Void') && arrangement.classification === 'EARNED_UPON_RECEIPT') {
    const timeInvoices = ownInvoices.filter((i) => i.lineKinds?.includes('TIME') && ISSUED_STATES.has(i.state) && i.state !== 'VOID' && i.state !== 'DELETED');
    if (timeInvoices.length) warnings.push(`Earned-upon-receipt matter has ${timeInvoices.length} time-based invoice(s); confirm these are not a second receivable for work covered by the fee.`);
  }

  const lastPayment = receiptsInRange.length ? receiptsInRange[receiptsInRange.length - 1]!.date : null;
  return {
    matter,
    arrangement,
    entries,
    balances,
    classifications: effList,
    invoices,
    initialPayment: initial?.amount ?? null,
    initialPaymentId: initial?.id ?? null,
    additionalPayments: sumBy(receiptsInRange, (p) => p.amount) - (initial?.amount ?? ZERO),
    totalBillableTime,
    unbilledTime,
    unbilledWip: hourly ? unbilledTime : ZERO,
    workUtilization,
    availableRetainer: balances.trustBalance,
    additionalAmountDue: max(balances.arOutstanding, ZERO),
    pastDueAmount: sumBy(invoices.filter((i) => i.pastDue), (i) => i.balance),
    lastPaymentDate: lastPayment,
    pendingReview: effList.filter((c) => c.status === 'NEEDS_REVIEW' && !paymentById.get(c.paymentId)?.duplicateOfId && paymentById.has(c.paymentId)).length,
    unpostedTrustApplications,
    crossMatterAllocations,
    duplicatesExcluded,
    timeEntries: input.timeEntries.filter((t) => inRange(t.date)),
    warnings,
    identityViolations,
  };
}

function flatFeeEarnedOnReceipt(arr: FeeArrangement | null): boolean {
  if (!arr) return false;
  if (arr.classification === 'FLAT_FEE') return arr.flatFeeEarnedOnReceipt === true;
  if (arr.classification === 'HYBRID') return arr.hybridRules?.flatFeeEarnedOnReceipt === true;
  return false;
}

/** Whether unbilled time on this matter is expected to become an invoice charge. */
export function isHourly(arr: FeeArrangement | null): boolean {
  if (!arr) return true; // unknown: show as WIP (flagged elsewhere as unverified)
  switch (arr.classification) {
    case 'ADVANCE_RETAINER_HOURLY':
    case 'HOURLY_NO_RETAINER':
      return true;
    case 'HYBRID':
      return arr.hybridRules?.hourlyBilling === true;
    default:
      return false;
  }
}

export function daysBetween(from: ISODate, to: ISODate): number {
  const a = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10));
  const b = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}

/** Sum of a bucket's deltas for entries dated within [from, to]. */
export function periodFlow(entries: LedgerEntry[], bucket: Bucket, from?: ISODate, to?: ISODate): Cents {
  return sumBy(entries.filter((e) => (!from || e.date >= from) && (!to || e.date <= to)), (e) => e.effects[bucket] ?? ZERO);
}
