const assert = require('node:assert/strict');
const test = require('node:test');

const money = () => require('../dist/src/utils/money');

test('toCents is exact where Math.round(x * 100) is not', () => {
  const { toCents } = money();
  assert.equal(Math.round(1.005 * 100), 100); // the classic float trap this helper avoids
  assert.equal(toCents(1.005), 101);
  assert.equal(toCents(0.1 + 0.2), 30);
  assert.equal(toCents(19.99), 1999);
  assert.equal(toCents(4.35), 435);
  assert.equal(toCents(8.2 * 3), 2460);
  assert.equal(toCents('12.34'), 1234);
  assert.equal(toCents('1,234.50'), 123450);
  assert.equal(toCents('$5'), 500);
  assert.equal(toCents('0.999'), 100);
  assert.equal(toCents(-5.5), -550);
  assert.equal(toCents(0), 0);
});

test('toCents rejects junk instead of guessing', () => {
  const { toCents, MoneyError } = money();
  for (const bad of ['abc', '', '12.3.4', NaN, Infinity, -Infinity, 1e21, '1e3', '5 dollars']) assert.throws(() => toCents(bad), MoneyError, String(bad));
});

test('cents helpers refuse fractional cents and add up exactly', () => {
  const { assertCents, sumCents, fromCents, MoneyError } = money();
  assert.throws(() => assertCents(10.5), MoneyError);
  assert.throws(() => sumCents([100, 0.5]), MoneyError);
  assert.equal(sumCents([1999, 1999, 1999]), 5997);
  assert.equal(fromCents(1999), 19.99);
});

test('percentOf and splitting never lose or invent a cent', () => {
  const { percentOf, splitCents, allocateCents } = money();
  assert.equal(percentOf(30000, 825), 2475); // 8.25% of $300.00
  assert.equal(percentOf(999, 1250), 125);   // 12.5% of $9.99 = 124.875 -> rounds half up
  assert.deepEqual(splitCents(100, 3), [34, 33, 33]);
  assert.equal(splitCents(100, 3).reduce((a, b) => a + b), 100);
  assert.deepEqual(splitCents(-100, 3), [-34, -33, -33]);
  assert.equal(allocateCents(1000, [1, 1, 1]).reduce((a, b) => a + b), 1000);
  assert.deepEqual(allocateCents(100, [50, 30, 20]), [50, 30, 20]);
  assert.equal(allocateCents(1, [1, 1, 1]).reduce((a, b) => a + b), 1);
});

test('readMoneyInput: cents win, dollars are converted, empty is undefined', () => {
  const { readMoneyInput } = money();
  const f = { cents: 'amountCents', dollars: 'amount' };
  assert.equal(readMoneyInput({ amountCents: 2500, amount: 99 }, f), 2500);
  assert.equal(readMoneyInput({ amount: '25.10' }, f), 2510);
  assert.equal(readMoneyInput({}, f), undefined);
  assert.equal(readMoneyInput({ amount: '' }, f), undefined);
  assert.throws(() => readMoneyInput({ amountCents: 12.5 }, f));
});

test('formatMoney shows currency', () => {
  assert.equal(money().formatMoney(123456, 'USD'), '$1,234.56');
});

test('provider amounts are already cents: Square and Clover are never multiplied (the "Clover bug")', () => {
  const { mapSquarePayment } = require('../dist/src/connectors/square');
  const { mapCloverPayment, mapCloverItem } = require('../dist/src/connectors/clover');
  assert.equal(mapSquarePayment({ id: 's1', created_at: '2026-01-01T00:00:00Z', total_money: { amount: 1234, currency: 'USD' } }).amountCents, 1234);
  assert.equal(mapCloverPayment({ id: 'c1', amount: 1234, tipAmount: 200, createdTime: 1_700_000_000_000, result: 'SUCCESS' }).amountCents, 1434);
  assert.equal(mapCloverItem({ id: 'i1', name: 'Facial', price: 15000, priceType: 'FIXED' }).priceCents, 15000);
  assert.throws(() => mapCloverPayment({ id: 'c2', amount: 12.34 }), /non-integer/);
  assert.throws(() => mapSquarePayment({ id: 's2', created_at: '2026-01-01T00:00:00Z', amount_money: { amount: 12.5, currency: 'USD' } }), /integer/);
});
