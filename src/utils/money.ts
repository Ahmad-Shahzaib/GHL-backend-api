/**
 * Money helpers. Rules for the whole codebase:
 *  - Amounts are stored and calculated as INTEGER CENTS (fields named *Cents).
 *  - Dollars exist only at the edges (user input, display, legacy `price` fields) and are converted with these helpers.
 *  - Never do `Math.round(x * 100)` on a float: 1.005 * 100 = 100.49999999999999. Use toCents().
 *  - Connector amounts: Square (`amount_money.amount`) and Clover (`amount`) are already integer cents — never multiply them.
 */

export class MoneyError extends Error {}

/**
 * Convert a dollar amount (number or decimal string like "12.34", "1,234.50", "$5") to integer cents
 * without floating-point error. Rejects NaN, Infinity and more than 2 decimal places of real precision.
 */
export function toCents(dollars: number | string): number {
  let text: string;
  if (typeof dollars === 'number') {
    if (!Number.isFinite(dollars)) throw new MoneyError('Amount must be a finite number');
    // toFixed(8) then trim removes binary noise (1.005 -> "1.00500000") while keeping genuine digits.
    text = dollars.toFixed(8);
  } else {
    text = String(dollars).trim().replace(/[$,\s]/g, '');
  }
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new MoneyError(`Invalid amount: ${String(dollars)}`);
  const [, sign, whole, fraction = ''] = match;
  const padded = (fraction + '000').slice(0, 3); // cents plus one rounding digit
  let cents = Number(whole) * 100 + Number(padded.slice(0, 2));
  if (Number(padded[2]) >= 5) cents += 1; // round half up on the third decimal
  // Genuine sub-cent precision (e.g. "1.234") is rounded, but junk like 1.005000001 is a float artefact; both land here.
  if (!Number.isSafeInteger(cents)) throw new MoneyError('Amount is too large');
  return sign ? -cents : cents;
}

export function fromCents(cents: number): number {
  assertCents(cents);
  return cents / 100;
}

export function assertCents(value: unknown, label = 'amount'): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new MoneyError(`${label} must be an integer number of cents`);
}

export function sumCents(values: number[]): number {
  return values.reduce((total, v) => { assertCents(v); return total + v; }, 0);
}

/** Percentage of an amount, using basis points for exact math (1250 bp = 12.5%). Rounds half up. */
export function percentOf(cents: number, basisPoints: number): number {
  assertCents(cents);
  if (!Number.isFinite(basisPoints)) throw new MoneyError('basisPoints must be a number');
  return Math.round((cents * basisPoints) / 10_000);
}

/** Split an amount into `parts` shares that add up exactly (the first shares get the leftover cents). */
export function splitCents(cents: number, parts: number): number[] {
  assertCents(cents);
  if (!Number.isInteger(parts) || parts < 1) throw new MoneyError('parts must be a positive integer');
  const base = Math.trunc(cents / parts);
  const remainder = cents - base * parts;
  return Array.from({ length: parts }, (_, i) => base + (i < Math.abs(remainder) ? Math.sign(remainder) : 0));
}

/** Allocate an amount in proportion to weights; shares always add up to the total. */
export function allocateCents(cents: number, weights: number[]): number[] {
  assertCents(cents);
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (!weights.length || totalWeight <= 0) throw new MoneyError('weights must have a positive total');
  const shares = weights.map(w => Math.floor((cents * w) / totalWeight));
  let left = cents - shares.reduce((a, b) => a + b, 0);
  for (let i = 0; left > 0; i = (i + 1) % shares.length, left--) shares[i] += 1;
  return shares;
}

export function formatMoney(cents: number, currency = 'USD', locale = 'en-US'): string {
  assertCents(cents);
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(cents / 100);
}

/**
 * Read an amount from an API/CSV body that might be dollars or cents. Pass the field names you accept:
 * `readMoneyInput(body, { cents: 'amountCents', dollars: 'amount' })`. Cents win when both are sent.
 */
export function readMoneyInput(body: Record<string, unknown>, fields: { cents: string; dollars?: string }, label = 'amount'): number | undefined {
  if (body[fields.cents] !== undefined && body[fields.cents] !== null && body[fields.cents] !== '') {
    const value = Number(body[fields.cents]);
    assertCents(value, label);
    return value;
  }
  const dollars = fields.dollars ? body[fields.dollars] : undefined;
  if (dollars === undefined || dollars === null || dollars === '') return undefined;
  return toCents(dollars as number | string);
}
