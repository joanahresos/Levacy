import { formatDate, formatTimestampET, formatUSD, tryCents } from '@levacy/core';

/** Money arrives from the API as decimal strings ("1375.00"). Never parsed as float. */
export function usd(v: string | null | undefined): string {
  if (v === null || v === undefined || v === '') return '—';
  const c = tryCents(v);
  return c === null ? String(v) : formatUSD(c);
}
export const cents = (v: string | null | undefined): bigint => tryCents(v ?? '') ?? 0n;
export const isNeg = (v: string | null | undefined) => cents(v) < 0n;
export const isZero = (v: string | null | undefined) => cents(v) === 0n;
export const date = (d: string | null | undefined) => formatDate(d ?? null) || '—';
export const ts = (t: string | null | undefined) => formatTimestampET(t ?? null) || '—';

export const LABELS: Record<string, string> = {
  ADVANCE_RETAINER_HOURLY: 'Advance Retainer / Hourly',
  EARNED_UPON_RECEIPT: 'Earned Upon Receipt',
  FLAT_FEE: 'Flat Fee',
  HOURLY_NO_RETAINER: 'Hourly (No Retainer)',
  HYBRID: 'Hybrid / Custom',
  UNCLASSIFIED: 'Not classified',
  INITIAL_RETAINER: 'Initial retainer',
  RETAINER_REPLENISHMENT: 'Retainer replenishment',
  FLAT_FEE_PAYMENT: 'Flat-fee payment',
  INVOICE_PAYMENT: 'Payment toward invoice',
  TRUST_DEPOSIT: 'Trust deposit',
  REFUND_REVERSAL: 'Refund / reversal',
  UNIDENTIFIED: 'Unidentified / unallocated',
  RETAINER_DEPOSIT: 'Retainer deposit',
  RECEIPT_UNAPPLIED: 'Receipt (unapplied)',
  RECEIPT_UNCLASSIFIED: 'Receipt — needs review',
  INVOICE_ISSUED: 'Invoice issued',
  INVOICE_VOIDED: 'Invoice voided',
  PAYMENT_APPLIED: 'Payment applied',
  TRUST_APPLIED: 'Trust applied',
  CREDIT_NOTE: 'Credit note',
  REFUND: 'Refund',
  REVERSAL: 'Reversal',
  ADJUSTMENT: 'Adjustment',
  FLAT_FEE_EARNED: 'Flat fee earned',
  PAID: 'Paid', UNPAID: 'Unpaid', PARTIALLY_PAID: 'Partially Paid', NO_INVOICES: 'No invoices', NEEDS_REVIEW: 'Review Required',
  DETECTED: 'Detected', UNDER_REVIEW: 'Under Review', APPROVED: 'Approved', CORRECTED: 'Corrected', VERIFIED: 'Verified',
  OPEN: 'Open', PENDING: 'Pending', CLOSED: 'Closed', AUTO: 'Auto-classified', DUPLICATE: 'Duplicate (excluded)',
  TRUST: 'Trust', OPERATING: 'Operating', UNKNOWN: 'Unknown account',
};
export const label = (k: string | null | undefined) => (k ? LABELS[k] ?? k.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()) : '—');
