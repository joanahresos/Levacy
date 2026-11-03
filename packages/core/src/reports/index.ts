/**
 * Reporting center (Section 10). Pure report builders: given matter ledgers and a
 * period they return a renderer-agnostic Report that the server writes to Excel,
 * CSV or PDF. Every report states its accounting basis, period, source records,
 * generation timestamp and reconciliation status. Figures are labelled
 * PROVISIONAL whenever unresolved items exist in scope.
 */
import { daysBetween, periodFlow, type MatterFinancials } from '../ledger.js';
import { multiplyHours, percent, sumBy, ZERO, type Cents } from '../money.js';
import { computeMetrics, type ControlCounts, type PortfolioFilter } from '../portfolio.js';
import { DISCREPANCY_LABELS, type DetectedDiscrepancy } from '../reconciliation.js';
import {
  ACCOUNTING_BASIS,
  BILLING_CLASSIFICATION_LABELS,
  PAYMENT_CLASS_LABELS,
  type ISODate,
  type LedgerEntry,
  type LedgerEntryType,
} from '../types.js';

export type CellValue = string | number | bigint | null;
export type ColumnType = 'text' | 'money' | 'date' | 'number' | 'percent';

export interface ReportColumn {
  key: string;
  label: string;
  type: ColumnType;
}

export interface ReportSection {
  title: string;
  columns: ReportColumn[];
  rows: Array<Record<string, CellValue> & { _drill?: string }>;
  totals?: Record<string, CellValue>;
  note?: string;
}

export interface ReconciliationStatus {
  status: 'RECONCILED' | 'PROVISIONAL';
  openDiscrepancies: number;
  paymentsPendingReview: number;
  unverifiedArrangements: number;
  statement: string;
}

export interface Report {
  id: ReportId;
  title: string;
  accountingBasis: string;
  period: { from: ISODate | null; to: ISODate; label: string };
  generatedAt: string;
  generatedBy: string;
  sourceRecords: Record<string, number>;
  scope: string;
  reconciliation: ReconciliationStatus;
  sections: ReportSection[];
  notes: string[];
}

export interface StoredDiscrepancy extends DetectedDiscrepancy {
  id: string;
  status: 'DETECTED' | 'UNDER_REVIEW' | 'APPROVED' | 'CORRECTED' | 'VERIFIED';
  currentlyDetected: boolean;
  firstDetectedAt: string;
}

export interface ReportContext {
  matters: MatterFinancials[];
  filter: PortfolioFilter & { to: ISODate };
  generatedAt: string;
  generatedBy: string;
  discrepancies: StoredDiscrepancy[];
  sourceRecords: Record<string, number>;
  /** Optional timekeeper cost rates (cents per hour) for profitability. */
  costRates?: Record<string, Cents>;
  scopeLabel?: string;
}

export const REPORTS = {
  'executive-summary': 'Executive Billing Summary',
  'monthly-collections': 'Monthly Collections Report',
  'earned-fees': 'Earned Fees Report',
  'retainer-balance': 'Retainer Balance Report',
  'retainer-utilization': 'Retainer Utilization Report',
  'ar-aging': 'Accounts Receivable Aging Report',
  'unpaid-invoices': 'Unpaid Invoice Report',
  'unbilled-time': 'Unbilled Time Report',
  'matter-profitability': 'Matter Profitability Report',
  'attorney-billing': 'Attorney Billing and Collections Report',
  'clio-reconciliation': 'Clio Reconciliation Report',
  'classification-exceptions': 'Payment Classification Exceptions Report',
  'client-statement': 'Client Financial Statement',
  'trust-operating': 'Trust and Operating Funds Summary',
  'flat-vs-hourly': 'Flat Fee vs. Hourly Billing Report',
} as const;
export type ReportId = keyof typeof REPORTS;

const OPEN = new Set(['DETECTED', 'UNDER_REVIEW', 'APPROVED', 'CORRECTED']);

export function reconciliationStatus(ctx: ReportContext): ReconciliationStatus {
  const ids = new Set(ctx.matters.map((m) => m.matter.id));
  const open = ctx.discrepancies.filter((d) => OPEN.has(d.status) && d.severity !== 'INFO' && (!d.matterId || ids.has(d.matterId)));
  const pending = sumBy(ctx.matters, (m) => BigInt(m.pendingReview));
  const unverified = ctx.matters.filter((m) => m.arrangement?.status !== 'APPROVED').length;
  const clean = open.length === 0 && pending === 0n && unverified === 0;
  return {
    status: clean ? 'RECONCILED' : 'PROVISIONAL',
    openDiscrepancies: open.length,
    paymentsPendingReview: Number(pending),
    unverifiedArrangements: unverified,
    statement: clean
      ? 'All matters in scope are reconciled: no open discrepancies, no payments pending classification, all fee arrangements verified.'
      : `PROVISIONAL — NOT FINAL. ${open.length} open discrepancies, ${pending} payment(s) pending classification and ${unverified} unverified fee arrangement(s) in scope. Figures are calculated from recorded transactions but are not reconciled.`,
  };
}

