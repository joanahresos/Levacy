/**
 * Automated payment classification (Section 6).
 *
 * Classification is driven by reliable source data — the verified fee arrangement,
 * the account the money was deposited to, recorded invoice allocations, and the
 * payment reference — and never by payment amount or chronological order alone.
 * When the engine cannot classify confidently it returns NEEDS_REVIEW with reasons.
 */
import { formatUSD, sumBy, type Cents } from './money.js';
import type {
  Allocation,
  ClassificationDecision,
  ClassificationResult,
  ClassificationStatus,
  Evidence,
  FeeArrangement,
  Invoice,
  Payment,
  PaymentClass,
} from './types.js';

export interface ClassificationContext {
  arrangement: FeeArrangement | null;
  /** All payments on the matter (any order); used to evaluate cumulative amounts. */
  matterPayments: Payment[];
  /** All allocations on the matter. */
  allocations: Allocation[];
  invoices: Invoice[];
  /** Effective classifications already determined for other payments on the matter. */
  priorEffective?: Map<string, PaymentClass | null>;
}

const RETAINER_REF = /\b(retainer|advance|deposit|trust)\b/i;
const REPLENISH_REF = /\b(replenish|replenishment|evergreen|top[- ]?up|additional retainer)\b/i;
const EUR_REF = /\b(earned upon receipt|eur|non-?refundable)\b/i;
const FLAT_REF = /\b(flat fee|flat-fee|fixed fee)\b/i;

function result(
  payment: Payment,
  suggested: PaymentClass,
  status: 'AUTO' | 'NEEDS_REVIEW',
  confidence: 'HIGH' | 'MEDIUM' | 'LOW',
  reasons: string[],
  evidence: Evidence[],
): ClassificationResult {
  return { paymentId: payment.id, suggested, status, confidence, reasons, evidence };
}

/** Effective allocations funded by this payment (operating receipts only). */
export function allocationsForPayment(payment: Payment, allocations: Allocation[]): Allocation[] {
  return allocations.filter(
    (a) => a.paymentId === payment.id && a.fundingAccount === 'OPERATING' && !a.voided && a.authorization !== 'PROPOSED',
  );
}

function sortByDateThenId<T extends { date: string; id: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => (a.date === b.date ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.date < b.date ? -1 : 1));
}

/** Receipts on the matter dated before (or same date & lower id than) `payment`. */
function priorReceipts(payment: Payment, all: Payment[]): Payment[] {
  const ordered = sortByDateThenId(all.filter((p) => p.kind === 'RECEIPT' && !p.duplicateOfId));
  const idx = ordered.findIndex((p) => p.id === payment.id);
  return idx < 0 ? ordered : ordered.slice(0, idx);
}

