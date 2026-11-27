const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');
const oid = () => new mongoose.Types.ObjectId();

test('invoice lines are priced exactly: quantity, discount, percentage tax and tip', () => {
  const { priceLine, computeTotals } = require('../dist/src/services/invoiceService');
  const a = priceLine({ quantity: 1, unitPriceCents: 30000, taxRatePct: 8.25, tip: 20.5 });
  assert.deepEqual([a.taxCents, a.tipCents, a.totalCents], [2475, 2050, 34525]);
  const b = priceLine({ quantity: 2, unitPrice: '49.99', discount: 10 });
  assert.deepEqual([b.unitPriceCents, b.discountCents, b.totalCents], [4999, 1000, 8998]);
  const t = computeTotals([a, b]);
  assert.equal(t.subtotalCents, 39998);
  assert.equal(t.totalCents, 43523);
  assert.equal(t.totalCents, a.totalCents + b.totalCents);
  assert.equal(priceLine({ quantity: 0.5, unitPriceCents: 999 }).totalCents, 500); // half of $9.99 rounds half up
  for (const bad of [{ quantity: 0, unitPriceCents: 1 }, { unitPriceCents: 100, discountCents: 200 }, { unitPriceCents: -1 }, { quantity: 1 }, { unitPriceCents: 100, taxRatePct: 150 }, { unitPriceCents: 10.5 }]) {
    assert.throws(() => priceLine(bad), JSON.stringify(bad));
  }
});

test('invoice status reflects money paid and refunded; refunds never reopen a balance', () => {
  const { statusFor, balanceFor } = require('../dist/src/services/invoiceService');
  const s = (o) => statusFor({ status: 'open', totalCents: 10000, paidCents: 0, refundedCents: 0, ...o });
  assert.equal(s({}), 'open');
  assert.equal(s({ paidCents: 2500 }), 'partially_paid');
  assert.equal(s({ paidCents: 10000 }), 'paid');
  assert.equal(s({ paidCents: 10000, refundedCents: 3000 }), 'paid');
  assert.equal(s({ paidCents: 10000, refundedCents: 10000 }), 'refunded');
  assert.equal(s({ status: 'void', paidCents: 0 }), 'void');
  assert.equal(s({ status: 'draft' }), 'draft');
  assert.equal(balanceFor({ totalCents: 10000, paidCents: 10000 }), 0);
  assert.equal(balanceFor({ totalCents: 10000, paidCents: 4000 }), 6000);
});

test('membership billing dates keep the day of month and clamp to month end', () => {
  const { addInterval } = require('../dist/src/services/membershipService');
  const d = (iso) => new Date(iso);
  assert.equal(addInterval(d('2026-01-31T00:00:00Z'), 'month').toISOString(), '2026-02-28T00:00:00.000Z');
  assert.equal(addInterval(d('2028-01-31T00:00:00Z'), 'month').toISOString(), '2028-02-29T00:00:00.000Z'); // leap year
  assert.equal(addInterval(d('2026-12-15T00:00:00Z'), 'month').toISOString(), '2027-01-15T00:00:00.000Z');
  assert.equal(addInterval(d('2028-02-29T00:00:00Z'), 'year').toISOString(), '2029-02-28T00:00:00.000Z');
  // stepping from the original date each time (not from the clamped one) recovers the 31st
  assert.equal(addInterval(d('2026-01-31T00:00:00Z'), 'month', 2).toISOString(), '2026-03-31T00:00:00.000Z');
});

