const assert = require('node:assert/strict');
const test = require('node:test');
const { PassThrough } = require('node:stream');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86_400_000;

test('plan pricing: included locations, per-location add-on, limits', () => {
  const { PLANS, planFor, extraLocations, monthlyPriceCents, limitProblem } = require('../dist/src/services/billing/plans');
  const growth = planFor('growth');
  assert.equal(extraLocations(growth, 1), 0);
  assert.equal(extraLocations(growth, 5), 3);
  assert.equal(monthlyPriceCents(growth, 5), growth.monthlyCents + 3 * growth.extraLocationCents);
  assert.equal(planFor('nonsense').key, 'trial');
  assert.equal(planFor('basic').name, 'Starter');
  assert.equal(limitProblem(PLANS.basic, 'users', 4), null);
  assert.match(limitProblem(PLANS.basic, 'users', 5), /Starter plan includes up to 5 team members/);
  assert.equal(limitProblem(PLANS.pro, 'locations', 500), null, 'null limit = unlimited');
});

test('access rules: trial end, grace period after a failed payment, cancellation', () => {
  const { accessState, graceEndsAt } = require('../dist/src/services/billing/billingService');
  const now = new Date('2026-06-10T00:00:00Z');
  assert.equal(accessState({ subscriptionStatus: 'active' }, now).allowed, true);
  assert.equal(accessState({ subscriptionStatus: 'trialing', trialEndsAt: new Date('2026-06-09') }, now).allowed, false);
  const grace = accessState({ subscriptionStatus: 'past_due', paymentFailedAt: new Date('2026-06-05') }, now);
  assert.equal(grace.allowed, true);
  assert.match(grace.warning, /2026-06-12/);
  assert.equal(graceEndsAt(new Date('2026-06-05'), 7).toISOString().slice(0, 10), '2026-06-12');
  assert.equal(accessState({ subscriptionStatus: 'past_due', paymentFailedAt: new Date('2026-06-01') }, now).allowed, false, 'grace over');
  const canceled = accessState({ subscriptionStatus: 'canceled' }, now);
  assert.equal(canceled.allowed, false);
  assert.equal(canceled.status, 403);
});

test('feature flags, branding hosts and patient-read classification', () => {
  const { evaluateFlag } = require('../dist/src/services/platform/featureFlags');
  const c = String(oid());
  assert.equal(evaluateFlag({ default: true }, undefined, c), true);
  assert.equal(evaluateFlag({ default: true }, { enabled: false }, c), false);
  assert.equal(evaluateFlag({ default: true }, { enabled: false, enabledClinicIds: [c] }, c), true, 'per-clinic allow wins');
  assert.equal(evaluateFlag({ default: true }, { enabled: true, disabledClinicIds: [c] }, c), false, 'per-clinic deny wins');
  const { normaliseHost, brandingFrom, DEFAULT_BRANDING } = require('../dist/src/services/platform/branding');
  assert.equal(normaliseHost('https://App.Agency.com:443/login'), 'app.agency.com');
  assert.equal(normaliseHost('localhost:3000'), null);
  assert.equal(normaliseHost('evil"><script>'), null);
  assert.equal(brandingFrom(null), DEFAULT_BRANDING);
  assert.equal(brandingFrom({ name: 'Glow Group', branding: { primaryColor: '#112233' } }).productName, 'Glow Group');
  const { classifyContactsRead } = require('../dist/src/services/compliance/compliance');
  const id = String(oid());
  assert.deepEqual(classifyContactsRead('/'), { action: 'list', patientId: null });
  assert.deepEqual(classifyContactsRead(`/${id}`), { action: 'view', patientId: id });
  assert.deepEqual(classifyContactsRead(`/${id}/timeline`), { action: 'timeline', patientId: id });
  assert.equal(classifyContactsRead('/stats'), null);
});