const col = (key: string, label: string, type: ColumnType = 'text'): ReportColumn => ({ key, label, type });
const monthOf = (d: ISODate) => d.slice(0, 7);
const matterCols = [col('matterNumber', 'Matter'), col('client', 'Client'), col('attorney', 'Responsible attorney'), col('billingType', 'Billing arrangement')];
const matterCells = (m: MatterFinancials) => ({
  matterNumber: m.matter.matterNumber,
  client: m.matter.clientName,
  attorney: m.matter.responsibleAttorney ?? '',
  billingType: m.arrangement ? `${BILLING_CLASSIFICATION_LABELS[m.arrangement.classification]}${m.arrangement.status === 'APPROVED' ? '' : ' (unverified)'}` : 'Not classified',
  _drill: `/matters/${m.matter.id}`,
});

function totalsOf(rows: Array<Record<string, CellValue>>, keys: string[]): Record<string, CellValue> {
  const t: Record<string, CellValue> = {};
  for (const k of keys) t[k] = rows.reduce<bigint>((a, r) => a + (typeof r[k] === 'bigint' ? (r[k] as bigint) : 0n), 0n);
  return t;
}

function periodEntries(m: MatterFinancials, f: PortfolioFilter): LedgerEntry[] {
  return m.entries.filter((e) => (!f.from || e.date >= f.from) && (!f.to || e.date <= f.to));
}

function balanceBefore(m: MatterFinancials, date: ISODate | undefined, bucket: keyof MatterFinancials['balances']): Cents {
  if (!date) return ZERO;
  const prior = m.entries.filter((e) => e.date < date);
  return prior.length ? prior[prior.length - 1]!.balances[bucket] : ZERO;
}

const RECEIPT_TYPES: LedgerEntryType[] = ['RETAINER_DEPOSIT', 'TRUST_DEPOSIT', 'EARNED_UPON_RECEIPT', 'FLAT_FEE_EARNED', 'RECEIPT_UNAPPLIED', 'RECEIPT_UNCLASSIFIED'];

type Builder = (ctx: ReportContext) => { sections: ReportSection[]; notes?: string[] };

