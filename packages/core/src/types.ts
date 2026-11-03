import type { Cents } from './money.js';

/** ISO business date, "YYYY-MM-DD" (no time zone; the firm's books are kept in Eastern Time). */
export type ISODate = string;
/** ISO-8601 UTC timestamp. */
export type ISOTimestamp = string;

// ---------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------

export type SourceSystem = 'CLIO' | 'CSV_IMPORT' | 'TRACKER' | 'MANUAL' | 'SAMPLE';

/** Where a record came from. Every financial figure must be traceable to one or more of these. */
export interface SourceRef {
  system: SourceSystem;
  /** e.g. "bill", "payment", "allocation", "activity", "credit_memo", "tracker_row", "adjustment" */
  recordType: string;
  /** Original record ID in the source system (Clio ID, CSV row key, sheet!row). */
  recordId: string;
  /** Deep link to the record in Clio (or the sheet) when available. */
  url?: string;
}

// ---------------------------------------------------------------------------
// Fee arrangements (Section 4)
// ---------------------------------------------------------------------------

export const BILLING_CLASSIFICATIONS = [
  'ADVANCE_RETAINER_HOURLY',
  'EARNED_UPON_RECEIPT',
  'FLAT_FEE',
  'HOURLY_NO_RETAINER',
  'HYBRID',
] as const;
export type BillingClassification = (typeof BILLING_CLASSIFICATIONS)[number];

export const BILLING_CLASSIFICATION_LABELS: Record<BillingClassification, string> = {
  ADVANCE_RETAINER_HOURLY: 'Advance Retainer / Hourly',
  EARNED_UPON_RECEIPT: 'Earned Upon Receipt',
  FLAT_FEE: 'Flat Fee',
  HOURLY_NO_RETAINER: 'Hourly (No Retainer)',
  HYBRID: 'Hybrid / Custom',
};

/** Approved rule configuration for HYBRID arrangements. Each component is optional. */
export interface HybridRules {
  /** Fixed fee component. */
  flatFeeAmount?: Cents;
  /** Whether the fixed-fee component is earned on receipt (per agreement) or only when invoiced and paid. */
  flatFeeEarnedOnReceipt?: boolean;
  /** Earned-upon-receipt component. */
  earnedUponReceiptAmount?: Cents;
  /** Advance retainer component held in trust. */
  retainerAmount?: Cents;
  /** Whether hourly work is billed (and therefore counts as unbilled WIP until invoiced). */
  hourlyBilling: boolean;
}

export interface FeeArrangement {
  id: string;
  matterId: string;
  classification: BillingClassification;
  /** Only APPROVED arrangements drive automatic classification. */
  status: 'DRAFT' | 'APPROVED';
  retainerAmount?: Cents;
  flatFeeAmount?: Cents;
  /** Agreement-based treatment for flat fees: earned on receipt, or earned when the flat-fee invoice is paid. */
  flatFeeEarnedOnReceipt?: boolean;
  earnedUponReceiptAmount?: Cents;
  hourlyRate?: Cents;
  hybridRules?: HybridRules;
  /** Reference to the signed engagement letter / fee agreement. */
  agreementReference?: string;
  approvedBy?: string;
  approvedAt?: ISOTimestamp;
  /** Where the classification came from (fee agreement, Clio custom field, attorney instruction...). */
  basis?: string;
}

// ---------------------------------------------------------------------------
// Matters, clients
// ---------------------------------------------------------------------------

export type MatterStatus = 'OPEN' | 'PENDING' | 'CLOSED';

export interface Client {
  id: string;
  name: string;
  source: SourceRef;
}

