/**
 * Portfolio aggregation for the financial dashboard (Section 7).
 *
 * Every metric is computed from matter ledgers and every metric has a drilldown
 * whose rows sum exactly to the metric (Test 9). Cash receipts, earned revenue,
 * trust liabilities and receivables are kept in separate categories.
 */
import { periodFlow, type MatterFinancials } from './ledger.js';
import { sumBy, ZERO, type Cents } from './money.js';
import type { Bucket, BillingClassification, ISODate, LedgerEntry, SourceRef } from './types.js';

export interface PortfolioFilter {
  from?: ISODate;
  to?: ISODate;
  attorney?: string;
  clientId?: string;
  matterId?: string;
  billingType?: BillingClassification | 'UNCLASSIFIED';
  matterStatus?: string;
  paymentStatus?: MatterPaymentStatus;
}

export type MatterPaymentStatus = 'PAID' | 'UNPAID' | 'PARTIALLY_PAID' | 'NO_INVOICES' | 'NEEDS_REVIEW';

export function matterPaymentStatus(m: MatterFinancials): MatterPaymentStatus {
  if (m.pendingReview > 0) return 'NEEDS_REVIEW';
  const issued = m.invoices.filter((i) => i.status !== 'Draft' && i.status !== 'Void');
  if (!issued.length) return 'NO_INVOICES';
  if (m.balances.arOutstanding <= ZERO) return 'PAID';
  if (m.balances.paymentsApplied + m.balances.creditsApplied > ZERO) return 'PARTIALLY_PAID';
  return 'UNPAID';
}

export function filterMatters(matters: MatterFinancials[], f: PortfolioFilter): MatterFinancials[] {
  return matters.filter((m) => {
    if (f.matterId && m.matter.id !== f.matterId) return false;
    if (f.clientId && m.matter.clientId !== f.clientId) return false;
    if (f.attorney && (m.matter.responsibleAttorney ?? '') !== f.attorney) return false;
    if (f.matterStatus && m.matter.status !== f.matterStatus) return false;
    if (f.billingType) {
      const t = m.arrangement?.classification ?? 'UNCLASSIFIED';
      if (t !== f.billingType) return false;
    }
    if (f.paymentStatus && matterPaymentStatus(m) !== f.paymentStatus) return false;
    return true;
  });
}

export type MetricCategory = 'CASH' | 'REVENUE' | 'TRUST_LIABILITY' | 'RECEIVABLE' | 'CLIENT_FUNDS' | 'WORK_IN_PROGRESS' | 'CONTROL';

export const METRIC_KEYS = [
  'paymentsReceived',
  'feesEarned',
  'invoicesIssued',
  'paymentsApplied',
  'arOutstanding',
  'clientCredits',
  'unappliedFunds',
  'unclassifiedFunds',
  'retainerAvailable',
  'retainerConsumed',
  'pastDue',
  'unbilledWip',
  'refundsReversals',
  'discrepancies',
  'mattersNeedingReview',
] as const;
export type MetricKey = (typeof METRIC_KEYS)[number];

export interface Metric {
  key: MetricKey;
  label: string;
  category: MetricCategory;
  /** FLOW = activity within the period; BALANCE = position as of period end. */
  basis: 'FLOW' | 'BALANCE' | 'COUNT';
  unit: 'USD' | 'COUNT';
  value: Cents;
  description: string;
}

export interface DrilldownRow {
  matterId: string;
  matterNumber: string;
  clientName: string;
  date: ISODate | null;
  kind: string;
  description: string;
  amount: Cents;
  sources: SourceRef[];
  entryKey?: string;
}

export interface ControlCounts {
  openDiscrepancies: number;
  openDiscrepancyMatterIds: Set<string>;
}

interface MetricDef {
  label: string;
  category: MetricCategory;
  basis: Metric['basis'];
  unit: Metric['unit'];
  description: string;
  bucket?: Bucket;
}