test('consult → treatment conversion counts only attended consults followed by a treatment', () => {
  const { calculateConversion } = require('../dist/src/services/conversionService');
  const day = n => new Date(Date.UTC(2026, 0, n));
  const [a, b, c, d, e] = [oid(), oid(), oid(), oid(), oid()];
  const r = calculateConversion(
    [
      { patientId: a, startsAt: day(1), status: 'completed' },  // converts after 3 days
      { patientId: b, startsAt: day(2), status: 'showed' },     // attended, never booked treatment
      { patientId: c, startsAt: day(3), status: 'no_show' },
      { patientId: d, startsAt: day(4), status: 'rescheduled' }, // moved: ignored (its replacement is a separate row)
      { patientId: e, startsAt: day(5), status: 'completed' },   // treatment happened BEFORE the consult: does not count
    ],
    [{ patientId: a, startsAt: day(4) }, { patientId: c, startsAt: day(9) }, { patientId: e, startsAt: day(2) }],
  );
  assert.equal(r.consultsBooked, 4);
  assert.equal(r.consultsAttended, 3);
  assert.equal(r.noShows, 1);
  assert.equal(r.converted, 1);
  assert.equal(r.conversionRate, 33.3);
  assert.equal(r.showRate, 75);
  assert.equal(r.avgDaysToTreatment, 3);
  const none = calculateConversion([], []);
  assert.equal(none.conversionRate, null);
});

test('payments must be non-negative and refunds negative (enforced by the model)', async () => {
  const { Payment } = require('../dist/src/models');
  const base = { clinicId: oid(), patientId: oid(), currency: 'USD', paidAt: new Date(), method: 'cash', status: 'succeeded', processor: 'manual' };
  assert.ok((await new Payment({ ...base, amountCents: -500 }).validate().catch(e => e)) instanceof Error, 'a negative payment must be rejected');
  assert.ok((await new Payment({ ...base, kind: 'refund', amountCents: 500 }).validate().catch(e => e)) instanceof Error, 'a positive refund must be rejected');
  assert.ok((await new Payment({ ...base, amountCents: 12.5 }).validate().catch(e => e)) instanceof Error, 'fractional cents must be rejected');
  assert.equal(await new Payment({ ...base, kind: 'refund', amountCents: -500 }).validate(), undefined);
  assert.equal(await new Payment({ ...base, amountCents: 500 }).validate(), undefined);
});