const builders: Record<ReportId, Builder> = {
  'executive-summary': (ctx) => {
    const metrics = computeMetrics(ctx.matters, ctx.filter, controlsFor(ctx));
    const byCat = metrics.map((m) => ({ category: m.category.replace(/_/g, ' '), metric: m.label, basis: m.basis === 'FLOW' ? 'Period activity' : m.basis === 'BALANCE' ? `Balance at ${ctx.filter.to}` : 'Count', value: m.unit === 'USD' ? m.value : Number(m.value), _drill: `/dashboard?metric=${m.key}` }));
    const types = groupBy(ctx.matters, (m) => (m.arrangement ? BILLING_CLASSIFICATION_LABELS[m.arrangement.classification] : 'Not classified'));
    const typeRows = [...types].map(([type, ms]) => ({
      type, matters: ms.length,
      received: sumBy(ms, (m) => periodFlow(m.entries, 'cashReceived', ctx.filter.from, ctx.filter.to)),
      earned: sumBy(ms, (m) => periodFlow(m.entries, 'earnedFees', ctx.filter.from, ctx.filter.to)),
      invoiced: sumBy(ms, (m) => periodFlow(m.entries, 'invoiced', ctx.filter.from, ctx.filter.to)),
      ar: sumBy(ms, (m) => (m.balances.arOutstanding > ZERO ? m.balances.arOutstanding : ZERO)),
      trust: sumBy(ms, (m) => m.balances.trustBalance),
    }));
    return {
      sections: [
        { title: 'Key figures (categories are never combined)', columns: [col('category', 'Category'), col('metric', 'Metric'), col('basis', 'Basis'), col('value', 'Value', 'money')], rows: byCat.map((r) => ({ ...r, value: typeof r.value === 'number' ? BigInt(r.value) : r.value })), note: 'Count metrics are shown as whole numbers in the Value column.' },
        { title: 'By billing arrangement', columns: [col('type', 'Arrangement'), col('matters', 'Matters', 'number'), col('received', 'Payments received', 'money'), col('earned', 'Fees earned', 'money'), col('invoiced', 'Invoiced', 'money'), col('ar', 'Outstanding AR', 'money'), col('trust', 'Retainer funds held', 'money')], rows: typeRows, totals: totalsOf(typeRows, ['received', 'earned', 'invoiced', 'ar', 'trust']) },
      ],
    };
  },

  'monthly-collections': (ctx) => {
    const months = new Map<string, Record<string, Cents>>();
    const keys = ['retainers', 'eur', 'flat', 'invoicePayments', 'unclassified', 'refunds', 'reversals'] as const;
    for (const m of ctx.matters) for (const e of periodEntries(m, ctx.filter)) {
      const mo = monthOf(e.date);
      const row = months.get(mo) ?? Object.fromEntries(keys.map((k) => [k, ZERO]));
      const cash = e.effects.cashReceived ?? ZERO;
      if (e.type === 'RETAINER_DEPOSIT' || e.type === 'TRUST_DEPOSIT') row.retainers! += cash;
      else if (e.type === 'EARNED_UPON_RECEIPT') row.eur! += cash;
      else if (e.type === 'FLAT_FEE_EARNED') row.flat! += cash;
      else if (e.type === 'RECEIPT_UNAPPLIED') row.invoicePayments! += cash;
      else if (e.type === 'RECEIPT_UNCLASSIFIED') row.unclassified! += cash;
      else if (e.type === 'REFUND') row.refunds! += e.effects.refunds ?? ZERO;
      else if (e.type === 'REVERSAL') row.reversals! += cash;
      months.set(mo, row);
    }
    const rows = [...months].sort().map(([mo, r]) => {
      const gross = r.retainers! + r.eur! + r.flat! + r.invoicePayments! + r.unclassified!;
      return { month: mo, ...r, gross, net: gross + r.reversals! - r.refunds! };
    });
    return {
      sections: [{ title: 'Cash collections by month and classification', columns: [col('month', 'Month'), col('retainers', 'Retainer / trust deposits', 'money'), col('eur', 'Earned-upon-receipt', 'money'), col('flat', 'Flat fee', 'money'), col('invoicePayments', 'Invoice / other operating', 'money'), col('unclassified', 'Pending classification', 'money'), col('gross', 'Gross receipts', 'money'), col('reversals', 'Reversals', 'money'), col('refunds', 'Refunds', 'money'), col('net', 'Net collections', 'money')], rows, totals: totalsOf(rows, ['retainers', 'eur', 'flat', 'invoicePayments', 'unclassified', 'gross', 'reversals', 'refunds', 'net']) }],
      notes: ['Collections are cash receipts. Retainer deposits are client trust funds and are NOT earned revenue.'],
    };
  },

  'earned-fees': (ctx) => {
    const rows = ctx.matters.map((m) => {
      const es = periodEntries(m, ctx.filter);
      const by = (t: LedgerEntryType) => sumBy(es.filter((e) => e.type === t), (e) => e.effects.earnedFees ?? ZERO);
      const r = { ...matterCells(m), trust: by('TRUST_APPLIED'), invoice: by('PAYMENT_APPLIED'), eur: by('EARNED_UPON_RECEIPT'), flat: by('FLAT_FEE_EARNED'), other: by('REFUND') + by('REVERSAL') + by('ADJUSTMENT'), total: ZERO };
      r.total = r.trust + r.invoice + r.eur + r.flat + r.other;
      return r;
    }).filter((r) => r.total !== ZERO);
    return { sections: [{ title: 'Fees earned by matter and recognition source', columns: [...matterCols, col('trust', 'Trust applied to invoices', 'money'), col('invoice', 'Operating payments applied', 'money'), col('eur', 'Earned upon receipt', 'money'), col('flat', 'Flat fee earned on receipt', 'money'), col('other', 'Refunds / adjustments', 'money'), col('total', 'Total earned', 'money')], rows, totals: totalsOf(rows, ['trust', 'invoice', 'eur', 'flat', 'other', 'total']) }] };
  },

  'retainer-balance': (ctx) => {
    const rows = ctx.matters.filter((m) => m.entries.some((e) => e.effects.trustBalance)).map((m) => {
      const es = periodEntries(m, ctx.filter);
      const dep = sumBy(es.filter((e) => e.type === 'RETAINER_DEPOSIT' || e.type === 'TRUST_DEPOSIT'), (e) => e.effects.trustBalance ?? ZERO);
      const applied = -sumBy(es.filter((e) => e.type === 'TRUST_APPLIED'), (e) => e.effects.trustBalance ?? ZERO);
      const other = sumBy(es.filter((e) => !['RETAINER_DEPOSIT', 'TRUST_DEPOSIT', 'TRUST_APPLIED'].includes(e.type)), (e) => e.effects.trustBalance ?? ZERO);
      return { ...matterCells(m), opening: balanceBefore(m, ctx.filter.from, 'trustBalance'), deposits: dep, applied, other, closing: m.balances.trustBalance, ar: m.balances.arOutstanding > ZERO ? m.balances.arOutstanding : ZERO, clio: m.matter.clioTrustBalance ?? null };
    });
    return { sections: [{ title: `Retainer (trust) balances as of ${ctx.filter.to}`, columns: [...matterCols, col('opening', 'Opening', 'money'), col('deposits', 'Deposits', 'money'), col('applied', 'Applied to invoices', 'money'), col('other', 'Refunds / reversals / adj.', 'money'), col('closing', 'Available retainer', 'money'), col('ar', 'Additional amount due', 'money'), col('clio', 'Clio trust balance', 'money')], rows, totals: totalsOf(rows, ['opening', 'deposits', 'applied', 'other', 'closing', 'ar']) }], notes: ['Available retainer is a client trust liability. Additional amount due is the outstanding receivable after authorised retainer applications.'] };
  },

  'retainer-utilization': (ctx) => {
    const rows = ctx.matters.filter((m) => m.arrangement?.classification === 'ADVANCE_RETAINER_HOURLY' || m.arrangement?.classification === 'HYBRID').map((m) => {
      const deposited = sumBy(m.entries.filter((e) => e.type === 'RETAINER_DEPOSIT' || e.type === 'TRUST_DEPOSIT'), (e) => e.effects.trustBalance ?? ZERO);
      return { ...matterCells(m), deposited, consumed: m.balances.retainerConsumed, pct: percent(m.balances.retainerConsumed, deposited), available: m.balances.trustBalance, due: m.additionalAmountDue, unbilled: m.unbilledWip };
    });
    const util = ctx.matters.filter((m) => m.workUtilization).map((m) => ({ ...matterCells(m), fee: m.workUtilization!.feeAmount, time: m.workUtilization!.timeValue, scope: m.workUtilization!.scopeValueRemaining, pct: m.workUtilization!.percentUsed }));
    return {
      sections: [
        { title: 'Advance retainer utilisation', columns: [...matterCols, col('deposited', 'Retainer deposited', 'money'), col('consumed', 'Consumed', 'money'), col('pct', '% consumed', 'percent'), col('available', 'Available', 'money'), col('due', 'Additional due', 'money'), col('unbilled', 'Unbilled WIP', 'money')], rows, totals: totalsOf(rows, ['deposited', 'consumed', 'available', 'due', 'unbilled']) },
        { title: 'Scope utilisation on earned-upon-receipt and flat-fee matters (informational)', columns: [...matterCols, col('fee', 'Agreed fee', 'money'), col('time', 'Time value recorded', 'money'), col('scope', 'Scope value remaining', 'money'), col('pct', '% of scope used', 'percent')], rows: util, note: 'Scope value remaining is NOT a refundable retainer and NOT an amount owed. Time on these matters does not create a receivable.' },
      ],
    };
  },

  'ar-aging': (ctx) => {
    const buckets = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90'] as const;
    const rows = ctx.matters.flatMap((m) => m.invoices.filter((i) => i.balance > ZERO && i.status !== 'Void' && i.status !== 'Draft').map((i) => {
      const ref = i.dueDate ?? i.issuedDate;
      const days = Math.max(0, daysBetween(ref, ctx.filter.to));
      const b = !i.dueDate || ctx.filter.to <= i.dueDate ? (i.dueDate ? 'current' : days <= 30 ? 'd1_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90') : days <= 30 ? 'd1_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90';
      const r: Record<string, CellValue> & { _drill?: string } = { ...matterCells(m), invoice: i.number, issued: i.issuedDate, due: i.dueDate ?? null, days };
      for (const k of buckets) r[k] = k === b ? i.balance : ZERO;
      r.balance = i.balance;
      return r;
    }));
    return { sections: [{ title: `Receivables aging as of ${ctx.filter.to}`, columns: [...matterCols, col('invoice', 'Invoice'), col('issued', 'Issued', 'date'), col('due', 'Due', 'date'), col('days', 'Days past due/issue', 'number'), col('current', 'Current', 'money'), col('d1_30', '1–30', 'money'), col('d31_60', '31–60', 'money'), col('d61_90', '61–90', 'money'), col('d90', '90+', 'money'), col('balance', 'Balance', 'money')], rows, totals: totalsOf(rows, [...buckets, 'balance']) }], notes: ['Aging is measured from due date (or issue date where Clio has no due date). Spreadsheet "Days Old" values are not used.'] };
  },

  'unpaid-invoices': (ctx) => {
    const rows = ctx.matters.flatMap((m) => m.invoices.filter((i) => i.balance > ZERO && i.status !== 'Void' && i.status !== 'Draft').map((i) => ({ ...matterCells(m), invoice: i.number, issued: i.issuedDate, due: i.dueDate ?? null, status: i.status, total: i.total, applied: i.applied, fromTrust: i.appliedFromTrust, credited: i.credited, balance: i.balance, clio: i.clioBalance ?? null, retainer: m.balances.trustBalance })));
    return { sections: [{ title: 'Unpaid and partially paid invoices', columns: [...matterCols, col('invoice', 'Invoice'), col('issued', 'Issued', 'date'), col('due', 'Due', 'date'), col('status', 'Status'), col('total', 'Total', 'money'), col('applied', 'Applied', 'money'), col('fromTrust', 'of which from trust', 'money'), col('credited', 'Credits', 'money'), col('balance', 'Balance (ledger)', 'money'), col('clio', 'Balance (Clio)', 'money'), col('retainer', 'Retainer available on matter', 'money')], rows, totals: totalsOf(rows, ['total', 'applied', 'fromTrust', 'credited', 'balance']) }] };
  },

  'unbilled-time': (ctx) => {
    const rows = ctx.matters.filter((m) => m.unbilledTime > ZERO).map((m) => {
      const t = m.timeEntries.filter((x) => x.billable && !x.billed);
      return { ...matterCells(m), entries: t.length, hours: t.reduce((a, x) => a + Math.round(Number(x.hours) * 100), 0) / 100, value: m.unbilledTime, wip: m.unbilledWip, notBillable: m.unbilledTime - m.unbilledWip, retainer: m.balances.trustBalance };
    });
    return { sections: [{ title: 'Unbilled time', columns: [...matterCols, col('entries', 'Entries', 'number'), col('hours', 'Hours', 'number'), col('value', 'Time value', 'money'), col('wip', 'Billable WIP (hourly)', 'money'), col('notBillable', 'Scope time (EUR / flat — not billable)', 'money'), col('retainer', 'Retainer available', 'money')], rows, totals: totalsOf(rows, ['value', 'wip', 'notBillable', 'retainer']) }] };
  },

  'matter-profitability': (ctx) => {
    if (!ctx.costRates || Object.keys(ctx.costRates).length === 0) {
      return { sections: [{ title: 'Matter profitability', columns: [...matterCols, col('earned', 'Fees earned', 'money')], rows: ctx.matters.map((m) => ({ ...matterCells(m), earned: periodFlow(m.entries, 'earnedFees', ctx.filter.from, ctx.filter.to) })), note: 'Cost data is not available. Configure timekeeper cost rates in Settings to calculate cost and margin. Revenue only is shown.' }] };
    }
    const rates = ctx.costRates;
    const rows = ctx.matters.map((m) => {
      const t = m.timeEntries.filter((x) => (!ctx.filter.from || x.date >= ctx.filter.from));
      const missing = t.filter((x) => !x.timekeeper || rates[x.timekeeper] === undefined).length;
      const cost = sumBy(t.filter((x) => x.timekeeper && rates[x.timekeeper] !== undefined), (x) => multiplyHours(x.hours, rates[x.timekeeper!]!));
      const earned = periodFlow(m.entries, 'earnedFees', ctx.filter.from, ctx.filter.to);
      return { ...matterCells(m), earned, cost, margin: earned - cost, marginPct: percent(earned - cost, earned), missing };
    });
    return { sections: [{ title: 'Matter profitability (earned fees less timekeeper cost)', columns: [...matterCols, col('earned', 'Fees earned', 'money'), col('cost', 'Timekeeper cost', 'money'), col('margin', 'Margin', 'money'), col('marginPct', 'Margin %', 'percent'), col('missing', 'Entries without cost rate', 'number')], rows, totals: totalsOf(rows, ['earned', 'cost', 'margin']) }] };
  },

  'attorney-billing': (ctx) => {
    const groups = groupBy(ctx.matters, (m) => m.matter.responsibleAttorney ?? 'Unassigned');
    const rows = [...groups].map(([attorney, ms]) => ({
      attorney, matters: ms.length,
      invoiced: sumBy(ms, (m) => periodFlow(m.entries, 'invoiced', ctx.filter.from, ctx.filter.to)),
      collected: sumBy(ms, (m) => periodFlow(m.entries, 'cashReceived', ctx.filter.from, ctx.filter.to)),
      earned: sumBy(ms, (m) => periodFlow(m.entries, 'earnedFees', ctx.filter.from, ctx.filter.to)),
      ar: sumBy(ms, (m) => (m.balances.arOutstanding > ZERO ? m.balances.arOutstanding : ZERO)),
      trust: sumBy(ms, (m) => m.balances.trustBalance),
      wip: sumBy(ms, (m) => m.unbilledWip),
      review: ms.filter((m) => m.pendingReview > 0 || m.arrangement?.status !== 'APPROVED').length,
    }));
    return { sections: [{ title: 'Billing and collections by responsible attorney', columns: [col('attorney', 'Responsible attorney'), col('matters', 'Matters', 'number'), col('invoiced', 'Invoiced', 'money'), col('collected', 'Cash collected', 'money'), col('earned', 'Fees earned', 'money'), col('ar', 'Outstanding AR', 'money'), col('trust', 'Retainer funds held', 'money'), col('wip', 'Unbilled WIP', 'money'), col('review', 'Matters needing review', 'number')], rows, totals: totalsOf(rows, ['invoiced', 'collected', 'earned', 'ar', 'trust', 'wip']) }] };
  },

  'clio-reconciliation': (ctx) => {
    const ids = new Set(ctx.matters.map((m) => m.matter.id));
    const ds = ctx.discrepancies.filter((d) => !d.matterId || ids.has(d.matterId));
    const summary = [...groupBy(ds, (d) => d.type)].map(([type, list]) => ({ type: DISCREPANCY_LABELS[type], open: list.filter((d) => OPEN.has(d.status)).length, verified: list.filter((d) => d.status === 'VERIFIED').length, total: list.length }));
    const detail = ds.filter((d) => d.severity !== 'INFO').map((d) => ({
      id: d.id, matter: d.matterNumber ?? '', type: DISCREPANCY_LABELS[d.type], severity: d.severity, status: d.status, detected: d.currentlyDetected ? 'Yes' : 'No',
      sources: d.sourceValues.map((s) => `${s.source}: ${s.label} = ${s.value}`).join(' | '), calculated: d.calculatedValue, difference: d.difference, explanation: d.explanation, proposed: d.proposedCorrection, _drill: `/reconciliation/${d.id}`,
    }));
    return { sections: [
      { title: 'Summary by discrepancy type', columns: [col('type', 'Type'), col('open', 'Open', 'number'), col('verified', 'Verified', 'number'), col('total', 'Total', 'number')], rows: summary },
      { title: 'Discrepancy detail (Clio vs ledger vs legacy tracker)', columns: [col('id', 'ID'), col('matter', 'Matter'), col('type', 'Type'), col('severity', 'Severity'), col('status', 'Status'), col('detected', 'Still detected'), col('sources', 'Source values'), col('calculated', 'Calculated'), col('difference', 'Difference'), col('explanation', 'Explanation'), col('proposed', 'Proposed correction')], rows: detail },
    ] };
  },

  'classification-exceptions': (ctx) => {
    const rows = ctx.matters.flatMap((m) => m.classifications.filter((c) => c.status !== 'AUTO').map((c) => {
      const e = m.entries.find((x) => x.paymentId === c.paymentId);
      return { ...matterCells(m), payment: c.paymentId, date: e?.date ?? null, amount: e ? (e.effects.cashReceived ?? e.effects.refunds ?? ZERO) : null, suggested: PAYMENT_CLASS_LABELS[c.engine.suggested], status: c.status === 'NEEDS_REVIEW' ? 'NEEDS REVIEW' : c.status, final: c.classification ? PAYMENT_CLASS_LABELS[c.classification] : '', reasons: c.engine.reasons.join(' '), decidedBy: c.decision?.decidedBy ?? '', decisionReason: c.decision?.reason ?? '' };
    }));
    return { sections: [{ title: 'Payments requiring or having received manual classification', columns: [...matterCols, col('payment', 'Payment ID'), col('date', 'Date', 'date'), col('amount', 'Amount', 'money'), col('suggested', 'Engine suggestion'), col('status', 'Status'), col('final', 'Effective classification'), col('reasons', 'Reasons'), col('decidedBy', 'Decided by'), col('decisionReason', 'Decision reason')], rows, totals: totalsOf(rows, ['amount']) }] };
  },

  'client-statement': (ctx) => {
    const sections: ReportSection[] = ctx.matters.map((m) => ({
      title: `${m.matter.clientName} — Matter ${m.matter.matterNumber}: ${m.matter.description}`,
      columns: [col('date', 'Date', 'date'), col('description', 'Description'), col('charges', 'Charges', 'money'), col('payments', 'Payments / credits applied', 'money'), col('trust', 'Retainer funds held', 'money'), col('balance', 'Balance due', 'money')],
      rows: periodEntries(m, ctx.filter).filter((e) => e.type !== 'RECEIPT_UNCLASSIFIED' || true).map((e) => ({
        date: e.date, description: e.description,
        charges: (e.effects.invoiced ?? ZERO) > ZERO ? e.effects.invoiced! : (e.effects.invoiced ?? ZERO) < ZERO ? e.effects.invoiced! : null,
        payments: (e.effects.paymentsApplied ?? ZERO) + (e.effects.creditsApplied ?? ZERO) || null,
        trust: e.balances.trustBalance, balance: e.balances.arOutstanding,
      })),
      totals: { charges: periodFlow(m.entries, 'invoiced', ctx.filter.from, ctx.filter.to), payments: periodFlow(m.entries, 'paymentsApplied', ctx.filter.from, ctx.filter.to) + periodFlow(m.entries, 'creditsApplied', ctx.filter.from, ctx.filter.to), trust: m.balances.trustBalance, balance: m.balances.arOutstanding },
      note: `Paid: ${fmtPlain(m.balances.cashReceived)} · Earned: ${fmtPlain(m.balances.earnedFees)} · Invoiced: ${fmtPlain(m.balances.invoiced)} · Credited: ${fmtPlain(m.balances.creditsApplied)} · Retainer available: ${fmtPlain(m.balances.trustBalance)} · Amount owed: ${fmtPlain(m.additionalAmountDue)}${m.balances.unclassifiedFunds !== ZERO ? ` · Pending classification: ${fmtPlain(m.balances.unclassifiedFunds)}` : ''}`,
    }));
    return { sections, notes: ['Statement prepared from recorded Clio transactions. Funds held in trust remain the client\'s property until applied by authorised transaction.'] };
  },

  'trust-operating': (ctx) => {
    const sum = (f: (m: MatterFinancials) => Cents) => sumBy(ctx.matters, f);
    const es = (m: MatterFinancials, types: LedgerEntryType[], b: keyof MatterFinancials['balances']) => sumBy(periodEntries(m, ctx.filter).filter((e) => types.includes(e.type)), (e) => e.effects[b] ?? ZERO);
    const trust = [
      { line: 'Opening trust balance', amount: sum((m) => balanceBefore(m, ctx.filter.from, 'trustBalance')) },
      { line: 'Deposits (retainers, replenishments, trust deposits)', amount: sum((m) => es(m, ['RETAINER_DEPOSIT', 'TRUST_DEPOSIT'], 'trustBalance')) },
      { line: 'Applied to invoices (authorised, recorded)', amount: sum((m) => es(m, ['TRUST_APPLIED'], 'trustBalance')) },
      { line: 'Refunds from trust', amount: sum((m) => es(m, ['REFUND'], 'trustBalance')) },
      { line: 'Reversals / adjustments', amount: sum((m) => es(m, ['REVERSAL', 'ADJUSTMENT'], 'trustBalance')) },
      { line: 'Closing trust balance', amount: sum((m) => m.balances.trustBalance) },
    ];
    const op = [
      { line: 'Operating receipts — earned upon receipt', amount: sum((m) => es(m, ['EARNED_UPON_RECEIPT'], 'cashReceived')) },
      { line: 'Operating receipts — flat fee earned on receipt', amount: sum((m) => es(m, ['FLAT_FEE_EARNED'], 'cashReceived')) },
      { line: 'Operating receipts — toward invoices / unapplied', amount: sum((m) => es(m, ['RECEIPT_UNAPPLIED'], 'cashReceived')) },
      { line: 'Receipts pending classification (account unconfirmed)', amount: sum((m) => es(m, ['RECEIPT_UNCLASSIFIED'], 'cashReceived')) },
      { line: 'Transfers from trust for earned fees (applied)', amount: -sum((m) => es(m, ['TRUST_APPLIED'], 'trustBalance')) },
      { line: 'Refunds from operating', amount: -sum((m) => es(m, ['REFUND'], 'refunds')) - sum((m) => es(m, ['REFUND'], 'trustBalance')) },
      { line: 'Unapplied operating funds at period end', amount: sum((m) => m.balances.unappliedFunds) },
    ];
    const recon = trust[0]!.amount + trust[1]!.amount + trust[2]!.amount + trust[3]!.amount + trust[4]!.amount - trust[5]!.amount;
    return { sections: [
      { title: 'Trust (client funds — liability)', columns: [col('line', 'Line'), col('amount', 'Amount', 'money')], rows: trust, note: recon === ZERO ? 'Trust roll-forward reconciles (opening + movements = closing).' : `Trust roll-forward does not reconcile; difference ${fmtPlain(recon)}.` },
      { title: 'Operating', columns: [col('line', 'Line'), col('amount', 'Amount', 'money')], rows: op },
      { title: 'Trust by matter', columns: [...matterCols, col('trust', 'Trust balance (ledger)', 'money'), col('clio', 'Trust balance (Clio)', 'money')], rows: ctx.matters.filter((m) => m.balances.trustBalance !== ZERO || m.matter.clioTrustBalance).map((m) => ({ ...matterCells(m), trust: m.balances.trustBalance, clio: m.matter.clioTrustBalance ?? null })) },
    ] };
  },

  'flat-vs-hourly': (ctx) => {
    const groups = groupBy(ctx.matters, (m) => (m.arrangement ? BILLING_CLASSIFICATION_LABELS[m.arrangement.classification] : 'Not classified'));
    const rows = [...groups].map(([type, ms]) => {
      const hours = ms.flatMap((m) => m.timeEntries.filter((t) => t.billable)).reduce((a, t) => a + Math.round(Number(t.hours) * 100), 0);
      const earned = sumBy(ms, (m) => periodFlow(m.entries, 'earnedFees', ctx.filter.from, ctx.filter.to));
      const timeValue = sumBy(ms, (m) => m.totalBillableTime);
      return { type, matters: ms.length, earned, invoiced: sumBy(ms, (m) => periodFlow(m.entries, 'invoiced', ctx.filter.from, ctx.filter.to)), timeValue, hours: hours / 100, realization: percent(earned, timeValue), effRate: hours ? (earned * 100n) / BigInt(hours) : null, ar: sumBy(ms, (m) => (m.balances.arOutstanding > ZERO ? m.balances.arOutstanding : ZERO)) };
    });
    return { sections: [{ title: 'Comparison by arrangement', columns: [col('type', 'Arrangement'), col('matters', 'Matters', 'number'), col('earned', 'Fees earned', 'money'), col('invoiced', 'Invoiced', 'money'), col('timeValue', 'Time value recorded', 'money'), col('hours', 'Hours', 'number'), col('realization', 'Earned / time value', 'percent'), col('effRate', 'Effective hourly rate', 'money'), col('ar', 'Outstanding AR', 'money')], rows, totals: totalsOf(rows, ['earned', 'invoiced', 'timeValue', 'ar']) }], notes: ['Effective hourly rate = fees earned ÷ billable hours recorded. For EUR / flat-fee matters time measures scope and is not billed.'] };
  },
};

