import { useFilters } from '../lib/hooks';
import { LABELS } from '../lib/format';

const PERIODS = [['daily', 'Today'], ['weekly', 'This week'], ['monthly', 'Month to date'], ['quarterly', 'Quarter to date'], ['ytd', 'Year to date'], ['all', 'All time'], ['custom', 'Custom']] as const;

export function FilterBar({ attorneys = [], clients = [], show = ['period', 'attorney', 'client', 'billingType', 'matterStatus', 'paymentStatus'] }: {
  attorneys?: string[]; clients?: Array<{ id: string; name: string }>; show?: string[];
}) {
  const { filters: f, set } = useFilters();
  return (
    <div className="filters" role="group" aria-label="Filters">
      {show.includes('period') && (
        <>
          <label>Period
            <select value={f.period || 'custom'} onChange={(e) => set({ period: e.target.value, from: '', to: '' })}>
              {PERIODS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label>From<input type="date" value={f.from} onChange={(e) => set({ from: e.target.value })} /></label>
          <label>To<input type="date" value={f.to} onChange={(e) => set({ to: e.target.value })} /></label>
        </>
      )}
      {show.includes('attorney') && (
        <label>Attorney
          <select value={f.attorney} onChange={(e) => set({ attorney: e.target.value })}>
            <option value="">All</option>
            {attorneys.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </label>
      )}
      {show.includes('client') && clients.length > 0 && (
        <label>Client
          <select value={f.clientId} onChange={(e) => set({ clientId: e.target.value })}>
            <option value="">All</option>
            {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
      )}
      {show.includes('billingType') && (
        <label>Billing type
          <select value={f.billingType} onChange={(e) => set({ billingType: e.target.value })}>
            <option value="">All</option>
            {['ADVANCE_RETAINER_HOURLY', 'EARNED_UPON_RECEIPT', 'FLAT_FEE', 'HOURLY_NO_RETAINER', 'HYBRID', 'UNCLASSIFIED'].map((t) => <option key={t} value={t}>{LABELS[t]}</option>)}
          </select>
        </label>
      )}
      {show.includes('matterStatus') && (
        <label>Matter status
          <select value={f.matterStatus} onChange={(e) => set({ matterStatus: e.target.value })}>
            <option value="">All</option>
            {['OPEN', 'PENDING', 'CLOSED'].map((t) => <option key={t} value={t}>{LABELS[t]}</option>)}
          </select>
        </label>
      )}
      {show.includes('paymentStatus') && (
        <label>Payment status
          <select value={f.paymentStatus} onChange={(e) => set({ paymentStatus: e.target.value })}>
            <option value="">All</option>
            {['PAID', 'PARTIALLY_PAID', 'UNPAID', 'NO_INVOICES', 'NEEDS_REVIEW'].map((t) => <option key={t} value={t}>{LABELS[t]}</option>)}
          </select>
        </label>
      )}
      <button className="link" onClick={() => set({ period: 'ytd', from: '', to: '', attorney: '', clientId: '', billingType: '', matterStatus: '', paymentStatus: '' })}>Reset</button>
    </div>
  );
}