export function classifyPayment(payment: Payment, ctx: ClassificationContext): ClassificationResult {
  const ev: Evidence[] = [
    { label: 'Amount', value: formatUSD(payment.amount), source: payment.source },
    { label: 'Account', value: payment.account },
    { label: 'Date', value: payment.date },
  ];
  if (payment.reference) ev.push({ label: 'Reference', value: payment.reference });
  const arr = ctx.arrangement;
  if (arr) {
    ev.push({ label: 'Fee arrangement', value: `${arr.classification} (${arr.status})` });
    if (arr.agreementReference) ev.push({ label: 'Agreement', value: arr.agreementReference });
  }

  if (payment.duplicateOfId) {
    return result(payment, 'UNIDENTIFIED', 'NEEDS_REVIEW', 'HIGH', [
      `Identified as a duplicate of payment ${payment.duplicateOfId}; excluded from all balances.`,
    ], ev);
  }

  // Refunds and reversals
  if (payment.kind === 'REFUND' || payment.kind === 'REVERSAL') {
    if (!payment.matterId) {
      return result(payment, 'REFUND_REVERSAL', 'NEEDS_REVIEW', 'MEDIUM', ['Refund/reversal is not associated with a matter.'], ev);
    }
    if (payment.kind === 'REVERSAL') {
      const original = payment.reversesPaymentId
        ? ctx.matterPayments.find((p) => p.id === payment.reversesPaymentId)
        : undefined;
      if (!original) {
        return result(payment, 'REFUND_REVERSAL', 'NEEDS_REVIEW', 'MEDIUM', [
          'Reversal does not identify the original receipt on this matter.',
        ], ev);
      }
      ev.push({ label: 'Reverses', value: `${original.id} (${formatUSD(original.amount)} on ${original.date})`, source: original.source });
      if (original.amount !== payment.amount) {
        return result(payment, 'REFUND_REVERSAL', 'NEEDS_REVIEW', 'MEDIUM', [
          `Reversal amount ${formatUSD(payment.amount)} differs from original receipt ${formatUSD(original.amount)}.`,
        ], ev);
      }
    }
    if (payment.account === 'UNKNOWN') {
      return result(payment, 'REFUND_REVERSAL', 'NEEDS_REVIEW', 'MEDIUM', ['Refund account (trust vs operating) is unknown.'], ev);
    }
    return result(payment, 'REFUND_REVERSAL', 'AUTO', 'HIGH', [`Recorded in Clio as a ${payment.kind.toLowerCase()}.`], ev);
  }

  if (!payment.matterId) {
    return result(payment, 'UNIDENTIFIED', 'NEEDS_REVIEW', 'LOW', ['Payment is not associated with any matter.'], ev);
  }

  // Invoice allocations recorded in Clio are the most reliable signal.
  const allocs = allocationsForPayment(payment, ctx.allocations);
  const allocated = sumBy(allocs, (a) => a.amount);
  for (const a of allocs) {
    const inv = ctx.invoices.find((i) => i.id === a.invoiceId);
    ev.push({ label: 'Allocated to invoice', value: `${inv?.number ?? a.invoiceId}: ${formatUSD(a.amount)}`, source: a.source });
  }
  if (allocated > payment.amount) {
    return result(payment, 'INVOICE_PAYMENT', 'NEEDS_REVIEW', 'LOW', [
      `Allocations (${formatUSD(allocated)}) exceed the payment amount (${formatUSD(payment.amount)}).`,
    ], ev);
  }
  if (payment.account === 'TRUST' && allocated > 0n) {
    return result(payment, 'TRUST_DEPOSIT', 'NEEDS_REVIEW', 'LOW', [
      'Trust receipt is recorded as directly allocated to an invoice. Trust funds may only be applied through a recorded, authorised trust application.',
    ], ev);
  }
  if (payment.account === 'OPERATING' && allocated === payment.amount && allocated > 0n) {
    return result(payment, 'INVOICE_PAYMENT', 'AUTO', 'HIGH', ['Fully allocated to issued invoice(s) in Clio.'], ev);
  }

  if (payment.account === 'UNKNOWN') {
    return result(payment, suggestFromReference(payment) ?? 'UNIDENTIFIED', 'NEEDS_REVIEW', 'LOW', [
      'Deposit account (trust vs operating) is not identified in the source record.',
    ], ev);
  }

  if (!arr) {
    return result(payment, payment.account === 'TRUST' ? 'TRUST_DEPOSIT' : 'UNIDENTIFIED', 'NEEDS_REVIEW', 'LOW', [
      'Matter has no fee arrangement on file; treatment cannot be determined.',
    ], ev);
  }
  if (arr.status !== 'APPROVED') {
    return result(payment, suggestForArrangement(payment, arr), 'NEEDS_REVIEW', 'LOW', [
      'Fee arrangement has not been verified/approved; automatic classification is disabled for this matter.',
    ], ev);
  }

  const unallocated = payment.amount - allocated;
  const partial = allocated > 0n;
  const partialNote = partial ? ` ${formatUSD(allocated)} is allocated to invoices; ${formatUSD(unallocated)} is unallocated.` : '';
  const prior = priorReceipts(payment, ctx.matterPayments);
  const priorClass = (p: Payment) => ctx.priorEffective?.get(p.id) ?? null;

  switch (arr.classification) {
    case 'ADVANCE_RETAINER_HOURLY': {
      if (payment.account === 'TRUST') {
        const hasPriorRetainer = prior.some((p) => {
          const c = priorClass(p);
          return c === 'INITIAL_RETAINER' || c === 'RETAINER_REPLENISHMENT';
        });
        if (!hasPriorRetainer) {
          const matchesAmount = arr.retainerAmount !== undefined && payment.amount === arr.retainerAmount;
          const matchesRef = !!payment.reference && RETAINER_REF.test(payment.reference);
          if (matchesAmount || matchesRef) {
            return result(payment, 'INITIAL_RETAINER', 'AUTO', matchesAmount ? 'HIGH' : 'MEDIUM', [
              'Trust deposit on a verified advance-retainer matter' +
                (matchesAmount ? ` matching the agreed retainer of ${formatUSD(arr.retainerAmount!)}.` : ' identified as a retainer by its reference.'),
            ], ev);
          }
          return result(payment, 'INITIAL_RETAINER', 'NEEDS_REVIEW', 'LOW', [
            `First trust deposit does not match the agreed retainer${arr.retainerAmount !== undefined ? ` (${formatUSD(arr.retainerAmount)})` : ''} and its reference does not identify it as a retainer. The earliest payment is not assumed to be the retainer.`,
          ], ev);
        }
        return result(payment, 'RETAINER_REPLENISHMENT', 'AUTO', payment.reference && REPLENISH_REF.test(payment.reference) ? 'HIGH' : 'MEDIUM', [
          'Additional trust deposit on a verified advance-retainer matter with an existing retainer.',
        ], ev);
      }
      if (partial) {
        return result(payment, 'INVOICE_PAYMENT', 'NEEDS_REVIEW', 'MEDIUM', [`Partially allocated operating payment.${partialNote}`], ev);
      }
      return result(payment, 'UNIDENTIFIED', 'NEEDS_REVIEW', 'LOW', [
        'Unallocated operating-account receipt on an advance-retainer matter. Advance fees are expected in trust; confirm whether this is a retainer deposited to the wrong account or an unapplied invoice payment.',
      ], ev);
    }

    case 'EARNED_UPON_RECEIPT': {
      if (payment.account === 'TRUST') {
        return result(payment, 'TRUST_DEPOSIT', 'NEEDS_REVIEW', 'LOW', [
          'Payment on an earned-upon-receipt matter was deposited to trust. Earned-upon-receipt classification conflicts with trust treatment; attorney review required.',
        ], ev);
      }
      return capCheck(payment, 'EARNED_UPON_RECEIPT', arr.earnedUponReceiptAmount, prior, priorClass, allocated, ev, partialNote,
        'earned-upon-receipt fee');
    }

    case 'FLAT_FEE': {
      if (payment.account === 'TRUST') {
        return result(payment, 'TRUST_DEPOSIT', 'NEEDS_REVIEW', 'MEDIUM', [
          'Flat-fee matter payment deposited to trust; confirm whether the fee is held in trust until earned.',
        ], ev);
      }
      return capCheck(payment, 'FLAT_FEE_PAYMENT', arr.flatFeeAmount, prior, priorClass, allocated, ev, partialNote, 'flat fee');
    }

    case 'HOURLY_NO_RETAINER': {
      if (payment.account === 'TRUST') {
        return result(payment, 'TRUST_DEPOSIT', 'NEEDS_REVIEW', 'LOW', [
          'Trust deposit on a matter whose arrangement is hourly without retainer.',
        ], ev);
      }
      return result(payment, partial ? 'INVOICE_PAYMENT' : 'UNIDENTIFIED', 'NEEDS_REVIEW', 'MEDIUM', [
        partial ? `Partially allocated payment.${partialNote}` : 'Operating payment is not allocated to any invoice.',
      ], ev);
    }

    case 'HYBRID': {
      const rules = arr.hybridRules;
      if (!rules) {
        return result(payment, 'UNIDENTIFIED', 'NEEDS_REVIEW', 'LOW', ['Hybrid arrangement has no approved rule configuration.'], ev);
      }
      if (payment.account === 'TRUST') {
        if (rules.retainerAmount === undefined) {
          return result(payment, 'TRUST_DEPOSIT', 'NEEDS_REVIEW', 'LOW', ['Hybrid rules have no retainer component, but funds were deposited to trust.'], ev);
        }
        const hasPrior = prior.some((p) => {
          const c = priorClass(p);
          return c === 'INITIAL_RETAINER' || c === 'RETAINER_REPLENISHMENT';
        });
        if (hasPrior) return result(payment, 'RETAINER_REPLENISHMENT', 'AUTO', 'MEDIUM', ['Additional trust deposit under hybrid retainer component.'], ev);
        if (payment.amount === rules.retainerAmount) {
          return result(payment, 'INITIAL_RETAINER', 'AUTO', 'HIGH', ['Trust deposit matches the hybrid retainer component.'], ev);
        }
        return result(payment, 'INITIAL_RETAINER', 'NEEDS_REVIEW', 'LOW', ['Trust deposit does not match the hybrid retainer component.'], ev);
      }
      if (rules.earnedUponReceiptAmount !== undefined) {
        return capCheck(payment, 'EARNED_UPON_RECEIPT', rules.earnedUponReceiptAmount, prior, priorClass, allocated, ev, partialNote,
          'hybrid earned-upon-receipt component');
      }
      if (rules.flatFeeAmount !== undefined) {
        return capCheck(payment, 'FLAT_FEE_PAYMENT', rules.flatFeeAmount, prior, priorClass, allocated, ev, partialNote,
          'hybrid flat-fee component');
      }
      return result(payment, 'UNIDENTIFIED', 'NEEDS_REVIEW', 'LOW', ['Unallocated operating payment on hybrid matter with no matching component.'], ev);
    }
  }
}