export const METRIC_DEFS: Record<MetricKey, MetricDef> = {
  paymentsReceived: { label: 'Total payments received', category: 'CASH', basis: 'FLOW', unit: 'USD', bucket: 'cashReceived', description: 'Cash receipts recorded in Clio in the period (trust and operating), net of reversals. Not revenue.' },
  feesEarned: { label: 'Total fees earned', category: 'REVENUE', basis: 'FLOW', unit: 'USD', bucket: 'earnedFees', description: 'Fees recognised as earned in the period (trust applications, invoice payments, verified earned-upon-receipt / flat fees).' },
  invoicesIssued: { label: 'Total invoices issued', category: 'RECEIVABLE', basis: 'FLOW', unit: 'USD', bucket: 'invoiced', description: 'Issued invoice charges in the period, net of voids.' },
  paymentsApplied: { label: 'Total invoice payments applied', category: 'RECEIVABLE', basis: 'FLOW', unit: 'USD', bucket: 'paymentsApplied', description: 'Amounts applied to invoices (operating payments and authorised trust applications).' },
  arOutstanding: { label: 'Outstanding accounts receivable', category: 'RECEIVABLE', basis: 'BALANCE', unit: 'USD', bucket: 'arOutstanding', description: 'Issued invoices less applications and credits, for matters with a positive balance, as of period end.' },
  clientCredits: { label: 'Overpayments / client credits on invoices', category: 'CLIENT_FUNDS', basis: 'BALANCE', unit: 'USD', bucket: 'arOutstanding', description: 'Matters where applications and credits exceed invoices (shown separately; not netted against AR).' },
  unappliedFunds: { label: 'Unapplied client funds', category: 'CLIENT_FUNDS', basis: 'BALANCE', unit: 'USD', bucket: 'unappliedFunds', description: 'Classified operating receipts not yet applied to an invoice.' },
  unclassifiedFunds: { label: 'Funds pending classification', category: 'CONTROL', basis: 'BALANCE', unit: 'USD', bucket: 'unclassifiedFunds', description: 'Receipts in the review queue. Not treated as earned, retainer or invoice payment until reviewed.' },
  retainerAvailable: { label: 'Retainer funds available', category: 'TRUST_LIABILITY', basis: 'BALANCE', unit: 'USD', bucket: 'trustBalance', description: 'Client funds held in trust as of period end. A liability, not revenue.' },
  retainerConsumed: { label: 'Retainers consumed', category: 'TRUST_LIABILITY', basis: 'FLOW', unit: 'USD', bucket: 'retainerConsumed', description: 'Trust funds applied to invoices in the period by recorded, authorised applications.' },
  pastDue: { label: 'Past-due invoices', category: 'RECEIVABLE', basis: 'BALANCE', unit: 'USD', description: 'Balance of invoices past their due date as of period end.' },
  unbilledWip: { label: 'Unbilled work in progress', category: 'WORK_IN_PROGRESS', basis: 'BALANCE', unit: 'USD', description: 'Billable, unbilled time on hourly arrangements. Time on earned-upon-receipt and flat-fee matters is excluded (it measures scope, not a future charge).' },
  refundsReversals: { label: 'Refunds and reversals', category: 'CASH', basis: 'FLOW', unit: 'USD', description: 'Money returned to clients plus reversed receipts in the period.' },
  discrepancies: { label: 'Reconciliation discrepancies (open)', category: 'CONTROL', basis: 'COUNT', unit: 'COUNT', description: 'Open discrepancies across Clio, the ledger and the legacy tracker.' },
  mattersNeedingReview: { label: 'Matters requiring billing review', category: 'CONTROL', basis: 'COUNT', unit: 'COUNT', description: 'Matters with unverified arrangements, payments pending classification, or open discrepancies.' },
};

const inPeriod = (e: LedgerEntry, f: PortfolioFilter) => (!f.from || e.date >= f.from) && (!f.to || e.date <= f.to);
const upTo = (e: LedgerEntry, f: PortfolioFilter) => !f.to || e.date <= f.to;

export function matterNeedsReview(m: MatterFinancials, controls?: ControlCounts): boolean {
  return (
    !m.arrangement ||
    m.arrangement.status !== 'APPROVED' ||
    m.pendingReview > 0 ||
    m.identityViolations.length > 0 ||
    (controls?.openDiscrepancyMatterIds.has(m.matter.id) ?? false)
  );
}

function entryRows(m: MatterFinancials, bucket: Bucket, pred: (e: LedgerEntry) => boolean): DrilldownRow[] {
  return m.entries
    .filter((e) => pred(e) && (e.effects[bucket] ?? ZERO) !== ZERO)
    .map((e) => ({
      matterId: m.matter.id,
      matterNumber: m.matter.matterNumber,
      clientName: m.matter.clientName,
      date: e.date,
      kind: e.type,
      description: e.description,
      amount: e.effects[bucket]!,
      sources: e.sources,
      entryKey: e.key,
    }));
}

