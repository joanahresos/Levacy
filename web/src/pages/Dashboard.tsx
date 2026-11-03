import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Card, DataTable, ErrorBox, Loading, MatterLink, Modal, Money, Page, ProvisionalBanner, SourceLinks } from '../components/ui';
import { FilterBar } from '../components/FilterBar';
import { useApi, useFilters } from '../lib/hooks';
import { date, label, ts, usd } from '../lib/format';

const CATEGORIES: Array<[string, string, string]> = [
  ['CASH', 'Cash receipts', 'Money received or returned. Not revenue.'],
  ['REVENUE', 'Earned revenue', 'Fees recognised as earned under the accounting basis.'],
  ['TRUST_LIABILITY', 'Trust liabilities', 'Client funds held in trust — owed to clients until applied.'],
  ['RECEIVABLE', 'Receivables', 'Issued invoices and what remains owed.'],
  ['CLIENT_FUNDS', 'Client credits', 'Operating funds held for clients and overpayments.'],
  ['WORK_IN_PROGRESS', 'Work in progress', 'Billable time not yet invoiced.'],
  ['CONTROL', 'Controls', 'Items that must be resolved before figures are final.'],
];

export function Dashboard() {
  const { query } = useFilters();
  const { data, error, loading } = useApi(`/api/dashboard?${query}`, [query]);
  const [drill, setDrill] = useState<string | null>(null);
  return (
    <Page title="Financial Dashboard" subtitle={data ? `${data.matterCount} matters · period ${date(data.filter.from) === '—' ? 'inception' : date(data.filter.from)} – ${date(data.filter.to)} · balances as of ${date(data.filter.to)}` : undefined}
      actions={data?.lastSync && <span className="muted">Last sync: {ts(data.lastSync.finished_at ?? data.lastSync.started_at)} · <Badge value={data.lastSync.status === 'SUCCEEDED' ? 'Reconciled' : data.lastSync.status === 'FAILED' ? 'Sync Error' : 'UNDER_REVIEW'} text={`${data.lastSync.source} ${data.lastSync.status.toLowerCase()}`} /></span>}>
      <FilterBar attorneys={data?.options.attorneys} clients={data?.options.clients} />
      <ErrorBox error={error} />
      {loading && !data && <Loading />}
      {data && (
        <>
          <ProvisionalBanner show={data.provisional} detail={<Link to="/review">Open the review queue</Link>} />
          {CATEGORIES.map(([cat, title, help]) => {
            const ms = data.metrics.filter((m: any) => m.category === cat);
            if (!ms.length) return null;
            return (
              <section key={cat} className="metric-group">
                <h2>{title} <small>{help}</small></h2>
                <div className="metrics">
                  {ms.map((m: any) => (
                    <button key={m.key} className={`metric ${cat.toLowerCase()}`} onClick={() => setDrill(m.key)} title={m.description}>
                      <span className="m-label">{m.label}</span>
                      <span className="m-value">{m.unit === 'USD' ? usd(m.value) : Number(m.value).toLocaleString()}</span>
                      <span className="m-basis">{m.basis === 'FLOW' ? 'Activity in period' : m.basis === 'BALANCE' ? `Balance at ${date(data.filter.to)}` : 'Open items'} · view transactions →</span>
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </>
      )}
      {drill && <Drilldown metric={drill} query={query} onClose={() => setDrill(null)} />}
    </Page>
  );
}

function Drilldown({ metric, query, onClose }: { metric: string; query: string; onClose: () => void }) {
  const { data, error } = useApi(`/api/dashboard/drilldown/${metric}?${query}`, [metric, query]);
  const isCount = metric === 'discrepancies' || metric === 'mattersNeedingReview';
  return (
    <Modal title={data?.metric?.label ?? 'Supporting transactions'} onClose={onClose}>
      <ErrorBox error={error} />
      {!data && !error && <Loading />}
      {data && (
        <>
          {data.metric && <p className="muted">{data.metric.description}</p>}
          {!isCount && data.total !== undefined && (
            <div className="recon-check">Sum of supporting transactions: <Money v={data.total} strong /> {data.metric && (data.total === data.metric.value ? <Badge value="Reconciled" text="Ties to dashboard total" /> : <Badge value="Sync Error" text="Does not tie — report this" />)}</div>
          )}
          <DataTable rows={data.rows} rowKey={(r: any) => `${r.entryKey ?? r.discrepancyId ?? r.matterId}-${r.date}-${r.description}`} initialSort={{ key: 'date', dir: 1 }}
            searchKeys={['matterNumber', 'clientName', 'description', 'kind']}
            columns={[
              { key: 'date', label: 'Date', type: 'date' },
              { key: 'matterNumber', label: 'Matter', render: (r: any) => <MatterLink id={r.matterId} number={r.matterNumber} /> },
              { key: 'clientName', label: 'Client' },
              { key: 'kind', label: 'Type', render: (r: any) => label(r.kind) },
              { key: 'description', label: 'Description', render: (r: any) => r.discrepancyId ? <Link to={`/reconciliation/${r.discrepancyId}`}>{r.description}</Link> : r.description },
              ...(isCount ? [] : [{ key: 'amount', label: 'Amount', type: 'money' as const }]),
              { key: 'sources', label: 'Source records', render: (r: any) => <SourceLinks sources={r.sources ?? []} /> },
            ]} />
        </>
      )}
    </Modal>
  );
}
