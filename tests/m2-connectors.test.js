const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86_400_000;

// ── Framework helpers (pure) ─────────────────────────────────────────────────────────────
test('backoff doubles from one minute, caps at one hour, and respects Retry-After', () => {
  const { backoffMs } = require('../dist/src/connectors/framework/runner');
  const exact = () => 0.5; // jitter factor 1.0
  assert.deepEqual([1, 2, 3, 4, 5].map(n => backoffMs(n, undefined, exact)), [60_000, 120_000, 240_000, 480_000, 960_000]);
  assert.equal(backoffMs(12, undefined, exact), 3_600_000);
  assert.equal(backoffMs(1, 300_000, exact), 300_000);
  const low = backoffMs(3, undefined, () => 0), high = backoffMs(3, undefined, () => 1);
  assert.ok(low >= 216_000 && high <= 264_000, 'jitter stays within ±10%');
});

test('first sync (and an admin "full" sync) backfills 12 months; later syncs overlap by one day', () => {
  const { syncSince, backfillStart } = require('../dist/src/connectors/framework/runner');
  const now = new Date('2026-11-26T12:00:00Z');
  assert.equal(backfillStart(now).toISOString(), '2025-11-26T12:00:00.000Z');
  assert.equal(syncSince({ lastSyncedAt: null, full: false, now }).toISOString(), '2025-11-26T12:00:00.000Z');
  assert.equal(syncSince({ lastSyncedAt: new Date('2026-11-20T00:00:00Z'), full: true, now }).toISOString(), '2025-11-26T12:00:00.000Z');
  assert.equal(syncSince({ lastSyncedAt: new Date('2026-11-20T00:00:00Z'), full: false, now }).toISOString(), '2026-11-19T00:00:00.000Z');
});