function capCheck(
  payment: Payment,
  cls: 'EARNED_UPON_RECEIPT' | 'FLAT_FEE_PAYMENT',
  cap: Cents | undefined,
  prior: Payment[],
  priorClass: (p: Payment) => PaymentClass | null,
  allocated: Cents,
  ev: Evidence[],
  partialNote: string,
  label: string,
): ClassificationResult {
  if (cap === undefined) {
    return result(payment, cls, 'NEEDS_REVIEW', 'LOW', [`Agreed ${label} amount is not recorded on the fee arrangement.`], ev);
  }
  const priorTotal = sumBy(prior.filter((p) => priorClass(p) === cls), (p) => p.amount);
  ev.push({ label: `Agreed ${label}`, value: formatUSD(cap) });
  ev.push({ label: `Previously received toward ${label}`, value: formatUSD(priorTotal) });
  if (priorTotal + payment.amount > cap) {
    return result(payment, cls, 'NEEDS_REVIEW', 'LOW', [
      `Cumulative receipts (${formatUSD(priorTotal + payment.amount)}) would exceed the agreed ${label} (${formatUSD(cap)}) by ${formatUSD(priorTotal + payment.amount - cap)}.`,
    ], ev);
  }
  const ref = payment.reference ?? '';
  const refSupports = cls === 'EARNED_UPON_RECEIPT' ? EUR_REF.test(ref) : FLAT_REF.test(ref);
  return result(payment, cls, 'AUTO', refSupports || payment.amount === cap ? 'HIGH' : 'MEDIUM', [
    `Operating receipt on a verified ${label} arrangement within the agreed amount.${partialNote}`,
  ], ev);
}

