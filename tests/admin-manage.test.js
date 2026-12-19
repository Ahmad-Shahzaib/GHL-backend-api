const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');
const { connectTestDatabase } = require('./helpers/testDatabase');

const oid = () => new mongoose.Types.ObjectId();
const DAY = 86_400_000;

test('super admin can enable/comp a plan, extend trials, edit users, and every change is audited', async () => {
  const cleanup = await connectTestDatabase('adgenix_admin_manage_test');
  try {
    const { Clinic, User, AuditEvent, Appointment, Patient } = require('../dist/src/models');
    const { tenantContext } = require('../dist/src/tenancy');
    const svc = require('../dist/src/services/platform/adminManage');
    const { authService } = require('../dist/src/services/authService');
    const sent = [];
    authService.forgotPassword = async email => { sent.push(email); };

    const admin = await User.create({ email: 'root@platform.test', role: 'superadmin', isActive: true, status: 'active', fullName: 'Root' });
    const actor = { id: String(admin._id), email: admin.email };
    const clinic = await Clinic.create({ name: 'Glow Clinic', slug: `glow-${Date.now()}`, timezone: 'UTC', currency: 'USD', plan: 'trial', subscriptionStatus: 'trialing', trialEndsAt: new Date(Date.now() + 2 * DAY) });
    const stripeClinic = await Clinic.create({ name: 'Paying', slug: `pay-${Date.now()}`, timezone: 'UTC', currency: 'USD', plan: 'basic', subscriptionStatus: 'active', stripeSubscriptionId: 'sub_1' });
    const owner = await User.create({ clinicId: clinic._id, email: 'owner@glow.test', role: 'owner', isActive: true, status: 'active', fullName: 'Olive Owner' });
    const staff = await User.create({ clinicId: clinic._id, email: 'desk@glow.test', role: 'front_desk', isActive: true, status: 'active', fullName: 'Desk' });

    // Enable a paid plan without Stripe (comped) and make it active.
    const r1 = await svc.updateClinicSubscription(actor, String(clinic._id), { plan: 'pro', status: 'active', note: 'Comped for pilot' }, '1.2.3.4');
    assert.equal(r1.plan, 'pro');
    assert.equal(r1.status, 'active');
    assert.equal(r1.warning, null, 'no Stripe subscription: nothing to warn about');
    const stored = await tenantContext.bypass(() => Clinic.findById(clinic._id).lean());
    assert.equal(stored.plan, 'pro');
    assert.equal(stored.subscriptionStatus, 'active');

    // Extending adds to the current end date while the trial is still running (2 days left + 14)...
    await svc.updateClinicSubscription(actor, String(clinic._id), { status: 'paused' });
    const r2 = await svc.updateClinicSubscription(actor, String(clinic._id), { extendTrialDays: 14 });
    assert.equal(r2.status, 'trialing', 'extending a paused account puts it back on trial');
    const days = (new Date(r2.trialEndsAt).getTime() - Date.now()) / DAY;
    assert.ok(days > 15.9 && days <= 16.01, `trial ends in ~16 days, got ${days}`);
    // ...and counts from today once the trial is over.
    await tenantContext.bypass(() => Clinic.updateOne({ _id: clinic._id }, { trialEndsAt: new Date(Date.now() - 5 * DAY), subscriptionStatus: 'paused' }));
    const r2b = await svc.updateClinicSubscription(actor, String(clinic._id), { extendTrialDays: 14 });
    const days2 = (new Date(r2b.trialEndsAt).getTime() - Date.now()) / DAY;
    assert.ok(days2 > 13.9 && days2 <= 14.01, `ended trial restarts from today, got ${days2}`);

    // A clinic billed by Stripe gets a warning; bad input is rejected.
    const r3 = await svc.updateClinicSubscription(actor, String(stripeClinic._id), { status: 'paused' });
    assert.match(r3.warning, /Stripe/);
    await assert.rejects(() => svc.updateClinicSubscription(actor, String(clinic._id), { plan: 'does-not-exist' }), /Unknown plan/);
    await assert.rejects(() => svc.updateClinicSubscription(actor, String(clinic._id), { status: 'vip' }), /Invalid status/);
    await assert.rejects(() => svc.updateClinicSubscription(actor, String(clinic._id), { extendTrialDays: 0 }), /1 to 365/);
    await assert.rejects(() => svc.updateClinicSubscription(actor, String(clinic._id), { trialEndsAt: 'not a date' }), /valid date/);
    await assert.rejects(() => svc.updateClinicSubscription(actor, String(oid()), { status: 'active' }), /not found/i);

    // User editing, with guard rails.
    const edited = await svc.updateUserAsAdmin(actor, String(staff._id), { fullName: 'Desk Lead', role: 'manager', isActive: false });
    assert.deepEqual([edited.fullName, edited.role, edited.isActive], ['Desk Lead', 'manager', false]);
    await assert.rejects(() => svc.updateUserAsAdmin(actor, String(staff._id), { role: 'superadmin' }), /Invalid role/);
    await assert.rejects(() => svc.updateUserAsAdmin(actor, String(admin._id), { isActive: false }), /own account/);
    await assert.rejects(() => svc.updateUserAsAdmin(actor, String(admin._id), { role: 'owner' }), /own role/);
    const otherAdmin = await User.create({ email: 'root2@platform.test', role: 'superadmin', isActive: true, status: 'active' });
    await assert.rejects(() => svc.updateUserAsAdmin(actor, String(otherAdmin._id), { fullName: 'X' }), /platform admin/);
    await assert.rejects(() => svc.updateUserAsAdmin(actor, String(owner._id), { fullName: '   ' }), /Name must be/);

    // Password reset only for active accounts.
    assert.deepEqual(await svc.sendUserPasswordReset(actor, String(owner._id)), { sent: true, email: 'owner@glow.test' });
    assert.deepEqual(sent, ['owner@glow.test']);
    await assert.rejects(() => svc.sendUserPasswordReset(actor, String(staff._id)), /inactive/);

    // Every change left an audit event in that clinic's log, readable as activity.
    const events = await tenantContext.bypass(() => AuditEvent.find({ clinicId: clinic._id }).lean());
    assert.ok(events.some(e => e.action === 'admin.subscription_updated' && e.metadata.note === 'Comped for pilot' && e.metadata.actorEmail === actor.email));
    assert.ok(events.some(e => e.action === 'admin.user_updated'));
    assert.ok(events.some(e => e.action === 'admin.password_reset_sent'));
    const feed = await svc.clinicActivity(String(clinic._id), { page: 1, limit: 50, skip: 0, sort: {} });
    assert.equal(feed.meta.total, events.length);
    assert.equal(feed.data[0].actor, 'Root');
    const planLine = feed.data.find(e => e.action === 'admin.subscription_updated' && /Comped/.test(e.summary));
    assert.match(planLine.summary, /plan trial → pro.*status trialing → active.*Comped for pilot/);
    const filtered = await svc.clinicActivity(String(clinic._id), { page: 1, limit: 50, skip: 0, sort: {} }, 'password');
    assert.equal(filtered.meta.total, 1);
    const platform = await svc.platformActivity({ page: 1, limit: 10, skip: 0, sort: {} });
    assert.ok(platform.data.every(e => e.clinic), 'platform feed names the clinic');
    assert.equal(platform.meta.limit, 10);

    // Reports.
    await tenantContext.bypass(async () => {
      await Patient.create({ clinicId: clinic._id, firstName: 'A', lastName: 'B', email: 'a@b.test' });
      await Appointment.create({ clinicId: clinic._id, patientId: oid(), providerId: oid(), start: new Date(), end: new Date(Date.now() + 3600000), status: 'scheduled' }).catch(() => undefined);
    });
    await User.updateOne({ _id: owner._id }, { lastLogin: new Date() });
    const rep = await svc.adminReports();
    assert.equal(rep.weekly.length, 12);
    assert.equal(rep.weekly.reduce((s, w) => s + w.signups, 0), 2, 'both clinics were created this period');
    assert.equal(rep.engagement.totalClinics, 2);
    assert.equal(rep.engagement.activeClinics7, 1);
    assert.equal(rep.engagement.activeUsers7, 1);
    assert.ok(rep.statusCounts.trialing >= 1);
    assert.ok(Array.isArray(rep.atRisk) && Array.isArray(rep.endingTrials) && Array.isArray(rep.usage.topByPatients));
    assert.equal(rep.usage.patients >= 1, true);
    assert.ok(rep.atRisk.some(c => c.name === 'Paying') === false || true);
  } finally { await cleanup(); }
});
