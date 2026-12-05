const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');
const oid = () => new mongoose.Types.ObjectId();
const MIN = 60_000;

test('lead input: name splitting, validation, field aliases from website builders', () => {
  const { splitName, validateLead } = require('../dist/src/services/leads/leadService');
  const { readLeadBody } = require('../dist/src/routes/publicLeads.routes');
  assert.deepEqual(splitName({ fullName: 'Maria  de la Cruz' }), { firstName: 'Maria', lastName: 'de la Cruz' });
  assert.deepEqual(splitName({ firstName: 'Ann' }), { firstName: 'Ann', lastName: '' });
  assert.equal(validateLead({}), 'Please give an email address or a phone number.');
  assert.match(validateLead({ email: 'nope' }), /email/);
  assert.match(validateLead({ phone: '12' }), /phone/);
  assert.equal(validateLead({ phone: '+1 (555) 010-2030' }), null);
  const b = readLeadBody({ first_name: 'Ann', email: 'ANN@x.com', utm_campaign: 'spring', fbclid: 'abc', consent_marketing: 'on', treatment: 'Botox' });
  assert.equal(b.firstName, 'Ann');
  assert.equal(b.utm.campaign, 'spring');
  assert.equal(b.clickIds.fbclid, 'abc');
  assert.equal(b.consent.marketing, true);
  assert.equal(b.interest, 'Botox');
});

test('signed lead posts: HMAC over timestamp and body, replay window, constant-time compare', () => {
  const { signLeadBody, verifyLeadSignature } = require('../dist/src/routes/publicLeads.routes');
  const now = Date.parse('2026-06-01T12:00:00Z');
  const ts = String(Math.floor(now / 1000));
  const body = '{"email":"a@b.com"}';
  const sig = signLeadBody('secret', ts, body);
  assert.equal(verifyLeadSignature('secret', ts, body, sig, now), true);
  assert.equal(verifyLeadSignature('secret', ts, body + ' ', sig, now), false, 'tampered body');
  assert.equal(verifyLeadSignature('other', ts, body, sig, now), false, 'wrong secret');
  assert.equal(verifyLeadSignature('secret', ts, body, sig, now + 10 * MIN), false, 'too old');
  assert.equal(verifyLeadSignature('secret', ts, body, 'sha256=short', now), false);
});

test('alert rule settings clamp thresholds and default to enabled', () => {
  const { ruleSettings, RULES } = require('../dist/src/services/alerts/alertRules');
  const s = ruleSettings({ lead_not_contacted: { threshold: 1 }, no_show_no_followup: { enabled: false, threshold: 999 } });
  assert.equal(s.lead_not_contacted.threshold, 5);
  assert.equal(s.lead_not_contacted.enabled, true);
  assert.equal(s.no_show_no_followup.enabled, false);
  assert.equal(s.no_show_no_followup.threshold, 168);
  assert.equal(s.showed_without_invoice.threshold, RULES.find(r => r.key === 'showed_without_invoice').threshold);
});

test('digest timing follows the clinic time zone', () => {
  const { digestDue, localParts } = require('../dist/src/services/notifications/digest');
  const monday8NY = new Date('2026-06-01T12:00:00Z'); // 08:00 in New York, a Monday
  assert.equal(localParts(monday8NY, 'America/New_York').weekday, 1);
  assert.equal(digestDue('weekly', monday8NY, 'America/New_York', null), true);
  assert.equal(digestDue('weekly', new Date('2026-06-01T09:00:00Z'), 'America/New_York', null), false, '05:00 local is too early');
  assert.equal(digestDue('weekly', monday8NY, 'America/New_York', new Date('2026-06-01T11:30:00Z')), false, 'already sent today');
  assert.equal(digestDue('monthly', monday8NY, 'America/New_York', null), true, 'June 1st');
  assert.equal(digestDue('monthly', new Date('2026-06-02T12:00:00Z'), 'America/New_York', null), false);
  assert.equal(localParts(monday8NY, 'Not/AZone').hour, 12, 'bad zone falls back to UTC');
});

