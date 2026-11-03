import { useNavigate } from 'react-router-dom';
import { Badge, DataTable, ErrorBox, Loading, Money, Page } from '../components/ui';
import { FilterBar } from '../components/FilterBar';
import { useApi, useFilters } from '../lib/hooks';
import { cents, label } from '../lib/format';

export function Retainers() {
  const { query } = useFilters();
  const { data, error } = useApi(`/api/retainers?${query}`, [query]);
  const dash = useApi(`/api/dashboard?${query}`, [query]);
  const nav = useNavigate();
  return (
    <Page title="Retainers" subtitle="Client funds held in trust. Retainer funds are applied to invoices only by recorded, authorised trust applications.">
      <FilterBar attorneys={dash.data?.options.attorneys} clients={dash.data?.options.clients} />
      <ErrorBox error={error} />
      {!data ? <Loading /> : (
        <DataTable rows={data.retainers} rowKey={(r: any) => r.id} onRowClick={(r: any) => nav(`/matters/${r.id}`)} initialSort={{ key: 'matterNumber', dir: 1 }}
          rowClass={(r: any) => (r.clioTrustBalance !== null && cents(r.clioTrustBalance) !== cents(r.availableRetainer) ? 'warn-row' : undefined)}
          columns={[
            { key: 'matterNumber', label: 'Matter #' }, { key: 'clientName', label: 'Client' }, { key: 'responsibleAttorney', label: 'Attorney' },
            { key: 'billingType', label: 'Arrangement', render: (r: any) => <>{label(r.billingType ?? 'UNCLASSIFIED')}{!r.arrangementVerified && <> <Badge value="NEEDS_REVIEW" text="Unverified" /></>}</> },
            { key: 'agreedRetainer', label: 'Agreed retainer', type: 'money' },
            { key: 'deposited', label: 'Deposited', type: 'money' },
            { key: 'retainerConsumed', label: 'Applied to invoices', type: 'money' },
            { key: 'refunds', label: 'Refunded', type: 'money' },
            { key: 'availableRetainer', label: 'Available retainer', type: 'money', render: (r: any) => <Money v={r.availableRetainer} strong /> },
            { key: 'clioTrustBalance', label: 'Clio trust balance', type: 'money' },
            { key: 'additionalAmountDue', label: 'Additional due', type: 'money' },
            { key: 'unbilledWip', label: 'Unbilled WIP', type: 'money' },
            { key: 'unpostedTrustApplications', label: 'Pending applications', type: 'number' },
            { key: 'reconciliationStatus', label: 'Status', render: (r: any) => <Badge value={r.reconciliationStatus} /> },
          ]} />
      )}
    </Page>
  );
}