function controlsFor(ctx: ReportContext): ControlCounts {
  const ids = new Set(ctx.matters.map((m) => m.matter.id));
  const open = ctx.discrepancies.filter((d) => OPEN.has(d.status) && d.severity !== 'INFO' && (!d.matterId || ids.has(d.matterId)));
  return { openDiscrepancies: open.length, openDiscrepancyMatterIds: new Set(open.map((d) => d.matterId).filter(Boolean) as string[]) };
}

function groupBy<T, K>(items: T[], key: (t: T) => K): Map<K, T[]> {
  const m = new Map<K, T[]>();
  for (const i of items) m.set(key(i), [...(m.get(key(i)) ?? []), i]);
  return m;
}

function fmtPlain(c: Cents): string {
  const neg = c < 0n;
  const a = neg ? -c : c;
  return `${neg ? '-' : ''}$${(a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${(a % 100n).toString().padStart(2, '0')}`;
}

export function periodLabel(from: ISODate | undefined | null, to: ISODate): string {
  const f = (d: ISODate) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
  return from ? `${f(from)} – ${f(to)}` : `Inception – ${f(to)}`;
}

export function buildReport(id: ReportId, ctx: ReportContext): Report {
  const b = builders[id](ctx);
  const rec = reconciliationStatus(ctx);
  return {
    id,
    title: REPORTS[id],
    accountingBasis: ACCOUNTING_BASIS,
    period: { from: ctx.filter.from ?? null, to: ctx.filter.to, label: periodLabel(ctx.filter.from, ctx.filter.to) },
    generatedAt: ctx.generatedAt,
    generatedBy: ctx.generatedBy,
    sourceRecords: ctx.sourceRecords,
    scope: ctx.scopeLabel ?? `${ctx.matters.length} matter(s)`,
    reconciliation: rec,
    sections: b.sections,
    notes: [...(b.notes ?? [])],
  };
}

/** Standard reporting periods ending on `today`. */
export function standardPeriod(kind: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'ytd', today: ISODate): { from: ISODate; to: ISODate } {
  const [y, m, d] = [+today.slice(0, 4), +today.slice(5, 7), +today.slice(8, 10)];
  const iso = (dt: Date) => dt.toISOString().slice(0, 10);
  switch (kind) {
    case 'daily':
      return { from: today, to: today };
    case 'weekly': {
      const dt = new Date(Date.UTC(y, m - 1, d));
      const dow = (dt.getUTCDay() + 6) % 7; // Monday start
      return { from: iso(new Date(Date.UTC(y, m - 1, d - dow))), to: today };
    }
    case 'monthly':
      return { from: `${today.slice(0, 7)}-01`, to: today };
    case 'quarterly': {
      const qm = Math.floor((m - 1) / 3) * 3 + 1;
      return { from: `${y}-${String(qm).padStart(2, '0')}-01`, to: today };
    }
    case 'ytd':
      return { from: `${y}-01-01`, to: today };
  }
}
