/**
 * Decimal-safe money.
 *
 * All monetary amounts are represented as integer cents in a `bigint`.
 * Floating-point arithmetic is never used for money. Values arriving as
 * strings (PostgreSQL NUMERIC, Clio JSON, CSV cells) are parsed exactly.
 */

export type Cents = bigint;

export const ZERO: Cents = 0n;

const MONEY_RE = /^\(?(-)?\$?\s*(-)?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)?(?:\.([0-9]+))?\)?$/;

/**
 * Parse a money value exactly. Accepts "1,234.56", "$1,234.56", "-12.5",
 * "(12.50)" (accounting negative), numbers with at most 2 decimals, and bigint cents.
 * Throws on anything ambiguous: we never guess at financial values.
 */
export function toCents(value: string | number | bigint): Cents {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new MoneyError(`Non-finite money value: ${value}`);
    // Use the shortest round-trip string representation then parse exactly.
    return toCents(String(value));
  }
  const raw = value.trim();
  if (raw === '') throw new MoneyError('Empty money value');
  const accountingNegative = raw.startsWith('(') && raw.endsWith(')');
  const m = MONEY_RE.exec(raw.replace(/\s+/g, ''));
  if (!m) throw new MoneyError(`Unparseable money value: "${value}"`);
  const negative = accountingNegative || m[1] === '-' || m[2] === '-';
  const whole = (m[3] ?? '0').replace(/,/g, '');
  let frac = m[4] ?? '';
  if (frac.length > 2) {
    // Only accept extra precision when it is all zeros (e.g. "12.5000" from NUMERIC(14,4)).
    if (/[^0]/.test(frac.slice(2))) throw new MoneyError(`Money value has sub-cent precision: "${value}"`);
    frac = frac.slice(0, 2);
  }
  frac = frac.padEnd(2, '0');
  const cents = BigInt(whole) * 100n + BigInt(frac);
  return negative ? -cents : cents;
}

/** Parse leniently: returns null for blank / unparseable input instead of throwing. */
export function tryCents(value: unknown): Cents | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') return null;
  try {
    return toCents(value);
  } catch {
    return null;
  }
}

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

export function sum(values: Iterable<Cents>): Cents {
  let total = 0n;
  for (const v of values) total += v;
  return total;
}

export function sumBy<T>(items: Iterable<T>, f: (item: T) => Cents): Cents {
  let total = 0n;
  for (const i of items) total += f(i);
  return total;
}

export const min = (a: Cents, b: Cents): Cents => (a < b ? a : b);
export const max = (a: Cents, b: Cents): Cents => (a > b ? a : b);
export const abs = (a: Cents): Cents => (a < 0n ? -a : a);
export const clampZero = (a: Cents): Cents => (a < 0n ? 0n : a);

/** Multiply hours (decimal string, e.g. "1.25") by an hourly rate in cents, rounding half away from zero. */
export function multiplyHours(hours: string | number, rate: Cents): Cents {
  const h = String(hours).trim();
  const m = /^(-)?([0-9]+)?(?:\.([0-9]+))?$/.exec(h);
  if (!m) throw new MoneyError(`Unparseable hours: "${hours}"`);
  const frac = m[3] ?? '';
  const scale = 10n ** BigInt(frac.length);
  const scaled = BigInt((m[2] ?? '0') + frac); // hours * scale
  const product = scaled * rate; // cents * scale
  let result = product / scale;
  const remainder = product % scale;
  if (remainder * 2n >= scale) result += 1n;
  return m[1] === '-' ? -result : result;
}

/** Canonical decimal string ("1234.56", "-0.50") for storage in NUMERIC columns and JSON transport. */
export function toDecimalString(c: Cents): string {
  const neg = c < 0n;
  const a = neg ? -c : c;
  const whole = a / 100n;
  const frac = (a % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

/** Format as USD, e.g. "$1,375.00" or "-$500.00". */
export function formatUSD(c: Cents): string {
  const neg = c < 0n;
  const a = neg ? -c : c;
  const whole = (a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (a % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}$${whole}.${frac}`;
}

/** Percentage (0-100, one decimal) of part / whole, exact integer math. Returns null when whole is 0. */
export function percent(part: Cents, whole: Cents): string | null {
  if (whole === 0n) return null;
  const tenths = (part * 1000n) / whole;
  const neg = tenths < 0n;
  const a = neg ? -tenths : tenths;
  return `${neg ? '-' : ''}${(a / 10n).toString()}.${(a % 10n).toString()}%`;
}

/** Parse decimal hours ("1.25") to integer hundredths of an hour, exactly. */
export function hoursToHundredths(hours: string | number): bigint {
  const m = /^(-)?(\d+)?(?:\.(\d+))?$/.exec(String(hours).trim());
  if (!m) throw new MoneyError(`Unparseable hours: "${hours}"`);
  const frac = (m[3] ?? '').padEnd(2, '0');
  if (/[^0]/.test(frac.slice(2))) throw new MoneyError(`Hours have more than 2 decimal places: "${hours}"`);
  const v = BigInt(m[2] ?? '0') * 100n + BigInt(frac.slice(0, 2));
  return m[1] ? -v : v;
}

/** Format hundredths of an hour as "12.50". */
export function formatHours(h: bigint): string {
  const neg = h < 0n;
  const a = neg ? -h : h;
  return `${neg ? '-' : ''}${a / 100n}.${(a % 100n).toString().padStart(2, '0')}`;
}
