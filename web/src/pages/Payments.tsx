import { useState } from 'react';
import { Badge, DataTable, ErrorBox, Loading, MatterLink, Money, Page, SourceLinks } from '../components/ui';
import { FilterBar } from '../components/FilterBar';
import { useAuth } from '../lib/auth';
import { useApi, useFilters } from '../lib/hooks';
import { label } from '../lib/format';
import { ClassifyModal } from './MatterDetail';

export function Payments() {
  const { query } = useFilters();
  const { data, error, reload } = useApi(`/api/payments?${query}`, [query]);
  const dash = useApi(`/api/dashboard?${query}`, [query]);
  const { can } = useAuth();
  const [status, setStatus] = useState('');
  const [sel, setSel] = useState<any>(null);
  const rows = (data?.payments ?? []).filter((p: any) => !status || p.status === status);
  return (
    <Page title="Payments" subtitle="Every payment collected through Clio, its classification, and how much of it has been applied to invoices. Collecting a payment is not the same as applying it to an invoice.">
      <FilterBar attorneys={dash.data?.options.attorneys} clients={dash.data?.options.clients} />
      <ErrorBox error={error} />
      {!data ? <Loading /> : (
        <DataTable rows={rows} rowKey={(r: any) => r.id} initialSort={{ key: 'date', dir: -1 }} searchKeys={['matterNumber', 'clientName', 'reference', 'sourceId']}
          filters={<label className="inline">Status <select value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All</option>{['AUTO', 'APPROVED', 'CORRECTED', 'NEEDS_REVIEW', 'DUPLICATE'].map((s) => <option key={s} value={s}>{label(s)}</option>)}</select></label>}
          rowClass={(r: any) => (r.status === 'NEEDS_REVIEW' ? 'warn-row' : r.status === 'DUPLICATE' ? 'muted-row' : undefined)}
          columns={[
            { key: 'date', label: 'Date', type: 'date' },
            { key: 'matterNumber', label: 'Matter', render: (r: any) => <MatterLink id={r.matterId} number={r.matterNumber ?? 'Unassigned'} /> },
            { key: 'clientName', label: 'Client' },
            { key: 'amount', label: 'Amount', type: 'money' },
            { key: 'kind', label: 'Kind', render: (r: any) => label(r.kind) },
            { key: 'account', label: 'Account', render: (r: any) => label(r.account) },
            { key: 'classification', label: 'Classification', render: (r: any) => label(r.classification ?? r.suggested) },
            { key: 'status', label: 'Status', render: (r: any) => <Badge value={r.status} /> },
            { key: 'appliedToInvoices', label: 'Applied to invoices', render: (r: any) => <Money v={r.appliedToInvoices} /> },
            { key: 'reference', label: 'Reference' },
            { key: 'src', label: 'Source', render: (r: any) => <SourceLinks sources={[{ system: r.system, recordType: 'payment', recordId: r.sourceId, url: r.clioUrl ?? undefined }]} /> },
            { key: 'act', label: '', render: (r: any) => can('review:classify') && r.matterId && r.status !== 'DUPLICATE' ? <button className="btn small" onClick={(e) => { e.stopPropagation(); setSel(r); }}>{r.status === 'NEEDS_REVIEW' ? 'Review' : 'Correct'}</button> : null },
          ]} />
      )}
      {sel && <ClassifyModal payment={sel} onClose={() => setSel(null)} onDone={() => { setSel(null); reload(); }} />}
    </Page>
  );
}
