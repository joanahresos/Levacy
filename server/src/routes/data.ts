/**
 * Read endpoints: dashboard, matters, payments, retainers, invoices, search, reports.
 * Every figure is computed from source transactions per request.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  BILLING_CLASSIFICATIONS, buildReport, computeMetrics, drilldown, filterMatters, matterNeedsReview, matterPaymentStatus,
  METRIC_KEYS, PAYMENT_CLASS_LABELS, REPORTS, standardPeriod, todayET, toCents, type ControlCounts, type MatterFinancials,
  type MetricKey, type PortfolioFilter, type ReportId,
} from '@levacy/core';
import type { AppDeps } from '../app.js';
import { audit } from '../audit.js';
import { can } from '../auth/rbac.js';
import { HttpError, requirePermission, type SessionUser } from '../auth/session.js';
import { render, type ExportFormat } from '../exports/render.js';
import { sha256 } from '../crypto.js';
import type { Db } from '../db/pool.js';
import { buildFinancials, ledgerPolicy, loadDataSet, scopeFor } from '../repo/data.js';
import { loadDiscrepancies } from '../services/reconciliation.js';

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const FilterQuery = z.object({
  from: DateStr.optional(),
  to: DateStr.optional(),
  period: z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'ytd', 'all', 'custom']).optional(),
  attorney: z.string().max(200).optional(),
  clientId: z.string().uuid().optional(),
  matterId: z.string().uuid().optional(),
  billingType: z.enum([...BILLING_CLASSIFICATIONS, 'UNCLASSIFIED']).optional(),
  matterStatus: z.enum(['OPEN', 'PENDING', 'CLOSED']).optional(),
  paymentStatus: z.enum(['PAID', 'UNPAID', 'PARTIALLY_PAID', 'NO_INVOICES', 'NEEDS_REVIEW']).optional(),
});

export function parseFilter(q: unknown): PortfolioFilter & { to: string } {
  const f = FilterQuery.parse(q ?? {});
  const today = todayET();
  let { from, to } = f;
  if (f.period && f.period !== 'custom' && f.period !== 'all') ({ from, to } = standardPeriod(f.period, to ?? today));
  if (f.period === 'all') from = undefined;
  to ??= today;
  if (from && from > to) throw new HttpError(400, '"from" must be on or before "to"');
  return { ...f, from, to };
}

export interface Portfolio {
  all: MatterFinancials[];
  matters: MatterFinancials[];
  filter: PortfolioFilter & { to: string };
  controls: ControlCounts;
  discrepancies: Awaited<ReturnType<typeof loadDiscrepancies>>;
}

export async function portfolio(db: Db, user: SessionUser, query: unknown): Promise<Portfolio> {
  const filter = parseFilter(query);
  const ds = await loadDataSet(db, scopeFor(user));
  const all = buildFinancials(ds, await ledgerPolicy(db), filter.to);
  const matters = filterMatters(all, filter);
  const discrepancies = await loadDiscrepancies(db, all.map((m) => m.matter.id));
  const open = discrepancies.filter((d) => ['DETECTED', 'UNDER_REVIEW', 'APPROVED', 'CORRECTED'].includes(d.status) && d.severity !== 'INFO' && (!d.matterId || matters.some((m) => m.matter.id === d.matterId)));
  return { all, matters, filter, discrepancies, controls: { openDiscrepancies: open.length, openDiscrepancyMatterIds: new Set(open.map((d) => d.matterId).filter(Boolean) as string[]) } };
}

export function matterSummary(m: MatterFinancials, controls?: ControlCounts) {
  const openDisc = controls?.openDiscrepancyMatterIds.has(m.matter.id) ?? false;
  let recon: string;
  if (m.matter.syncError) recon = 'Sync Error';
  else if (matterNeedsReview(m, controls)) recon = 'Review Required';
  else recon = 'Reconciled';
  return {
    id: m.matter.id,
    matterNumber: m.matter.matterNumber,
    description: m.matter.description,
    clientId: m.matter.clientId,
    clientName: m.matter.clientName,
    responsibleAttorney: m.matter.responsibleAttorney ?? null,
    status: m.matter.status,
    billingType: m.arrangement?.classification ?? null,
    arrangementVerified: m.arrangement?.status === 'APPROVED',
    initialPayment: m.initialPayment,
    additionalPayments: m.additionalPayments,
    totalBillableTime: m.totalBillableTime,
    unbilledTime: m.unbilledTime,
    unbilledWip: m.unbilledWip,
    totalInvoiced: m.balances.invoiced,
    paymentsApplied: m.balances.paymentsApplied,
    availableRetainer: m.availableRetainer,
    earnedFees: m.balances.earnedFees,
    outstanding: m.balances.arOutstanding,
    additionalAmountDue: m.additionalAmountDue,
    unappliedFunds: m.balances.unappliedFunds,
    unclassifiedFunds: m.balances.unclassifiedFunds,
    cashReceived: m.balances.cashReceived,
    refunds: m.balances.refunds,
    creditsApplied: m.balances.creditsApplied,
    retainerConsumed: m.balances.retainerConsumed,
    pastDue: m.pastDueAmount,
    lastPaymentDate: m.lastPaymentDate,
    lastSyncedAt: m.matter.lastSyncedAt ?? null,
    syncError: m.matter.syncError ?? null,
    paymentStatus: matterPaymentStatus(m),
    reconciliationStatus: recon,
    openDiscrepancies: openDisc,
    pendingReview: m.pendingReview,
    clioUrl: m.matter.source.url ?? null,
  };
}

const sourceCounts = (ms: MatterFinancials[]) => {
  const counts: Record<string, number> = {};
  for (const m of ms) for (const e of m.entries) for (const s of e.sources) counts[s.system] = (counts[s.system] ?? 0) + 1;
  return counts;
};

export const dataRoutes = ({ db }: AppDeps) => async (app: FastifyInstance) => {
  const P = (req: FastifyRequest) => portfolio(db, requirePermission(req, 'dashboard:view'), req.query);

  app.get('/api/dashboard', async (req) => {
    const user = requirePermission(req, 'dashboard:view');
    const p = await portfolio(db, user, req.query);
    const lastSync = (await db.query(`SELECT source, status, finished_at, started_at FROM sync_runs ORDER BY started_at DESC LIMIT 1`)).rows[0] ?? null;
    return {
      filter: p.filter,
      // Count metrics are sent as plain numbers (bigint values would otherwise serialise as cents).
      metrics: computeMetrics(p.matters, p.filter, p.controls).map((m) => (m.unit === 'COUNT' ? { ...m, value: Number(m.value) } : m)),
      options: {
        attorneys: [...new Set(p.all.map((m) => m.matter.responsibleAttorney).filter(Boolean))].sort(),
        clients: [...new Map(p.all.map((m) => [m.matter.clientId, m.matter.clientName])).entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      },
      matterCount: p.matters.length,
      lastSync,
      provisional: p.controls.openDiscrepancies > 0 || p.matters.some((m) => matterNeedsReview(m, p.controls)),
    };
  });

  app.get('/api/dashboard/drilldown/:metric', async (req) => {
    const metric = z.enum(METRIC_KEYS).parse((req.params as { metric: string }).metric) as MetricKey;
    const p = await P(req);
    if (metric === 'discrepancies') {
      const ids = new Set(p.matters.map((m) => m.matter.id));
      return { metric, rows: p.discrepancies.filter((d) => ['DETECTED', 'UNDER_REVIEW', 'APPROVED', 'CORRECTED'].includes(d.status) && d.severity !== 'INFO' && (!d.matterId || ids.has(d.matterId))).map((d) => ({ matterId: d.matterId, matterNumber: d.matterNumber, clientName: '', date: d.firstDetectedAt.slice(0, 10), kind: d.type, description: d.title, sources: d.evidence, discrepancyId: d.id })) };
    }
    const metricValue = computeMetrics(p.matters, p.filter, p.controls).find((m) => m.key === metric)!;
    const rows = drilldown(metric, p.matters, p.filter, p.controls);
    if (metricValue.unit === 'COUNT') return { metric: { ...metricValue, value: Number(metricValue.value) }, rows: rows.map((r) => ({ ...r, amount: undefined })), total: rows.length };
    return { metric: metricValue, rows, total: rows.reduce((a, r) => a + r.amount, 0n) };
  });

  app.get('/api/matters', async (req) => {
    const user = requirePermission(req, 'matters:view');
    const p = await portfolio(db, user, req.query);
    return { filter: p.filter, matters: p.matters.map((m) => matterSummary(m, p.controls)) };
  });

  app.get('/api/matters/:id', async (req) => {
    const user = requirePermission(req, 'matters:view');
    const id = z.string().uuid().parse((req.params as { id: string }).id);
    const p = await portfolio(db, user, { ...(req.query as object), matterId: id });
    const m = p.matters[0];
    if (!m) throw new HttpError(404, 'Matter not found or not authorised');
    const arrangements = (await db.query(`SELECT a.*, cu.email AS created_by_email, au.email AS approved_by_email FROM fee_arrangements a LEFT JOIN users cu ON cu.id = a.created_by LEFT JOIN users au ON au.id = a.approved_by WHERE matter_id = $1 ORDER BY version DESC`, [id])).rows;
    const payments = (await db.query(`SELECT * FROM payments WHERE matter_id = $1 ORDER BY date, id`, [id])).rows;
    const adjustments = (await db.query(`SELECT a.*, r.email AS requested_by_email, d.email AS decided_by_email FROM adjustments a LEFT JOIN users r ON r.id = a.requested_by LEFT JOIN users d ON d.id = a.decided_by WHERE matter_id = $1 ORDER BY requested_at DESC`, [id])).rows;
    const tracker = (await db.query(`SELECT r.ref, r.tab, r.role, r.reported_billing_type, r.money, r.superseded_fields FROM tracker_rows r JOIN tracker_imports i ON i.id = r.import_id AND i.active WHERE r.matter_number = $1`, [m.matter.matterNumber])).rows;
    return {
      summary: matterSummary(m, p.controls),
      arrangement: m.arrangement,
      arrangements,
      ledger: m.entries,
      balances: m.balances,
      invoices: m.invoices,
      payments: payments.map((r) => {
        const c = m.classifications.find((x) => x.paymentId === r.id);
        return { id: r.id, date: r.date, amount: r.amount, account: r.account, kind: r.kind, reference: r.reference, system: r.system, sourceId: r.source_id, clioUrl: r.clio_url, duplicateOf: r.duplicate_of_id, classification: c?.classification ?? null, classificationLabel: c?.classification ? PAYMENT_CLASS_LABELS[c.classification] : null, status: c?.status ?? 'NEEDS_REVIEW', suggested: c?.engine.suggested, reasons: c?.engine.reasons ?? [], evidence: c?.engine.evidence ?? [], decision: c?.decision ?? null };
      }),
      timeSummary: { totalBillable: m.totalBillableTime, unbilled: m.unbilledTime, unbilledWip: m.unbilledWip, entries: m.timeEntries.length, utilization: m.workUtilization },
      unpostedTrustApplications: m.unpostedTrustApplications,
      crossMatterAllocations: m.crossMatterAllocations,
      duplicatesExcluded: m.duplicatesExcluded,
      warnings: m.warnings,
      identityViolations: m.identityViolations,
      discrepancies: p.discrepancies.filter((d) => d.matterId === id),
      adjustments,
      tracker,
    };
  });

  app.get('/api/payments', async (req) => {
    const user = requirePermission(req, 'matters:view');
    const p = await portfolio(db, user, req.query);
    const ids = p.matters.map((m) => m.matter.id);
    const rows = (await db.query(`SELECT * FROM payments WHERE matter_id = ANY($1::uuid[]) ${can(user.role, 'matters:view_all') ? 'OR matter_id IS NULL' : ''} ORDER BY date DESC, id`, [ids])).rows;
    const cls = new Map(p.matters.flatMap((m) => m.classifications.map((c) => [c.paymentId, { c, m }] as const)));
    return {
      payments: rows.filter((r) => (!p.filter.from || r.date >= p.filter.from) && r.date <= p.filter.to).map((r) => {
        const x = cls.get(r.id);
        return { id: r.id, date: r.date, amount: r.amount, account: r.account, kind: r.kind, reference: r.reference, method: r.method, system: r.system, sourceId: r.source_id, clioUrl: r.clio_url, matterId: r.matter_id, matterNumber: x?.m.matter.matterNumber ?? null, clientName: x?.m.matter.clientName ?? null, duplicateOf: r.duplicate_of_id, classification: x?.c.classification ?? null, suggested: x?.c.engine.suggested ?? 'UNIDENTIFIED', status: r.duplicate_of_id ? 'DUPLICATE' : x?.c.status ?? 'NEEDS_REVIEW', reasons: x?.c.engine.reasons ?? ['Payment is not associated with any matter.'], appliedToInvoices: x ? x.m.entries.filter((e) => e.paymentId === r.id && e.type === 'PAYMENT_APPLIED').reduce((a, e) => a + (e.effects.paymentsApplied ?? 0n), 0n) : 0n };
      }),
    };
  });

  app.get('/api/retainers', async (req) => {
    const user = requirePermission(req, 'matters:view');
    const p = await portfolio(db, user, req.query);
    return {
      retainers: p.matters.filter((m) => m.arrangement?.classification === 'ADVANCE_RETAINER_HOURLY' || m.arrangement?.classification === 'HYBRID' || m.entries.some((e) => e.effects.trustBalance)).map((m) => ({
        ...matterSummary(m, p.controls),
        deposited: m.entries.filter((e) => e.type === 'RETAINER_DEPOSIT' || e.type === 'TRUST_DEPOSIT').reduce((a, e) => a + (e.effects.trustBalance ?? 0n), 0n),
        clioTrustBalance: m.matter.clioTrustBalance ?? null,
        agreedRetainer: m.arrangement?.retainerAmount ?? null,
        unpostedTrustApplications: m.unpostedTrustApplications.length,
      })),
    };
  });

  app.get('/api/invoices', async (req) => {
    const user = requirePermission(req, 'matters:view');
    const p = await portfolio(db, user, req.query);
    return { invoices: p.matters.flatMap((m) => m.invoices.map((i) => ({ ...i, matterId: m.matter.id, matterNumber: m.matter.matterNumber, clientName: m.matter.clientName, attorney: m.matter.responsibleAttorney ?? null, billingType: m.arrangement?.classification ?? null, retainerAvailable: m.balances.trustBalance }))) };
  });

  app.get('/api/search', async (req) => {
    const user = requirePermission(req, 'matters:view');
    const q = z.object({ q: z.string().min(1).max(100) }).parse(req.query).q.trim();
    const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const scope = scopeFor(user);
    const attorneyClause = scope.attorneyName !== undefined ? 'AND m.responsible_attorney = $2' : '';
    const params = scope.attorneyName !== undefined ? [like, scope.attorneyName] : [like];
    const matters = (await db.query(`SELECT m.id, m.matter_number, m.description, c.name AS client_name FROM matters m LEFT JOIN clients c ON c.id = m.client_id WHERE (m.matter_number ILIKE $1 OR m.description ILIKE $1 OR c.name ILIKE $1) ${attorneyClause} ORDER BY m.matter_number LIMIT 20`, params)).rows;
    const invoices = (await db.query(`SELECT i.id, i.number, i.total, i.matter_id, m.matter_number, c.name AS client_name FROM invoices i JOIN matters m ON m.id = i.matter_id LEFT JOIN clients c ON c.id = m.client_id WHERE i.number ILIKE $1 ${attorneyClause} ORDER BY i.number LIMIT 20`, params)).rows;
    return { matters, invoices };
  });

  app.get('/api/reports', async (req) => {
    requirePermission(req, 'reports:view');
    return { reports: Object.entries(REPORTS).map(([id, title]) => ({ id, title })), formats: ['csv', 'xlsx', 'pdf'] };
  });

  app.get('/api/reports/:id', async (req, reply) => {
    const user = requirePermission(req, 'reports:view');
    const id = z.enum(Object.keys(REPORTS) as [ReportId, ...ReportId[]]).parse((req.params as { id: string }).id);
    const fmt = z.object({ format: z.enum(['json', 'csv', 'xlsx', 'pdf']).default('json') }).parse(req.query).format;
    if (fmt !== 'json') requirePermission(req, 'reports:export');
    const p = await portfolio(db, user, req.query);
    if (id === 'client-statement' && !p.filter.clientId && !p.filter.matterId) throw new HttpError(400, 'Client Financial Statement requires a client or matter filter');
    const costRates = (await db.query(`SELECT value FROM settings WHERE key = 'profitability.costRates'`)).rows[0]?.value ?? {};
    const report = buildReport(id, {
      matters: p.matters, filter: p.filter, generatedAt: new Date().toISOString(), generatedBy: user.email, discrepancies: p.discrepancies,
      sourceRecords: sourceCounts(p.matters), costRates: Object.fromEntries(Object.entries(costRates as Record<string, string>).map(([k, v]) => [k, toCents(v)])),
      scopeLabel: `${p.matters.length} matter(s)${p.filter.attorney ? ` · attorney ${p.filter.attorney}` : ''}${p.filter.billingType ? ` · ${p.filter.billingType}` : ''}`,
    });
    if (fmt === 'json') return report;
    const out = await render(report, fmt as ExportFormat);
    await db.query(`INSERT INTO report_exports(report_id, format, params, reconciliation_status, file_sha256, generated_by) VALUES ($1,$2,$3,$4,$5,$6)`, [id, fmt, JSON.stringify(p.filter), report.reconciliation.status, sha256(out.body), user.id]);
    await audit(db, user, { action: 'REPORT_EXPORTED', entityType: 'report', entityId: id, after: { format: fmt, filter: p.filter, status: report.reconciliation.status } }, req.ip);
    const name = `${id}_${p.filter.from ?? 'inception'}_${p.filter.to}${report.reconciliation.status === 'PROVISIONAL' ? '_PROVISIONAL' : ''}.${out.ext}`;
    reply.header('Content-Type', out.contentType).header('Content-Disposition', `attachment; filename="${name}"`);
    return reply.send(out.body);
  });
};