export interface Matter {
  id: string;
  clientId: string;
  clientName: string;
  /** Clio display number, e.g. "01157". */
  matterNumber: string;
  description: string;
  responsibleAttorney?: string;
  status: MatterStatus;
  source: SourceRef;
  /** Trust balance as reported by Clio for this matter (used for reconciliation only). */
  clioTrustBalance?: Cents;
  lastSyncedAt?: ISOTimestamp;
  syncError?: string;
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

export type AccountType = 'TRUST' | 'OPERATING' | 'UNKNOWN';

export type PaymentKind =
  /** Money received from (or on behalf of) a client. */
  | 'RECEIPT'
  /** Money returned to a client. */
  | 'REFUND'
  /** Reversal of a prior receipt (NSF, chargeback, entry error recorded as reversal). */
  | 'REVERSAL';

/**
 * A cash movement between the client and the firm, as recorded in Clio.
 * NOTE: a payment collected through Clio is NOT the same as a payment applied
 * to an invoice. Application to invoices is modelled separately as `Allocation`.
 */
export interface Payment {
  id: string;
  source: SourceRef;
  matterId: string | null;
  clientId: string | null;
  date: ISODate;
  /** Always positive. Direction is given by `kind`. */
  amount: Cents;
  account: AccountType;
  kind: PaymentKind;
  reference?: string;
  method?: string;
  description?: string;
  /** For REVERSAL (and refunds of a specific receipt): the payment being reversed. */
  reversesPaymentId?: string;
  /** Set when this record has been identified as a duplicate of another record. Duplicates never post. */
  duplicateOfId?: string;
}

export type AllocationAuthorization =
  /** Transaction exists in Clio as a completed, recorded transaction. */
  | 'RECORDED_IN_CLIO'
  /** Recorded in Clio and additionally approved in this application. */
  | 'RECORDED_AND_APPROVED'
  /** Suggested by this application; NOT executed in Clio. Never affects balances. */
  | 'PROPOSED';

/** Application of funds to an invoice. */
export interface Allocation {
  id: string;
  source: SourceRef;
  invoiceId: string;
  /** Operating receipt funding this allocation (required for OPERATING allocations). */
  paymentId?: string;
  /** TRUST = an application of retainer/trust funds to an invoice. */
  fundingAccount: 'TRUST' | 'OPERATING';
  amount: Cents;
  date: ISODate;
  authorization: AllocationAuthorization;
  authorizedBy?: string;
  voided?: boolean;
  voidedDate?: ISODate;
}

export type InvoiceState = 'DRAFT' | 'AWAITING_APPROVAL' | 'AWAITING_PAYMENT' | 'PAID' | 'VOID' | 'DELETED';

export interface Invoice {
  id: string;
  source: SourceRef;
  matterId: string;
  number: string;
  issuedDate: ISODate;
  dueDate?: ISODate;
  total: Cents;
  state: InvoiceState;
  /** When the invoice was voided/deleted in Clio. Required to post a dated reversal. */
  voidedDate?: ISODate;
  /** Balance as reported by Clio (reconciliation only). */
  clioBalance?: Cents;
  /** Composition of the invoice where known from line items. */
  lineKinds?: Array<'TIME' | 'FLAT_FEE' | 'EXPENSE' | 'OTHER'>;
}

export interface TimeEntry {
  id: string;
  source: SourceRef;
  matterId: string;
  date: ISODate;
  /** Decimal hours as string, e.g. "1.50". */
  hours: string;
  rate: Cents;
  amount: Cents;
  billable: boolean;
  /** Included on an issued invoice. */
  billed: boolean;
  invoiceId?: string;
  timekeeper?: string;
  description?: string;
}

export interface CreditNote {
  id: string;
  source: SourceRef;
  matterId: string;
  invoiceId?: string;
  date: ISODate;
  amount: Cents;
  reason?: string;
  voided?: boolean;
}

// ---------------------------------------------------------------------------
// Payment classification (Section 6)
// ---------------------------------------------------------------------------

export const PAYMENT_CLASSES = [
  'INITIAL_RETAINER',
  'RETAINER_REPLENISHMENT',
  'FLAT_FEE_PAYMENT',
  'INVOICE_PAYMENT',
  'TRUST_DEPOSIT',
  'EARNED_UPON_RECEIPT',
  'REFUND_REVERSAL',
  'UNIDENTIFIED',
] as const;
export type PaymentClass = (typeof PAYMENT_CLASSES)[number];

export const PAYMENT_CLASS_LABELS: Record<PaymentClass, string> = {
  INITIAL_RETAINER: 'Initial retainer',
  RETAINER_REPLENISHMENT: 'Retainer replenishment',
  FLAT_FEE_PAYMENT: 'Flat-fee payment',
  INVOICE_PAYMENT: 'Payment toward invoice',
  TRUST_DEPOSIT: 'Trust deposit',
  EARNED_UPON_RECEIPT: 'Earned-upon-receipt payment',
  REFUND_REVERSAL: 'Refund / reversal',
  UNIDENTIFIED: 'Unidentified / unallocated',
};

export type ClassificationStatus =
  /** Engine classified with sufficient confidence. */
  | 'AUTO'
  /** Engine could not classify confidently. Funds are held as unclassified. */
  | 'NEEDS_REVIEW'
  /** Staff approved the engine's suggestion. */
  | 'APPROVED'
  /** Staff replaced the engine's suggestion. */
  | 'CORRECTED';

export interface Evidence {
  label: string;
  value: string;
  source?: SourceRef;
}

export interface ClassificationResult {
  paymentId: string;
  suggested: PaymentClass;
  status: 'AUTO' | 'NEEDS_REVIEW';
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  reasons: string[];
  evidence: Evidence[];
}

/** A human decision on a payment's classification. Stored append-only; latest wins. */
export interface ClassificationDecision {
  paymentId: string;
  classification: PaymentClass;
  status: 'APPROVED' | 'CORRECTED';
  decidedBy: string;
  decidedAt: ISOTimestamp;
  reason: string;
}

// ---------------------------------------------------------------------------
// Adjustments (approved, append-only)
// ---------------------------------------------------------------------------

/** An approved adjustment entry in this application's ledger. Never written back to Clio. */
export interface Adjustment {
  id: string;
  matterId: string;
  date: ISODate;
  description: string;
  /** Signed bucket deltas. Must preserve the ledger identities (validated). */
  effects: Partial<Record<Bucket, Cents>>;
  approvedBy: string;
  approvedAt: ISOTimestamp;
  reason: string;
  discrepancyId?: string;
  reversesAdjustmentId?: string;
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

/**
 * Ledger buckets. These are deliberately separate: cash receipts, earned revenue,
 * trust liabilities and receivables are never combined into one figure.
 */
export const BUCKETS = [
  /** Gross money received (receipts net of reversals). Cash basis. */
  'cashReceived',
  /** Money returned to clients. */
  'refunds',
  /** Funds held in trust for the matter (retainer / advance funds available). A liability. */
  'trustBalance',
  /** Fees recognised as earned (modified cash basis — see ACCOUNTING_BASIS). */
  'earnedFees',
  /** Issued invoice charges net of voids. */
  'invoiced',
  /** Amounts applied to invoices (from operating receipts or trust). */
  'paymentsApplied',
  /** Of paymentsApplied: the portion applied from trust (retainer consumed). */
  'retainerConsumed',
  /** Credit notes applied to invoices. */
  'creditsApplied',
  /** Accounts receivable: invoiced − applied − credits. */
  'arOutstanding',
  /** Classified receipts held in operating that are not yet applied/earned (client credit). */
  'unappliedFunds',
  /** Receipts awaiting classification review. Never treated as earned or as retainer. */
  'unclassifiedFunds',
] as const;
export type Bucket = (typeof BUCKETS)[number];

export type BucketValues = Record<Bucket, Cents>;

export const BUCKET_LABELS: Record<Bucket, string> = {
  cashReceived: 'Payments received',
  refunds: 'Refunds',
  trustBalance: 'Retainer / trust funds available',
  earnedFees: 'Fees earned',
  invoiced: 'Invoices issued',
  paymentsApplied: 'Payments applied to invoices',
  retainerConsumed: 'Retainer consumed',
  creditsApplied: 'Credits applied',
  arOutstanding: 'Outstanding receivables',
  unappliedFunds: 'Unapplied client funds',
  unclassifiedFunds: 'Funds pending classification',
};

export type LedgerEntryType =
  | 'RETAINER_DEPOSIT'
  | 'TRUST_DEPOSIT'
  | 'EARNED_UPON_RECEIPT'
  | 'FLAT_FEE_EARNED'
  | 'RECEIPT_UNAPPLIED'
  | 'RECEIPT_UNCLASSIFIED'
  | 'INVOICE_ISSUED'
  | 'INVOICE_VOIDED'
  | 'PAYMENT_APPLIED'
  | 'TRUST_APPLIED'
  | 'CREDIT_NOTE'
  | 'REFUND'
  | 'REVERSAL'
  | 'ADJUSTMENT';

export interface LedgerEntry {
  /** Deterministic sequence within the matter ledger. */
  seq: number;
  /** Stable identifier derived from the source record(s), e.g. "pay:123", "alloc:55". */
  key: string;
  matterId: string;
  date: ISODate;
  type: LedgerEntryType;
  description: string;
  /** Signed bucket deltas. */
  effects: Partial<Record<Bucket, Cents>>;
  /** Balances after this entry. */
  balances: BucketValues;
  sources: SourceRef[];
  paymentId?: string;
  invoiceId?: string;
  classification?: PaymentClass;
  classificationStatus?: ClassificationStatus;
  warnings?: string[];
}

export const ACCOUNTING_BASIS =
  'Modified cash basis. Cash receipts are recorded when received. Fees are recognised as earned only when ' +
  '(a) trust funds are applied to an issued invoice by a recorded, authorised transaction, (b) an operating ' +
  'receipt is applied to an issued invoice, or (c) a receipt is classified as earned upon receipt / flat fee ' +
  'earned on receipt under a verified fee arrangement. Trust balances are client liabilities, not revenue. ' +
  'Receivables are issued invoices less applied payments and credits.';
