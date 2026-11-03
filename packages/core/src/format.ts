/** Display formatting shared by server exports and the web UI. */
import type { ISODate } from './types.js';

export const FIRM_TIME_ZONE = 'America/New_York';

/** "2026-11-03" → "11/03/2026" */
export function formatDate(d: ISODate | null | undefined): string {
  if (!d) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : d;
}

/** ISO timestamp → "11/03/2026 09:15 AM ET" in Eastern Time. */
export function formatTimestampET(ts: string | Date | null | undefined): string {
  if (!ts) return '';
  const dt = typeof ts === 'string' ? new Date(ts) : ts;
  if (Number.isNaN(dt.getTime())) return String(ts);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: FIRM_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: true,
  }).formatToParts(dt);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${g('month')}/${g('day')}/${g('year')} ${g('hour')}:${g('minute')} ${g('dayPeriod')} ET`;
}

/** Today's date in the firm's time zone as ISO date. */
export function todayET(now: Date = new Date()): ISODate {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: FIRM_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return parts; // en-CA yields YYYY-MM-DD
}