function suggestFromReference(p: Payment): PaymentClass | null {
  const ref = p.reference ?? '';
  if (REPLENISH_REF.test(ref)) return 'RETAINER_REPLENISHMENT';
  if (EUR_REF.test(ref)) return 'EARNED_UPON_RECEIPT';
  if (FLAT_REF.test(ref)) return 'FLAT_FEE_PAYMENT';
  if (RETAINER_REF.test(ref)) return 'INITIAL_RETAINER';
  return null;
}

function suggestForArrangement(p: Payment, arr: FeeArrangement): PaymentClass {
  switch (arr.classification) {
    case 'ADVANCE_RETAINER_HOURLY':
      return p.account === 'TRUST' ? 'INITIAL_RETAINER' : 'UNIDENTIFIED';
    case 'EARNED_UPON_RECEIPT':
      return 'EARNED_UPON_RECEIPT';
    case 'FLAT_FEE':
      return 'FLAT_FEE_PAYMENT';
    default:
      return suggestFromReference(p) ?? 'UNIDENTIFIED';
  }
}

export interface EffectiveClassification {
  paymentId: string;
  /** null = held as unclassified (needs review). */
  classification: PaymentClass | null;
  status: ClassificationStatus;
  engine: ClassificationResult;
  decision?: ClassificationDecision;
}