test('HTTP failures are classified: bad credentials need a reconnect, rate limits and 5xx retry', () => {
  const { classifyHttpFailure, parseRetryAfter } = require('../dist/src/connectors/framework/http');
  const k = (status, ra) => { const e = classifyHttpFailure(status, 'x', ra); return [e.kind, e.retryable, e.needsReconnect]; };
  assert.deepEqual(k(401), ['auth', false, true]);
  assert.deepEqual(k(403), ['auth', false, true]);
  assert.deepEqual(k(429), ['rate_limit', true, false]);
  assert.deepEqual(k(503), ['server', true, false]);
  assert.deepEqual(k(400), ['invalid', false, false]);
  assert.deepEqual(k(undefined), ['network', true, false]);
  assert.equal(classifyHttpFailure(429, 'x', '7').retryAfterMs, 7000);
  assert.equal(parseRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT', Date.parse('Wed, 21 Oct 2026 07:27:00 GMT')), 60_000);
  assert.equal(parseRetryAfter(undefined), undefined);
});

test('credentials are encrypted at rest and round-trip', () => {
  const { encryptCredentials, decryptCredentials } = require('../dist/src/connectors/framework/credentials');
  const blob = encryptCredentials({ accessToken: 'super-secret-token' });
  assert.ok(!blob.includes('super-secret-token'));
  assert.deepEqual(decryptCredentials(blob), { accessToken: 'super-secret-token' });
  assert.deepEqual(decryptCredentials(null), {});
  assert.throws(() => decryptCredentials('garbage.garbage.garbage'), /could not be decrypted/);
});

// ── Provider mapping ─────────────────────────────────────────────────────────────────────
test('Square mapping: customers, statuses, methods, catalogue and refunds', () => {
  const sq = require('../dist/src/connectors/square');
  assert.deepEqual(
    (({ firstName, lastName, email, phone, dob }) => ({ firstName, lastName, email, phone, dob: dob.toISOString().slice(0, 10) }))(sq.mapSquareCustomer({ id: 'c', given_name: 'Dana', family_name: 'Lee', email_address: 'd@x.com', phone_number: '+1555', birthday: '1990-04-02' })),
    { firstName: 'Dana', lastName: 'Lee', email: 'd@x.com', phone: '+1555', dob: '1990-04-02' });
  assert.equal(sq.mapSquareCustomer({ id: 'c', birthday: '0000-04-02', email_address: 'solo@x.com' }).dob, null); // year unknown
  assert.equal(sq.mapSquareCustomer({ id: 'c', email_address: 'solo@x.com' }).firstName, 'solo');
  assert.deepEqual(['COMPLETED', 'FAILED', 'CANCELED', 'APPROVED', undefined].map(sq.squareStatus), ['succeeded', 'failed', 'failed', 'pending', 'pending']);
  assert.deepEqual(['CARD', 'CASH', 'BANK_ACCOUNT', 'WALLET'].map(sq.squareMethod), ['card', 'cash', 'bank_transfer', 'other']);
  assert.equal(sq.mapSquarePayment({ id: 'p', created_at: '2026-01-01T00:00:00Z', amount_money: { amount: 900, currency: 'USD' }, total_money: { amount: 1100, currency: 'USD' } }).amountCents, 1100); // tip included
  assert.equal(sq.mapSquareRefund({ id: 'r', created_at: '2026-01-01T00:00:00Z', amount_money: { amount: 500, currency: 'USD' }, payment_id: 'p', status: 'COMPLETED' }).amountCents, -500);
  const item = { id: 'i', item_data: { name: 'Facial', product_type: 'APPOINTMENTS_SERVICE', variations: [{ item_variation_data: { price_money: { amount: 8000 }, service_duration: 2_700_000 } }] } };
  assert.deepEqual(sq.mapSquareItem(item), { externalId: 'i', name: 'Facial', priceCents: 8000, durationMinutes: 45 });
  assert.equal(sq.mapSquareItem({ ...item, item_data: { ...item.item_data, product_type: 'REGULAR' } }), null); // retail products are not treatments
  assert.equal(sq.mapSquareItem({ ...item, is_deleted: true }), null);
});

test('Clover mapping: tender types, voided payments, fixed-price items, refunds', () => {
  const cl = require('../dist/src/connectors/clover');
  assert.deepEqual(['Cash', 'Credit Card', 'Debit', 'Check', undefined].map(cl.cloverMethod), ['cash', 'card', 'card', 'other', 'other']);
  assert.deepEqual([['SUCCESS', false], ['FAIL', false], ['SUCCESS', true], ['AUTH', false]].map(([r, v]) => cl.cloverStatus(r, v)), ['succeeded', 'failed', 'failed', 'pending']);
  assert.equal(cl.mapCloverItem({ id: 'i', name: 'Var', price: 100, priceType: 'VARIABLE' }), null);
  assert.equal(cl.mapCloverItem({ id: 'i', name: 'Hidden', price: 100, priceType: 'FIXED', hidden: true }), null);
  assert.equal(cl.mapCloverRefund({ id: 'r', amount: 700, createdTime: 1, payment: { id: 'p' } }).amountCents, -700);
  const c = cl.mapCloverCustomer({ id: 'c', firstName: 'Sam', lastName: 'Roe', marketingAllowed: true, emailAddresses: { elements: [{ emailAddress: 's@x.com' }] }, phoneNumbers: [{ phoneNumber: '555' }] });
  assert.deepEqual([c.email, c.phone, c.consentMarketing], ['s@x.com', '555', true]);
});

test('Clover payment queries are cut into windows of at most 85 days that cover the whole range', () => {
  const { timeWindows } = require('../dist/src/connectors/clover');
  const from = new Date('2025-11-26T00:00:00Z'), to = new Date('2026-11-26T00:00:00Z');
  const windows = timeWindows(from, to);
  assert.ok(windows.length >= 5);
  assert.equal(windows[0][0], +from);
  assert.equal(windows.at(-1)[1], +to);
  for (let i = 0; i < windows.length; i++) {
    assert.ok(windows[i][1] - windows[i][0] <= 85 * DAY, 'no window exceeds Clover\'s 90-day limit');
    if (i) assert.equal(windows[i][0], windows[i - 1][1], 'windows are contiguous');
  }
  assert.deepEqual(timeWindows(to, from), []);
});

test('Square webhook signatures: valid HMAC passes, tampering fails, only relevant events trigger a sync', () => {
  const { squareConnector } = require('../dist/src/connectors/square');
  const key = 'whsec_test_key', url = 'https://api.example.com/api/webhooks/integrations/square/abc';
  const body = JSON.stringify({ type: 'payment.updated', data: {} });
  const sign = (u, b) => crypto.createHmac('sha256', key).update(u + b).digest('base64');
  const ctx = { credentials: { webhookSignatureKey: key }, config: {} };
  const check = (b, sig, u = url) => squareConnector.webhook(ctx, { rawBody: b, url: u, headers: { 'x-square-hmacsha256-signature': sig } });
  assert.deepEqual(check(body, sign(url, body)), { valid: true, triggerSync: true });
  assert.equal(check(body + ' ', sign(url, body)).valid, false);                // body changed
  assert.equal(check(body, sign(url, body), url + '/x').valid, false);          // different URL
  assert.equal(check(body, 'AAAA').valid, false);
  assert.equal(squareConnector.webhook({ credentials: {}, config: {} }, { rawBody: body, url, headers: {} }).valid, false); // no key configured
  const other = JSON.stringify({ type: 'invoice.created' });
  assert.deepEqual(check(other, sign(url, other)), { valid: true, triggerSync: false });
});

// ── Sync against a fake HTTP client (no network, no real accounts) ────────────────────────
function fakeHttp(handler) {
  const calls = [];
  return { calls, async request(req) { calls.push(req); const data = await handler(req, calls.length); return { status: 200, data, headers: {} }; } };
}

test('Square sync: imports, links existing patients, flags unmatched money, and is idempotent', async () => {
  const { Clinic, Patient, Payment } = require('../dist/src/models');
  const { Treatment } = require('../dist/src/models/Treatment');
  const { squareConnector } = require('../dist/src/connectors/square');
  const { tenantContext } = require('../dist/src/tenancy');
  const cleanup = await connectTestDatabase('adgenix_square_sync_test');
  const clinic = await Clinic.create({ name: 'Square Clinic', slug: `sq-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = String(clinic._id);
  try {
    const existing = await Patient.create({ clinicId: clinic._id, firstName: 'Dana', lastName: 'L', email: 'dana@x.com', status: 'active' });
    const now = new Date('2026-06-01T00:00:00Z');
    const http = fakeHttp(req => {
      if (req.url === '/v2/catalog/search') return { objects: [
        { type: 'ITEM', id: 'ITEM1', item_data: { name: 'HydraFacial', product_type: 'APPOINTMENTS_SERVICE', variations: [{ item_variation_data: { price_money: { amount: 25000 }, service_duration: 3_600_000 } }] } },
        { type: 'ITEM', id: 'ITEM2', item_data: { name: 'Serum', product_type: 'REGULAR', variations: [{ item_variation_data: { price_money: { amount: 5000 } } }] } },
      ] };
      if (req.url === '/v2/customers/search') return req.data.cursor
        ? { customers: [{ id: 'C2', given_name: 'Sam', family_name: 'Roe', email_address: 'sam@x.com' }] }
        : { customers: [{ id: 'C1', given_name: 'Dana', family_name: 'Lee', email_address: 'DANA@x.com' }], cursor: 'page2' };
      if (req.url === '/v2/payments') return { payments: [
        { id: 'PAY1', created_at: '2026-05-01T10:00:00Z', status: 'COMPLETED', source_type: 'CARD', customer_id: 'C1', total_money: { amount: 25000, currency: 'USD' } },
        { id: 'PAY2', created_at: '2026-05-02T10:00:00Z', status: 'COMPLETED', source_type: 'CASH', total_money: { amount: 1000, currency: 'USD' } },
        { id: 'PAY3', created_at: '2026-05-03T10:00:00Z', status: 'APPROVED', source_type: 'CARD', customer_id: 'C2', total_money: { amount: 7000, currency: 'USD' } },
      ] };
      if (req.url === '/v2/refunds') return { refunds: [{ id: 'R1', payment_id: 'PAY1', status: 'COMPLETED', created_at: '2026-05-05T10:00:00Z', amount_money: { amount: 5000, currency: 'USD' } }] };
      if (req.url === '/v2/payments/PAY3') return { payment: { id: 'PAY3', status: 'COMPLETED' } };
      throw new Error(`unexpected request ${req.url}`);
    });
    const ctxFor = () => ({ clinicId: cid, integration: {}, credentials: {}, config: { locationId: 'LOC1' }, http, now, saveCredentials: async () => {}, log: () => {} });
    const run = () => tenantContext.run({ clinicId: cid, userId: 'x', role: 'owner' }, async () => squareConnector.sync(ctxFor(), { since: new Date('2025-06-01T00:00:00Z'), full: true, budgetMs: 60_000 }));

    const first = await run();
    assert.deepEqual(first.counts, { patients: 1, treatments: 1, payments: 3, refunds: 1, unmatched: 1 }); // Dana linked (not recreated); Sam created
    assert.equal(first.partial, false);
    assert.equal(await Patient.collection.countDocuments({ clinicId: clinic._id, 'externalRefs.source': { $ne: 'system' } }), 2);
    const danaRefs = (await Patient.collection.findOne({ _id: existing._id })).externalRefs;
    assert.deepEqual(danaRefs, [{ source: 'square', externalId: 'C1' }]);

    const t = await Treatment.collection.findOne({ clinicId: clinic._id, externalId: 'square:ITEM1' });
    assert.equal(t.price, 250);
    assert.equal(t.priceCents, 25000);
    assert.equal(t.duration_minutes, 60);
    assert.equal(await Treatment.collection.countDocuments({ clinicId: clinic._id }), 1); // retail item skipped

    const pay1 = await Payment.collection.findOne({ clinicId: clinic._id, processorPaymentId: 'PAY1' });
    assert.equal(pay1.amountCents, 25000); // cents as given: never multiplied
    assert.equal(String(pay1.patientId), String(existing._id));
    const pay2 = await Payment.collection.findOne({ clinicId: clinic._id, processorPaymentId: 'PAY2' });
    assert.equal(pay2.unmatched, true);
    assert.equal(pay2.method, 'cash');
    const refund = await Payment.collection.findOne({ clinicId: clinic._id, processorPaymentId: 'refund:R1' });
    assert.deepEqual([refund.kind, refund.amountCents, String(refund.refundOfPaymentId)], ['refund', -5000, String(pay1._id)]);
    const pay3 = await Payment.collection.findOne({ clinicId: clinic._id, processorPaymentId: 'PAY3' });
    assert.equal(pay3.status, 'succeeded'); // was APPROVED, then completed on the pending re-check

    const total = async () => (await Payment.aggregate([{ $match: { clinicId: clinic._id, status: 'succeeded' } }, { $group: { _id: null, c: { $sum: '$amountCents' } } }]))[0].c;
    assert.equal(await total(), 25000 + 1000 + 7000 - 5000);

    const before = await Payment.collection.countDocuments({ clinicId: clinic._id });
    const second = await run();
    assert.deepEqual(second.counts, { patients: 0, treatments: 0, payments: 0, refunds: 0, unmatched: 0 }); // nothing new
    assert.equal(await Payment.collection.countDocuments({ clinicId: clinic._id }), before);
    assert.equal(await total(), 28000);
  } finally {
    await Payment.collection.deleteMany({ clinicId: clinic._id });
    await Patient.collection.deleteMany({ clinicId: clinic._id });
    await require('../dist/src/models/Treatment').Treatment.collection.deleteMany({ clinicId: clinic._id });
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});

test('Clover sync: windows stay under 90 days, amounts stay in cents, refunds link to payments', async () => {
  const { Clinic, Patient, Payment } = require('../dist/src/models');
  const { cloverConnector } = require('../dist/src/connectors/clover');
  const { tenantContext } = require('../dist/src/tenancy');
  const cleanup = await connectTestDatabase('adgenix_clover_sync_test');
  const clinic = await Clinic.create({ name: 'Clover Clinic', slug: `cl-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = String(clinic._id);
  try {
    const now = new Date('2026-06-01T00:00:00Z');
    const paidAt = Date.parse('2026-05-10T10:00:00Z');
    const windowsSeen = [];
    const http = fakeHttp(req => {
      const [path, query = ''] = req.url.split('?');
      const filters = [...query.matchAll(/filter=([^&]+)/g)].map(m => decodeURIComponent(m[1]));
      const range = f => { const lo = Number(filters.find(x => x.startsWith(f + '>='))?.split('>=')[1]), hi = Number(filters.find(x => x.startsWith(f + '<='))?.split('<=')[1]); return [lo, hi]; };
      if (path.endsWith('/items')) return { elements: [{ id: 'IT1', name: 'Peel', price: 12000, priceType: 'FIXED' }, { id: 'IT2', name: 'Open price', price: 0, priceType: 'VARIABLE' }] };
      if (path.endsWith('/customers')) return { elements: [{ id: 'CU1', firstName: 'Sam', lastName: 'Roe', marketingAllowed: true, emailAddresses: { elements: [{ emailAddress: 'sam@x.com' }] } }] };
      if (path.endsWith('/payments')) { const [lo, hi] = range('createdTime'); windowsSeen.push([lo, hi]); return { elements: paidAt >= lo && paidAt <= hi ? [{ id: 'P1', amount: 15000, tipAmount: 1000, createdTime: paidAt, result: 'SUCCESS', tender: { label: 'Credit Card' } }, { id: 'P2', amount: 999, createdTime: paidAt, result: 'FAIL' }] : [] }; }
      if (path.endsWith('/refunds')) { const [lo, hi] = range('createdTime'); return { elements: paidAt >= lo && paidAt <= hi ? [{ id: 'RF1', amount: 2000, createdTime: paidAt + 1000, payment: { id: 'P1' } }] : [] }; }
      throw new Error(`unexpected ${req.url}`);
    });
    const ctx = { clinicId: cid, integration: {}, credentials: {}, config: { merchantId: 'MID123', currency: 'USD' }, http, now, saveCredentials: async () => {}, log: () => {} };
    const result = await tenantContext.run({ clinicId: cid, userId: 'x', role: 'owner' }, async () => cloverConnector.sync(ctx, { since: new Date('2025-06-01T00:00:00Z'), full: true, budgetMs: 60_000 }));

    assert.ok(windowsSeen.length >= 5, 'a 12-month backfill needs several windows');
    assert.ok(windowsSeen.every(([lo, hi]) => hi - lo <= 85 * DAY));
    assert.deepEqual(result.counts, { patients: 1, treatments: 1, payments: 2, refunds: 1, unmatched: 2 });
    const p1 = await Payment.collection.findOne({ clinicId: clinic._id, processorPaymentId: 'P1' });
    assert.equal(p1.amountCents, 16000); // 15000 + 1000 tip, all cents
    assert.equal(p1.method, 'card');
    const p2 = await Payment.collection.findOne({ clinicId: clinic._id, processorPaymentId: 'P2' });
    assert.equal(p2.status, 'failed');
    const rf = await Payment.collection.findOne({ clinicId: clinic._id, processorPaymentId: 'refund:RF1' });
    assert.deepEqual([rf.amountCents, String(rf.refundOfPaymentId)], [-2000, String(p1._id)]);
    const sam = await Patient.collection.findOne({ clinicId: clinic._id, 'externalRefs.externalId': 'CU1' });
    assert.equal(sam.consent.marketing, true);
  } finally {
    await Payment.collection.deleteMany({ clinicId: clinic._id });
    await Patient.collection.deleteMany({ clinicId: clinic._id });
    await require('../dist/src/models/Treatment').Treatment.collection.deleteMany({ clinicId: clinic._id });
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});

// ── Runner and scheduler ─────────────────────────────────────────────────────────────────
test('runner: success advances the watermark; failures back off; bad credentials need a reconnect; scheduler picks up due work', async () => {
  const { Clinic, Integration, SyncJob } = require('../dist/src/models');
  const { registerConnector, clearConnectors } = require('../dist/src/connectors/framework/registry');
  const runner = require('../dist/src/connectors/framework/runner');
  const { syncScheduler } = require('../dist/src/connectors/framework/scheduler');
  const { SyncError } = require('../dist/src/connectors/framework/types');
  const { encryptCredentials } = require('../dist/src/connectors/framework/credentials');
  const cleanup = await connectTestDatabase('adgenix_runner_test');
  const clinic = await Clinic.create({ name: 'Runner Clinic', slug: `run-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = String(clinic._id);

  let behaviour = () => ({ counts: { patients: 3 } });
  const seen = [];
  clearConnectors();
  registerConnector({
    key: 'fake', label: 'Fake', description: '', auth: 'api_key', fields: [], syncIntervalMinutes: 60,
    async connect() { throw new Error('unused'); },
    async sync(ctx, opts) { seen.push({ since: opts.since, full: opts.full }); return behaviour(ctx, opts); },
  });
  runner.setHttpFactory(() => ({ request: async () => ({ status: 200, data: {}, headers: {} }) }));
  const integration = await Integration.create({ clinicId: clinic._id, provider: 'fake', status: 'connected', encryptedCredentials: encryptCredentials({ token: 't' }), config: {} });
  const newJob = async (opts = { trigger: 'manual' }) => { const job = await runner.enqueueSync(cid, 'fake', opts); assert.ok(job); return job; };
  const reload = () => Integration.collection.findOne({ _id: integration._id });

  try {
    // success (first sync backfills 12 months)
    let job = await runner.executeSync(cid, 'fake', await newJob());
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(job.counts, { patients: 3 });
    let row = await reload();
    assert.equal(row.status, 'connected');
    assert.equal(row.lastError, null);
    assert.ok(Math.abs(+row.lastSyncedAt - +job.startedAt) < 1000);
    assert.ok(Math.abs((Date.now() - +seen[0].since) / DAY - 365) < 2, 'first run reads about 12 months back');
    // a run is already active -> a second enqueue is refused
    const active = await newJob();
    assert.equal(await runner.enqueueSync(cid, 'fake', { trigger: 'manual' }), null);
    await runner.executeSync(cid, 'fake', active);
    assert.ok(+seen.at(-1).since > Date.now() - 2 * DAY, 'later runs only overlap the last day');

    // retryable failure: backoff set, still connected
    behaviour = () => { throw new SyncError('boom', 'server'); };
    job = await runner.executeSync(cid, 'fake', await newJob());
    assert.equal(job.status, 'failed');
    assert.equal(job.retryable, true);
    assert.equal(job.attempts, 1);
    assert.ok(+job.nextRetryAt - Date.now() > 50_000 && +job.nextRetryAt - Date.now() < 70_000);
    row = await reload();
    assert.equal(row.status, 'connected');
    assert.match(row.lastError, /boom/);

    // scheduler re-runs it once the backoff has passed, and a success clears the error
    behaviour = () => ({ counts: { patients: 1 } });
    assert.equal(await syncScheduler.tick(new Date(Date.now() + 10_000)), 0, 'not due yet: nothing starts');
    await SyncJob.collection.updateOne({ _id: job._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });
    assert.ok((await syncScheduler.tick(new Date())) >= 1);
    const retried = await SyncJob.collection.findOne({ _id: job._id });
    assert.equal(retried.status, 'succeeded');
    assert.equal(retried.attempts, 2);
    assert.equal((await reload()).lastError, null);

    // retries run out: surfaced as an error that needs attention
    behaviour = () => { throw new SyncError('still down', 'network'); };
    job = await newJob();
    await SyncJob.collection.updateOne({ _id: job._id }, { $set: { attempts: 4 } });
    job = await SyncJob.findById(job._id);
    job = await runner.executeSync(cid, 'fake', job);
    assert.equal(job.attempts, 5);
    assert.equal(job.retryable, false);
    assert.equal((await reload()).status, 'error');
    await Integration.collection.updateOne({ _id: integration._id }, { $set: { status: 'connected' } });

    // bad credentials: no retry, reconnect required
    behaviour = () => { throw new SyncError('401', 'auth'); };
    job = await runner.executeSync(cid, 'fake', await newJob());
    assert.equal(job.retryable, false);
    assert.equal(job.errorKind, 'auth');
    assert.equal((await reload()).status, 'error');
    await Integration.collection.updateOne({ _id: integration._id }, { $set: { status: 'connected' } });

    // partial run: the watermark only moves to where it got to
    const stop = new Date(Date.now() - 20 * DAY);
    behaviour = () => ({ counts: { payments: 500 }, partial: true, nextSince: stop });
    job = await runner.executeSync(cid, 'fake', await newJob());
    assert.equal(job.partial, true);
    assert.equal(+(await reload()).lastSyncedAt, +stop);

    // a scheduled sync starts for a connected integration that is overdue, and not for one that is fresh
    behaviour = () => ({ counts: {} });
    await Integration.collection.updateOne({ _id: integration._id }, { $set: { lastSyncedAt: new Date() } });
    assert.equal(await syncScheduler.tick(new Date()), 0);
    await Integration.collection.updateOne({ _id: integration._id }, { $set: { lastSyncedAt: new Date(Date.now() - 3 * 3_600_000) } });
    assert.equal(await syncScheduler.tick(new Date()), 1);
  } finally {
    clearConnectors();
    runner.setHttpFactory(null);
    await SyncJob.collection.deleteMany({ clinicId: clinic._id });
    await Integration.collection.deleteMany({ clinicId: clinic._id });
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});
