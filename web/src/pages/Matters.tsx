import { useNavigate } from 'react-router-dom';
import { Badge, DataTable, ErrorBox, Loading, Page } from '../components/ui';
import { FilterBar } from '../components/FilterBar';
import { useApi, useFilters } from '../lib/hooks';
import { label } from '../lib/format';

export function Matters() {
  const { query } = useFilters();
  const { data, error } = useApi(`/api/matters?${query}`, [query]);
  const dash = useApi(`/api/dashboard?${query}`, [query]);
  const nav = useNavigate();
  return (
    <Page title="Matters" subtitle="Every matter's financial position, calculated from Clio transactions. Select a matter for its ledger.">
      <FilterBar attorneys={dash.data?.options.attorneys} clients={dash.data?.options.clients} />
      <ErrorBox error={error} />
      {!data ? <Loading /> : (
        <DataTable rows={data.matters} rowKey={(r: any) => r.id} onRowClick={(r: any) => nav(`/matters/${r.id}?${query}`)} initialSort={{ key: 'matterNumber', dir: 1 }}
          searchKeys={['matterNumber', 'clientName', 'description', 'responsibleAttorney']}
          columns={[
            { key: 'matterNumber', label: 'Matter #' },
            { key: 'clientName', label: 'Client' },
            { key: 'description', label: 'Description', render: (r: any) => <span className="clip">{r.description}</span> },
            { key: 'responsibleAttorney', label: 'Attorney' },
            { key: 'billingType', label: 'Arrangement', render: (r: any) => <>{label(r.billingType ?? 'UNCLASSIFIED')}{r.billingType && !r.arrangementVerified && <> <Badge value="NEEDS_REVIEW" text="Unverified" /></>}</> },
            { key: 'cashReceived', label: 'Paid', type: 'money' },
            { key: 'earnedFees', label: 'Earned', type: 'money' },
            { key: 'totalInvoiced', label: 'Invoiced', type: 'money' },
            { key: 'availableRetainer', label: 'Retainer available', type: 'money' },
            { key: 'additionalAmountDue', label: 'Client owes', type: 'money' },
            { key: 'unclassifiedFunds', label: 'Pending review', type: 'money' },
            { key: 'paymentStatus', label: 'Payment status', render: (r: any) => <Badge value={r.paymentStatus} /> },
            { key: 'reconciliationStatus', label: 'Reconciliation', render: (r: any) => <Badge value={r.reconciliationStatus} /> },
          ]} />
      )}
    </Page>
  );
}