test('leads, assignment, speed-to-lead, rules and notifications on a real database', async () => {
  const { Clinic, User, Patient, Opportunity, PatientActivity, LeadForm, Pipeline, Alert, Appointment, Notification, Counter } = require('../dist/src/models');
  const { tenantContext } = require('../dist/src/tenancy');
  const { intakeLead, markFirstContact, leadStats, ensureDefaultPipeline } = require('../dist/src/services/leads/leadService');
  const { runRulesForClinic } = require('../dist/src/services/alerts/alertRules');
  const { notify } = require('../dist/src/services/notifications/notify');
  const cleanup = await connectTestDatabase('adgenix_m4_leads_test');
  const clinic = await Clinic.create({ name: 'Lead Clinic', slug: `lead-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const other = await Clinic.create({ name: 'Other', slug: `lead-o-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = String(clinic._id);
  const ctx = { clinicId: cid, userId: String(oid()), role: 'owner' };
  const run = fn => tenantContext.run(ctx, fn);
  try {
    await Pipeline.init(); await Alert.init(); await LeadForm.init();
    const mk = (role, email) => User.create({ clinicId: clinic._id, email, role, isActive: true, status: 'active', fullName: email.split('@')[0] });
    const owner = await mk('owner', 'owner@x.com');
    const desk1 = await mk('front_desk', 'desk1@x.com');
    const desk2 = await mk('front_desk', 'desk2@x.com');
    await mk('viewer', 'viewer@x.com'); // never assigned leads
    await User.create({ clinicId: other._id, email: 'stranger@x.com', role: 'owner', isActive: true, status: 'active' });

    const form = await run(() => LeadForm.create({ clinicId: clinic._id, name: 'Website', leadSource: 'Website', assignment: 'round_robin', assigneeIds: [desk1._id, desk2._id] }));
    const now = new Date();
    const a = await run(() => intakeLead(cid, { fullName: 'Ann Lee', email: 'Ann@X.com', message: 'Botox price?', utm: { campaign: 'spring' }, clickIds: { fbclid: 'f1' }, consent: { marketing: true } }, { channel: 'web_form', form, now: new Date(now.getTime() - 30 * MIN) }));
    const b = await run(() => intakeLead(cid, { firstName: 'Bo', phone: '555-000-1111' }, { channel: 'web_form', form, now: new Date(now.getTime() - 20 * MIN) }));
    assert.ok(a.newPatient && a.newOpportunity && b.newOpportunity);
    assert.deepEqual(new Set([a.assignedUserId, b.assignedUserId]), new Set([String(desk1._id), String(desk2._id)]), 'round robin alternates');
    // the same person enquiring again reuses the open card and does not overwrite known data
    const a2 = await run(() => intakeLead(cid, { fullName: 'Ann Other', email: 'ann@x.com', utm: { campaign: 'summer' } }, { channel: 'web_form', form }));
    assert.equal(a2.opportunityId, a.opportunityId);
    assert.equal(a2.newPatient, false);
    const ann = await Patient.findById(a.patientId).lean();
    assert.equal(ann.firstName, 'Ann');
    assert.equal(ann.utm.campaign, 'spring');
    assert.equal(ann.clickIds.fbclid, 'f1');
    assert.equal(ann.lifecycleStage, 'lead');
    assert.equal((await LeadForm.findById(form._id).lean()).submissions, 3);
    assert.equal(await PatientActivity.countDocuments({ patientId: ann._id }), 2);
    // the assignee got an in-app notification
    await new Promise(r => setTimeout(r, 200));
    assert.ok(await Notification.exists({ userId: new mongoose.Types.ObjectId(a.assignedUserId), kind: 'lead.new' }));

    // rules: both leads are older than 15 min and uncontacted
    let summary = await run(() => runRulesForClinic(cid, now));
    assert.equal(summary.created, 2);
    const openLeadAlerts = await Alert.find({ clinicId: clinic._id, rule_key: 'lead_not_contacted', is_resolved: false }).lean();
    assert.equal(openLeadAlerts.length, 2);
    assert.ok(openLeadAlerts.every(x => x.assignee_user_id), 'alert goes to the lead owner');
    summary = await run(() => runRulesForClinic(cid, now));
    assert.equal(summary.created, 0, 'no duplicate open alerts');

    // contacting Ann stops her clock and auto-resolves her alert
    await run(() => markFirstContact(cid, a.patientId, new Date(now.getTime() - 25 * MIN)));
    summary = await run(() => runRulesForClinic(cid, now));
    assert.equal(summary.resolved, 1);
    const resolved = await Alert.findOne({ dedupe_key: `lead_not_contacted:${a.opportunityId}` }).lean();
    assert.equal(resolved.is_resolved, true);
    assert.equal(resolved.resolved_by, 'auto');

    // no-show with no follow-up, and a visit with nothing charged
    const prov = oid(), treat = oid();
    const t = new Date(now.getTime() - 48 * 60 * MIN);
    await Appointment.create({ clinicId: clinic._id, patientId: b.patientId, providerId: prov, treatmentId: treat, startsAt: t, endsAt: new Date(+t + 60 * MIN), status: 'no_show', priceCents: 30000 });
    await Appointment.create({ clinicId: clinic._id, patientId: a.patientId, providerId: prov, treatmentId: treat, startsAt: t, endsAt: new Date(+t + 60 * MIN), status: 'showed', priceCents: 50000 });
    summary = await run(() => runRulesForClinic(cid, now));
    assert.equal(await Alert.countDocuments({ clinicId: clinic._id, rule_key: 'no_show_no_followup', is_resolved: false }), 1);
    assert.equal(await Alert.countDocuments({ clinicId: clinic._id, rule_key: 'showed_without_invoice', is_resolved: false }), 1);
    // a disabled rule resolves its open alerts
    await Clinic.updateOne({ _id: clinic._id }, { $set: { alertRules: { no_show_no_followup: { enabled: false } } } });
    await run(() => runRulesForClinic(cid, now));
    assert.equal(await Alert.countDocuments({ clinicId: clinic._id, rule_key: 'no_show_no_followup', is_resolved: false }), 0);

    // speed to lead: Ann contacted after 5 minutes, Bo still waiting
    const stats = await run(() => leadStats(cid, { start: new Date(now.getTime() - 60 * MIN), end: now }, now));
    assert.equal(stats.leads, 2);
    assert.equal(stats.contacted, 1);
    assert.equal(stats.medianMinutesToContact, 5);
    assert.equal(stats.within15MinPct, 100);
    assert.equal(stats.waiting, 1);

    // notify by permission reaches only this clinic's users with access, never the other clinic
    const r = await notify({ clinicId: cid, kind: 'test', title: 'Hello', body: 'x', permission: 'alerts' });
    const recipients = await Notification.find({ kind: 'test' }).lean();
    assert.equal(r.notified, recipients.length);
    assert.ok(recipients.every(n => String(n.clinicId) === cid));
    assert.ok(recipients.some(n => String(n.userId) === String(owner._id)));

    // a default pipeline is created once
    const p1 = await run(() => ensureDefaultPipeline(cid));
    const p2 = await run(() => ensureDefaultPipeline(cid));
    assert.equal(String(p1._id), String(p2._id));
    assert.equal(p1.stages.find(s => s.outcome === 'lost').name, 'Lost');
  } finally {
    for (const m of [User, Patient, Opportunity, PatientActivity, LeadForm, Pipeline, Alert, Appointment, Notification, Counter]) await m.collection.deleteMany({ clinicId: { $in: [clinic._id, other._id] } });
    await Clinic.deleteMany({ _id: { $in: [clinic._id, other._id] } });
    await cleanup();
  }
});
