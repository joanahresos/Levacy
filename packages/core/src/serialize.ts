/**
 * JSON transport for values containing bigint cents. Money crosses the wire as
 * decimal strings ("1375.00") — never as floating-point numbers.
 */
import { toDecimalString } from './money.js';

export function toJSONSafe<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? toDecimalString(v) : v instanceof Set ? [...v] : v instanceof Map ? Object.fromEntries(v) : v)));
}
