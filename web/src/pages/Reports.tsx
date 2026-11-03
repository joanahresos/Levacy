import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Badge, Card, ErrorBox, Loading, Money, Page, ProvisionalBanner } from '../components/ui';
import { FilterBar } from '../components/FilterBar';
import { useAuth } from '../lib/auth';
import { useApi, useFilters } from '../lib/hooks';
import { date, ts } from '../lib/format';

export function Reports() {
  const { query } = useFilters();
  const [params, setParams] = useSearchParams();
  const list = useApi('/api/reports');
  const dash = useApi(`/api/dashboard?${query}`, [query]);
  const { can } = useAuth();
  const report = params.get('report') ?? 'executive-summary';
  const extra = params.get('matterId') ? `&matterId=${params.get('matterId')}` : '';
  const needsClient = report === 'client-statement' && !params.get('clientId') && !params.get('matterId');
  const { data, error, loading } = useApi(needsClient ? null : `/api/reports/${report}?${query}${extra}`, [report, query, extra]);
  const pick = (id: string) => { const n = new URLSearchParams(params); n.set('report', id); setParams(n, { replace: true }); };
  const href = (fmt: string) => `/api/reports/${report}?${query}${extra}&format=${fmt}`;
  return (
    <Page title="Reporting Center" subtitle="Reports are generated from the same ledger as the dashboard. Each states its accounting basis, period, source records, generation time and reconciliation status.">
      <FilterBar attorneys={dash.data?.options.attorneys} clients={dash.data?.options.clients} />
      <div className="reports-layout">
        <nav className="report-list" aria-label="Reports">
          {list.data?.reports.map((r: any, i: number) => <button key={r.id} className={r.id === report ? 'on' : ''} onClick={() => pick(r.id)}>{i + 1}. {r.title}</button>)}
        </nav>
        <div>
          {needsClient && <div className="notice">Select a client in the filters (or open a matter and choose “Client statement”) to generate a Client Financial Statement.</div>}
          <ErrorBox error={error} />
          {loading && <Loading />}
          {data && (
            <>
              <Card title={data.title} actions={can('reports:export') && <>{['xlsx', 'csv', 'pdf'].map((f) => <a key={f} className="btn" href={href(f)}>{f === 'xlsx' ? 'Excel' : f.toUpperCase()}</a>)}</>}>
                <ProvisionalBanner show={data.reconciliation.status === 'PROVISIONAL'} />
                <dl className="kv report-meta">
                  <div><dt>Period</dt><dd>{data.period.label}</dd></div>
                  <div><dt>Scope</dt><dd>{data.scope}</dd></div>
                  <div><dt>Reconciliation status</dt><dd><Badge value={data.reconciliation.status} /> {data.reconciliation.statement}</dd></div>
                  <div><dt>Accounting basis</dt><dd className="small">{data.accountingBasis}</dd></div>
                  <div><dt>Source records</dt><dd>{Object.entries(data.sourceRecords).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'none'}</dd></div>
                  <div><dt>Generated</dt><dd>{ts(data.generatedAt)} by {data.generatedBy}</dd></div>
                </dl>
              </Card>
              {data.sections.map((s: any, i: number) => <ReportSection key={i} s={s} />)}
              {data.notes.map((n: string, i: number) => <p key={i} className="fine">Note: {n}</p>)}
            </>
          )}
        </div>
      </div>
    </Page>
  );
}

function cell(v: any, type: string) {
  if (v === null || v === undefined || v === '') return '—';
  if (type === 'money') return <Money v={String(v)} />;
  if (type === 'date') return date(String(v));
  return String(v);
}

function ReportSection({ s }: { s: any }) {
  return (
    <Card title={s.title}>
      <div className="table-scroll">
        <table className="data">
          <thead><tr>{s.columns.map((c: any) => <th key={c.key} className={['money', 'number', 'percent'].includes(c.type) ? 'r' : ''}>{c.label}</th>)}</tr></thead>
          <tbody>
            {s.rows.length === 0 && <tr><td colSpan={s.columns.length} className="empty">No rows.</td></tr>}
            {s.rows.map((r: any, i: number) => (
              <tr key={i}>{s.columns.map((c: any, j: number) => <td key={c.key} className={['money', 'number', 'percent'].includes(c.type) ? 'r' : ''}>{j === 0 && r._drill ? <a href={r._drill}>{cell(r[c.key], c.type)}</a> : cell(r[c.key], c.type)}</td>)}</tr>
            ))}
          </tbody>
          {s.totals && <tfoot><tr>{s.columns.map((c: any, j: number) => <td key={c.key} className={['money', 'number', 'percent'].includes(c.type) ? 'r' : ''}><strong>{j === 0 ? 'Total' : c.key in s.totals ? cell(s.totals[c.key], c.type) : ''}</strong></td>)}</tr></tfoot>}
        </table>
      </div>
      {s.note && <p className="fine">{s.note}</p>}
    </Card>
  );
}

export { useEffect };