/**
 * Classify all payments on a matter in chronological order, applying human decisions
 * (latest decision per payment wins). Returns the effective classification per payment.
 */
export function classifyMatterPayments(
  payments: Payment[],
  ctx: Omit<ClassificationContext, 'matterPayments' | 'priorEffective'>,
  decisions: ClassificationDecision[] = [],
): Map<string, EffectiveClassification> {
  const latest = new Map<string, ClassificationDecision>();
  for (const d of [...decisions].sort((a, b) => (a.decidedAt < b.decidedAt ? -1 : 1))) latest.set(d.paymentId, d);

  const out = new Map<string, EffectiveClassification>();
  const priorEffective = new Map<string, PaymentClass | null>();
  for (const p of sortByDateThenId(payments)) {
    const engine = classifyPayment(p, { ...ctx, matterPayments: payments, priorEffective });
    const decision = latest.get(p.id);
    let eff: EffectiveClassification;
    if (p.duplicateOfId) {
      eff = { paymentId: p.id, classification: null, status: 'NEEDS_REVIEW', engine };
    } else if (decision) {
      eff = { paymentId: p.id, classification: decision.classification, status: decision.status, engine, decision };
    } else if (engine.status === 'AUTO') {
      eff = { paymentId: p.id, classification: engine.suggested, status: 'AUTO', engine };
    } else {
      eff = { paymentId: p.id, classification: null, status: 'NEEDS_REVIEW', engine };
    }
    priorEffective.set(p.id, eff.classification);
    out.set(p.id, eff);
  }
  return out;
}

/** Validate that a human-chosen classification is compatible with the payment's recorded facts. */
export function validateDecision(payment: Payment, cls: PaymentClass): string | null {
  const trustOnly: PaymentClass[] = ['INITIAL_RETAINER', 'RETAINER_REPLENISHMENT', 'TRUST_DEPOSIT'];
  if (payment.kind !== 'RECEIPT' && cls !== 'REFUND_REVERSAL') return 'Refunds and reversals must be classified as REFUND_REVERSAL.';
  if (payment.kind === 'RECEIPT' && cls === 'REFUND_REVERSAL') return 'A receipt cannot be classified as a refund/reversal.';
  if (trustOnly.includes(cls) && payment.account !== 'TRUST') {
    return `${cls} requires funds recorded in a trust account; this payment is recorded in ${payment.account}. Correct the account in Clio first.`;
  }
  if ((cls === 'EARNED_UPON_RECEIPT' || cls === 'FLAT_FEE_PAYMENT') && payment.account === 'TRUST') {
    return `${cls} cannot be applied to funds held in trust; a recorded trust application is required.`;
  }
  return null;
}