test('limits, MRR, impersonation, flags, white-label, erasure, export and purge on a real database', async () => {
  const { Clinic, User, Location, Agency, AuditEvent, Patient, Payment, PatientActivity, PatientAccessLog, FeatureFlag, Appointment } = require('../dist/src/models');
  const { tenantContext } = require('../dist/src/tenancy');
  const { assertWithinLimit } = require('../dist/src/services/billing/billingService');
  const { platformOverview, startImpersonation } = require('../dist/src/services/platform/platformAdmin');
  const { updateFlag, isFeatureEnabled, clearFlagCache } = require('../dist/src/services/platform/featureFlags');
  const { brandingForHost, brandingForClinic, isAllowedCustomOrigin, clearBrandingCache } = require('../dist/src/services/platform/branding');
  const { erasePatient, exportPatient, streamClinicExport, purgeClinic } = require('../dist/src/services/compliance/compliance');
  const { authenticate } = require('../dist/src/middleware/auth');
  const { config } = require('../dist/src/config');
  const cleanup = await connectTestDatabase('adgenix_m5_test');
  const agency = await Agency.create({ name: 'Glow Group', slug: `glow-${Date.now()}`, branding: { primaryColor: '#3366ff', customDomain: 'app.glowgroup.test', customDomainVerified: true, productName: 'Glow OS' } });
  const clinic = await Clinic.create({ name: 'Paying Clinic', slug: `pay-${Date.now()}`, timezone: 'UTC', currency: 'USD', plan: 'basic', subscriptionStatus: 'active', agencyId: agency._id, stripeSubscriptionId: 'sub_test_1' });
  const trial = await Clinic.create({ name: 'Trial Clinic', slug: `trial-${Date.now()}`, timezone: 'UTC', currency: 'USD', plan: 'trial', subscriptionStatus: 'trialing' });
  const cid = String(clinic._id);
  try {
    await Location.create({ clinicId: clinic._id, name: 'Main', isDefault: true });
    await Location.create({ clinicId: clinic._id, name: 'Second' });
    const owner = await User.create({ clinicId: clinic._id, email: 'owner@pay.test', role: 'owner', isActive: true, status: 'active', fullName: 'Owner' });
    for (let i = 0; i < 4; i += 1) await User.create({ clinicId: clinic._id, email: `s${i}@pay.test`, role: 'front_desk', isActive: true, status: 'active' });
    const admin = await User.create({ email: 'root@platform.test', role: 'superadmin', isActive: true, status: 'active' });

    // Starter: 5 users max → the 6th is refused with 402; locations: 2 of 3 used → allowed
    await assert.rejects(() => assertWithinLimit(cid, 'users'), err => err.statusCode === 402 && /Starter plan/.test(err.message));
    await assertWithinLimit(cid, 'locations');

    // MRR: Starter $199 + 1 extra location $99; trials add nothing
    const o = await platformOverview();
    const row = o.accounts.find(a => a.id === cid);
    assert.equal(row.mrrCents, 19900 + 9900);
    assert.equal(o.accounts.find(a => a.id === String(trial._id)).mrrCents, 0);
    const comped = await Clinic.create({ name: 'Comped', slug: `comp-${Date.now()}`, timezone: 'UTC', currency: 'USD', plan: 'pro', subscriptionStatus: 'active' });
    const o2 = await platformOverview();
    assert.equal(o2.accounts.find(a => a.id === String(comped._id)).mrrCents, 0, 'active without a Stripe subscription is not revenue');
    assert.equal(o2.totals.unbilledActive, 1);
    await Clinic.deleteOne({ _id: comped._id });
    assert.equal(o.totals.mrrCents, 29800);
    assert.equal(o.totals.arrCents, 29800 * 12);
    assert.equal(row.agency, 'Glow Group');

    // Impersonation: audited, 30-minute token that authenticates as the owner and blocks account changes
    await assert.rejects(() => startImpersonation({ id: String(admin._id), email: admin.email }, cid, 'no'), /reason/);
    const imp = await startImpersonation({ id: String(admin._id), email: admin.email }, cid, 'Support ticket 123', { ip: '1.2.3.4' });
    const decoded = jwt.verify(imp.token, config.JWT_SECRET);
    assert.equal(decoded.userId, String(owner._id));
    assert.equal(decoded.impersonatorId, String(admin._id));
    assert.ok(decoded.exp - decoded.iat <= 30 * 60);
    const audit = await AuditEvent.findOne({ clinicId: clinic._id, action: 'impersonation.start' }).lean();
    assert.equal(audit.metadata.reason, 'Support ticket 123');
    const runAuth = (method, url) => new Promise(resolve => {
      const req = { method, originalUrl: url, headers: { authorization: `Bearer ${imp.token}` }, get: () => '' };
      authenticate(req, {}, err => resolve({ err, user: req.user }));
    });
    const ok = await runAuth('GET', '/api/dashboard/stats');
    assert.equal(ok.err, undefined);
    assert.equal(ok.user.impersonatorEmail, 'root@platform.test');
    const blocked = await runAuth('POST', '/api/billing/checkout');
    assert.match(blocked.err.message, /not available while viewing/);
    await User.updateOne({ _id: admin._id }, { $set: { isActive: false } });
    assert.match((await runAuth('GET', '/api/dashboard/stats')).err.message, /no longer valid/, 'revoking the admin ends the session');

    // Feature flags: global off, one clinic allowed back on
    clearFlagCache();
    await updateFlag('ask_ai', { enabled: false, enabledClinicIds: [cid] }, String(admin._id));
    assert.equal(await isFeatureEnabled('ask_ai', cid), true);
    assert.equal(await isFeatureEnabled('ask_ai', String(trial._id)), false);
    await assert.rejects(() => updateFlag('made_up', { enabled: true }, String(admin._id)), /Unknown feature flag/);

    // White-label: approved domain → agency brand and CORS; unknown domain → default
    clearBrandingCache();
    assert.equal((await brandingForHost('app.glowgroup.test')).productName, 'Glow OS');
    assert.equal((await brandingForHost('other.test')).whiteLabel, false);
    assert.equal((await brandingForClinic(cid)).primaryColor, '#3366ff');
    assert.equal((await brandingForClinic(String(trial._id))).whiteLabel, false);
    assert.equal(await isAllowedCustomOrigin('https://app.glowgroup.test'), true);
    assert.equal(await isAllowedCustomOrigin('http://app.glowgroup.test'), false, 'https only');

    // Erasure keeps the money, removes the person
    const p = await Patient.create({ clinicId: clinic._id, firstName: 'Nadia', lastName: 'Khan', email: 'nadia@x.test', phone: '5550001111', notes: 'Allergic to lidocaine' });
    await Payment.create({ clinicId: clinic._id, patientId: p._id, amountCents: 50000, currency: 'USD', paidAt: new Date(), method: 'card', status: 'succeeded', processor: 'manual' });
    await PatientActivity.create({ clinicId: clinic._id, patientId: p._id, kind: 'note', body: 'Prefers mornings' });
    const ctx = { clinicId: cid, userId: String(owner._id), role: 'owner' };
    const before = await tenantContext.run(ctx, () => exportPatient(cid, String(p._id)));
    assert.equal(before.patient.email, 'nadia@x.test');
    assert.equal(before.payments.length, 1);
    await tenantContext.run(ctx, () => erasePatient(cid, String(p._id)));
    const erased = await Patient.collection.findOne({ _id: p._id });
    assert.equal(erased.email, null);
    assert.equal(erased.notes, null);
    assert.equal(erased.firstName, 'Erased');
    assert.ok(erased.deletedAt);
    assert.equal(await Payment.countDocuments({ patientId: p._id }), 1, 'financial record kept');
    assert.equal((await PatientActivity.findOne({ patientId: p._id }).lean()).body, '[erased]');

    // Whole-clinic export: every record, no secrets, nothing from another clinic
    await User.updateOne({ _id: owner._id }, { $set: { passwordHash: 'SECRETHASH' } });
    await Appointment.create({ clinicId: trial._id, patientId: oid(), providerId: oid(), treatmentId: oid(), startsAt: new Date(), endsAt: new Date(Date.now() + 3600_000), priceCents: 1 });
    const out = new PassThrough(); let text = ''; out.on('data', d => { text += d; });
    const n = await streamClinicExport(cid, out);
    out.end();
    const lines = text.trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines[0].collection, 'clinic');
    assert.ok(n >= 4);
    assert.ok(!text.includes('SECRETHASH'));
    assert.ok(lines.slice(1).every(l => String(l.record.clinicId) === cid), 'only this clinic');

    // Purge removes everything of this clinic only
    const counts = await purgeClinic(cid);
    assert.ok(counts.Patient >= 1 && counts.Location === 2);
    assert.equal(await Clinic.countDocuments({ _id: clinic._id }), 0);
    assert.equal(await User.countDocuments({ clinicId: clinic._id }), 0);
    assert.equal(await Appointment.countDocuments({ clinicId: trial._id }), 1, 'other clinic untouched');
    assert.equal(await User.countDocuments({ _id: admin._id }), 1, 'super admin untouched');
  } finally {
    for (const m of [User, Location, AuditEvent, Patient, Payment, PatientActivity, PatientAccessLog, Appointment]) await m.collection.deleteMany({ clinicId: { $in: [clinic._id, trial._id] } });
    await User.deleteMany({ email: 'root@platform.test' });
    await FeatureFlag.deleteMany({});
    await Clinic.deleteMany({ _id: { $in: [clinic._id, trial._id] } });
    await Agency.deleteMany({ _id: agency._id });
    await cleanup();
  }
});
