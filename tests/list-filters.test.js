const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');
const oid = () => new mongoose.Types.ObjectId();

test('list query helpers: paging, safe sort fallback, ranges, allowed values', () => {
  const { parseList, listMeta, dateRange, centsRange, oneOf, searchFilter } = require('../dist/src/utils/listQuery');
  const req = (query) => ({ query });
  const o = parseList(req({ page: '3', limit: '10', sort: '-amount' }), { sortable: { amount: 'amountCents', paidAt: 'paidAt' }, defaultSort: '-paidAt' });
  assert.deepEqual([o.page, o.limit, o.skip], [3, 10, 20]);
  assert.deepEqual(o.sort, { amountCents: -1, _id: -1 });
  assert.deepEqual(parseList(req({ sort: 'evil' }), { sortable: { paidAt: 'paidAt' }, defaultSort: '-paidAt' }).sort, { paidAt: -1, _id: -1 }, 'unknown sort keys fall back');
  assert.equal(parseList(req({ limit: '99999' }), { sortable: { a: 'a' }, defaultSort: 'a' }).limit, 100, 'limit is capped');
  assert.deepEqual(listMeta(51, { page: 2, limit: 25 }), { page: 2, limit: 25, total: 51, pages: 3 });
  assert.equal(dateRange('2026-01-01', '2026-01-31').$lte.toISOString(), '2026-01-31T23:59:59.999Z', 'a date-only "to" includes that day');
  assert.throws(() => dateRange('nope', ''), /Invalid from date/);
  assert.deepEqual(centsRange('10', '1,200.50'), { $gte: 1000, $lte: 120050 });
  assert.equal(centsRange('', ''), null);
  assert.deepEqual(oneOf('paid,open', ['paid', 'open', 'void'], 'status'), ['paid', 'open']);
  assert.throws(() => oneOf('paid,hacked', ['paid'], 'status'), /Unknown status: hacked/);
  const f = searchFilter('a.b*', ['name']);
  assert.ok(f.$or[0].name.test('xa.b*y') && !f.$or[0].name.test('aXbb'), 'search text is literal, not a regex');
  assert.equal(searchFilter('   ', ['name']), null);
});

test('payments and patients lists filter and page on the server', async () => {
  const express = require('express');
  const { Clinic, Patient, Payment, User } = require('../dist/src/models');
  const paymentsRouter = require('../dist/src/routes/payments.routes').default;
  const cleanup = await connectTestDatabase('adgenix_list_filters_test');
  const clinic = await Clinic.create({ name: 'Lists', slug: `lists-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const other = await Clinic.create({ name: 'Other', slug: `lists-o-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = String(clinic._id);
  try {
    const ann = await Patient.create({ clinicId: clinic._id, firstName: 'Ann', lastName: 'Lee', email: 'ann@x.test' });
    const bo = await Patient.create({ clinicId: clinic._id, firstName: 'Bo', lastName: 'Kim' });
    const day = (d) => new Date(`2026-03-${String(d).padStart(2, '0')}T12:00:00Z`);
    const pay = (p, cents, d, extra = {}) => Payment.create({ clinicId: clinic._id, patientId: p._id, amountCents: cents, currency: 'USD', paidAt: day(d), method: 'card', status: 'succeeded', processor: 'manual', ...extra });
    for (let i = 1; i <= 30; i += 1) await pay(i % 2 ? ann : bo, i * 1000, i, i % 5 === 0 ? { method: 'cash' } : {});
    await Payment.create({ clinicId: other._id, patientId: oid(), amountCents: 999999, currency: 'USD', paidAt: day(10), method: 'cash', status: 'succeeded', processor: 'manual' });

    // Run the real router with a fake signed-in user inside the tenant context.
    const app = express();
    app.use('/payments', paymentsRouter);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ success: false, error: { message: err.message } }));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const owner = await User.create({ clinicId: clinic._id, email: 'owner@lists.test', role: 'owner', isActive: true, status: 'active' });
    const token = require('jsonwebtoken').sign({ userId: String(owner._id), clinicId: cid, role: 'owner', email: owner.email }, require('../dist/src/config').config.JWT_SECRET, { expiresIn: '5m' });
    const get = async (path) => (await fetch(base + path, { headers: { Authorization: 'Bearer ' + token } })).json();
    try {
      let r = await get('/payments?page=2&limit=10&sort=-amount');
      assert.equal(r.meta.total, 30, 'other clinic excluded');
      assert.equal(r.meta.pages, 3);
      assert.equal(r.data.length, 10);
      assert.equal(r.data[0].amountCents, 20000, 'page 2 of amounts high to low starts at the 11th largest');
      r = await get('/payments?method=cash');
      assert.equal(r.meta.total, 6);
      r = await get('/payments?from=2026-03-10&to=2026-03-12');
      assert.equal(r.meta.total, 3, 'date range includes the whole "to" day');
      r = await get('/payments?minAmount=250&maxAmount=270');
      assert.deepEqual(r.data.map(p => p.amountCents).sort(), [25000, 26000, 27000]);
      r = await get('/payments?q=ann@x');
      assert.equal(r.meta.total, 15, 'search by patient email');
      assert.equal(r.meta.totalCents, Array.from({ length: 15 }, (_, i) => (2 * i + 1) * 1000).reduce((a, b) => a + b, 0));
      r = await get('/payments?status=hacked');
      assert.equal(r.success, false);
    } finally { server.close(); }
  } finally {
    for (const m of [Patient, Payment, User, require('../dist/src/models').Location]) await m.collection.deleteMany({ clinicId: { $in: [clinic._id, other._id] } });
    await Clinic.deleteMany({ _id: { $in: [clinic._id, other._id] } });
    await cleanup();
  }
});