/** Rows supporting a metric. Sum of `amount` equals the metric value (or row count for COUNT metrics). */
export function drilldown(key: MetricKey, matters: MatterFinancials[], f: PortfolioFilter, controls?: ControlCounts): DrilldownRow[] {
  const def = METRIC_DEFS[key];
  const rows: DrilldownRow[] = [];
  for (const m of matters) {
    switch (key) {
      case 'arOutstanding':
        if (m.balances.arOutstanding > ZERO) rows.push(...entryRows(m, 'arOutstanding', (e) => upTo(e, f)));
        break;
      case 'clientCredits':
        if (m.balances.arOutstanding < ZERO) {
          rows.push(...entryRows(m, 'arOutstanding', (e) => upTo(e, f)).map((r) => ({ ...r, amount: -r.amount })));
        }
        break;
      case 'pastDue':
        for (const i of m.invoices.filter((x) => x.pastDue)) {
          rows.push({ matterId: m.matter.id, matterNumber: m.matter.matterNumber, clientName: m.matter.clientName, date: i.dueDate ?? null, kind: 'INVOICE', description: `Invoice ${i.number} — ${i.daysPastDue} days past due`, amount: i.balance, sources: [i.source] });
        }
        break;
      case 'unbilledWip':
        if (m.unbilledWip > ZERO) {
          for (const t of m.timeEntries.filter((x) => x.billable && !x.billed)) {
            rows.push({ matterId: m.matter.id, matterNumber: m.matter.matterNumber, clientName: m.matter.clientName, date: t.date, kind: 'TIME_ENTRY', description: `${t.hours} h${t.timekeeper ? ` — ${t.timekeeper}` : ''}${t.description ? ` — ${t.description}` : ''}`, amount: t.amount, sources: [t.source] });
          }
        }
        break;
      case 'refundsReversals':
        for (const e of m.entries.filter((x) => inPeriod(x, f) && (x.type === 'REFUND' || x.type === 'REVERSAL'))) {
          rows.push({ matterId: m.matter.id, matterNumber: m.matter.matterNumber, clientName: m.matter.clientName, date: e.date, kind: e.type, description: e.description, amount: e.type === 'REFUND' ? e.effects.refunds ?? ZERO : -(e.effects.cashReceived ?? ZERO), sources: e.sources, entryKey: e.key });
        }
        break;
      case 'discrepancies':
        break; // supplied by the server from the discrepancy table
      case 'mattersNeedingReview':
        if (matterNeedsReview(m, controls)) {
          const reasons = [
            !m.arrangement ? 'no fee arrangement' : m.arrangement.status !== 'APPROVED' ? 'arrangement not verified' : null,
            m.pendingReview ? `${m.pendingReview} payment(s) pending classification` : null,
            controls?.openDiscrepancyMatterIds.has(m.matter.id) ? 'open discrepancies' : null,
          ].filter(Boolean);
          rows.push({ matterId: m.matter.id, matterNumber: m.matter.matterNumber, clientName: m.matter.clientName, date: null, kind: 'MATTER', description: reasons.join('; '), amount: 1n, sources: [m.matter.source] });
        }
        break;
      default:
        rows.push(...entryRows(m, def.bucket!, (e) => (def.basis === 'FLOW' ? inPeriod(e, f) : upTo(e, f))));
    }
  }
  return rows.sort((a, b) => ((a.date ?? '') < (b.date ?? '') ? -1 : (a.date ?? '') > (b.date ?? '') ? 1 : a.matterNumber.localeCompare(b.matterNumber)));
}

export function computeMetrics(matters: MatterFinancials[], f: PortfolioFilter, controls?: ControlCounts): Metric[] {
  return METRIC_KEYS.map((key) => {
    const def = METRIC_DEFS[key];
    let value: Cents;
    switch (key) {
      case 'arOutstanding':
        value = sumBy(matters.filter((m) => m.balances.arOutstanding > ZERO), (m) => m.balances.arOutstanding);
        break;
      case 'clientCredits':
        value = sumBy(matters.filter((m) => m.balances.arOutstanding < ZERO), (m) => -m.balances.arOutstanding);
        break;
      case 'pastDue':
        value = sumBy(matters, (m) => m.pastDueAmount);
        break;
      case 'unbilledWip':
        value = sumBy(matters, (m) => m.unbilledWip);
        break;
      case 'refundsReversals':
        value = sumBy(drilldown('refundsReversals', matters, f), (r) => r.amount);
        break;
      case 'discrepancies':
        value = BigInt(controls?.openDiscrepancies ?? 0);
        break;
      case 'mattersNeedingReview':
        value = BigInt(matters.filter((m) => matterNeedsReview(m, controls)).length);
        break;
      default:
        value = def.basis === 'FLOW'
          ? sumBy(matters, (m) => periodFlow(m.entries, def.bucket!, f.from, f.to))
          : sumBy(matters, (m) => m.balances[def.bucket!]);
    }
    return { key, label: def.label, category: def.category, basis: def.basis, unit: def.unit, value, description: def.description };
  });
}
