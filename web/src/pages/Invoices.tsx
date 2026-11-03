import { useState } from 'react';
import { Badge, DataTable, ErrorBox, Loading, MatterLink, Money, Page, SourceLinks } from '../components/ui';
import { FilterBar } from '../components/FilterBar';
import { useApi, useFilters } from '../lib/hooks';
import { cents, label } from '../lib/format';

export function Invoices() {
  const { query } = useFilters();
  const { data, error } = useApi(`/api/invoices?${query}`, [query]);
  const dash = useApi(`/api/dashboard?${query}`, [query]);
  const [status, setStatus] = useState('');
  const rows = (data?.invoices ?? []).filter((i: any) => !status || (status === 'PAST_DUE' ? i.pastDue : i.status === status));
  return (
    <Page title="Invoices" subtitle="Balances are calculated from invoice totals less recorded applications and credits, and compared with the balance Clio reports.">
      <FilterBar attorneys={dash.data?.options.attorneys} clients={dash.data?.options.clients} />
      <ErrorBox error={error} />
      {!data ? <Loading /> : (
        <DataTable rows={rows} rowKey={(r: any) => r.invoiceId} initialSort={{ key: 'issuedDate', dir: -1 }} searchKeys={['number', 'matterNumber', 'clientName']}
          filters={<label className="inline">Status <select value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All</option>{['Unpaid', 'Partially Paid', 'Paid', 'Overpaid', 'Void', 'Draft'].map((s) => <option key={s}>{s}</option>)}<option value="PAST_DUE">Past due</option></select></label>}
          rowClass={(r: any) => (r.clioBalance !== null && r.status !== 'Draft' && cents(r.clioBalance) !== (r.status === 'Void' ? 0n : cents(r.balance)) ? 'warn-row' : undefined)}
          columns={[
            { key: 'number', label: 'Invoice #' },
            { key: 'matterNumber', label: 'Matter', render: (r: any) => <MatterLink id={r.matterId} number={r.matterNumber} /> },
            { key: 'clientName', label: 'Client' },
            { key: 'billingType', label: 'Arrangement', render: (r: any) => label(r.billingType ?? 'UNCLASSIFIED') },
            { key: 'issuedDate', label: 'Issued', type: 'date' }, { key: 'dueDate', label: 'Due', type: 'date' },
            { key: 'total', label: 'Total', type: 'money' }, { key: 'appliedFromTrust', label: 'From retainer', type: 'money' }, { key: 'applied', label: 'Applied (all)', type: 'money' },
            { key: 'credited', label: 'Credits', type: 'money' },
            { key: 'balance', label: 'Balance', type: 'money', render: (r: any) => <Money v={r.balance} strong /> },
            { key: 'clioBalance', label: 'Clio balance', type: 'money' },
            { key: 'status', label: 'Status', render: (r: any) => <>{<Badge value={r.status} />}{r.pastDue && <> <Badge value="HIGH" text={`${r.daysPastDue}d past due`} /></>}</> },
            { key: 'retainerAvailable', label: 'Retainer on matter', type: 'money' },
            { key: 'src', label: 'Source', render: (r: any) => <SourceLinks sources={[r.source]} /> },
          ]} />
      )}
    </Page>
  );
}