test('invoice lifecycle against the database: no overpayment, atomic reservations, refunds, void', async () => {
  const { Clinic, Patient, Invoice, Payment } = require('../dist/src/models');
  const svc = require('../dist/src/services/invoiceService');
  const { tenantContext } = require('../dist/src/tenancy');
  const cleanup = await connectTestDatabase('adgenix_invoice_flow_test');
  const clinic = await Clinic.create({ name: 'Invoice Clinic', slug: `inv-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = String(clinic._id);
  const ctx = { clinicId: cid, userId: String(oid()), role: 'owner' };
  const inCtx = fn => tenantContext.run(ctx, async () => fn());
  try {
    const patient = await Patient.create({ clinicId: clinic._id, firstName: 'Pat', lastName: 'Ient', status: 'active' });
    const invoice = await inCtx(() => svc.createInvoice(cid, null, { patientId: String(patient._id), lineItems: [{ description: 'Peel', quantity: 1, unitPrice: 100 }] }));
    assert.match(invoice.number, /^INV-\d{6}$/);
    assert.equal(invoice.totalCents, 10000);
    const second = await inCtx(() => svc.createInvoice(cid, null, { patientId: String(patient._id), lineItems: [{ description: 'Peel', unitPrice: 5 }] }));
    assert.notEqual(second.number, invoice.number); // numbers are unique and sequential

    // five simultaneous $40 payments against a $100 invoice: at most two can fit
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => inCtx(() => svc.recordPayment(invoice, { amountCents: 4000, method: 'card' }, null))));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 2);
    let fresh = await Invoice.collection.findOne({ _id: invoice._id });
    assert.equal(fresh.paidCents, 8000);
    assert.equal(fresh.balanceCents, 2000);
    assert.equal(fresh.status, 'partially_paid');
    assert.equal(await Payment.collection.countDocuments({ invoiceId: invoice._id }), 2);

    await inCtx(async () => svc.recordPayment(await Invoice.findById(invoice._id), { amountCents: 2000, method: 'cash' }, null));
    fresh = await Invoice.collection.findOne({ _id: invoice._id });
    assert.equal(fresh.status, 'paid');
    await assert.rejects(() => inCtx(async () => svc.recordPayment(await Invoice.findById(invoice._id), { amountCents: 1, method: 'cash' }, null)), /remaining balance/);

    // partial refund spread across the newest payments; cannot refund more than paid
    const refund = await inCtx(async () => svc.refundInvoice(await Invoice.findById(invoice._id), { amountCents: 5000, reason: 'goodwill' }, null));
    assert.equal(refund.invoice.refundedCents, 5000);
    assert.equal(refund.invoice.status, 'paid'); // still paid in full; money went back, no new balance
    assert.ok(refund.refunds.every(r => r.amountCents < 0 && r.kind === 'refund'));
    assert.equal(refund.refunds.reduce((s, r) => s + r.amountCents, 0), -5000);
    await assert.rejects(() => inCtx(async () => svc.refundInvoice(await Invoice.findById(invoice._id), { amountCents: 5001 }, null)), /more than has been paid/);
    await assert.rejects(() => inCtx(async () => svc.voidInvoice(await Invoice.findById(invoice._id))), /Refund the payments/);

    // net revenue is payments plus (negative) refunds
    const [net] = await Payment.aggregate([{ $match: { clinicId: clinic._id, invoiceId: invoice._id, status: 'succeeded' } }, { $group: { _id: null, cents: { $sum: '$amountCents' } } }]);
    assert.equal(net.cents, 5000);

    // refund the rest, then it can be voided
    const rest = await inCtx(async () => svc.refundInvoice(await Invoice.findById(invoice._id), { amountCents: 5000 }, null));
    assert.equal(rest.invoice.status, 'refunded');
    const voided = await inCtx(async () => svc.voidInvoice(await Invoice.findById(invoice._id)));
    assert.equal(voided.status, 'void');
    await assert.rejects(() => inCtx(async () => svc.recordPayment(await Invoice.findById(invoice._id), { amountCents: 100, method: 'cash' }, null)), /void/);

    // financing: funded amount is booked once, however many times the status is saved
    const f = await inCtx(() => svc.createInvoice(cid, null, { patientId: String(patient._id), lineItems: [{ description: 'Package', unitPrice: 1200 }] }));
    for (let i = 0; i < 3; i++) await inCtx(async () => svc.setFinancing(await Invoice.findById(f._id), { provider: 'cherry', status: 'funded', amountCents: 100000 }, null));
    const financed = await Invoice.collection.findOne({ _id: f._id });
    assert.equal(financed.paidCents, 100000);
    assert.equal(await Payment.collection.countDocuments({ invoiceId: f._id, method: 'financing' }), 1);
    await assert.rejects(() => inCtx(async () => svc.setFinancing(await Invoice.findById(f._id), { provider: 'loanshark' }, null)), /Financing provider/);
  } finally {
    for (const m of [Payment, Invoice, Patient]) await m.collection.deleteMany({ clinicId: clinic._id });
    await mongoose.connection.collection('counters').deleteMany({ clinicId: clinic._id });
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});

test('package sessions cannot be over-used, even concurrently', async () => {
  const { Clinic, PatientPackage } = require('../dist/src/models');
  const cleanup = await connectTestDatabase('adgenix_package_test');
  const clinic = await Clinic.create({ name: 'Pkg Clinic', slug: `pkg-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  try {
    const pkg = await PatientPackage.create({ clinicId: clinic._id, patientId: oid(), planId: oid(), name: 'Laser x2', sessionsTotal: 2, priceCents: 10000 });
    const take = () => PatientPackage.findOneAndUpdate(
      { _id: pkg._id, status: 'active', $expr: { $lt: ['$sessionsUsed', '$sessionsTotal'] } },
      { $inc: { sessionsUsed: 1 } }, { returnDocument: 'after' });
    const results = await Promise.all(Array.from({ length: 6 }, take));
    assert.equal(results.filter(Boolean).length, 2);
    assert.equal((await PatientPackage.collection.findOne({ _id: pkg._id })).sessionsUsed, 2);
  } finally {
    await PatientPackage.collection.deleteMany({ clinicId: clinic._id });
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});
