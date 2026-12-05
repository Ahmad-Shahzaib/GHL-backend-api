const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86_400_000;

test('Meta insights map to cents and count leads once', () => {
  const { mapInsight } = require('../dist/src/connectors/meta');
  const r = mapInsight({ date_start: '2026-06-01', campaign_id: 'c1', campaign_name: 'Spring', ad_id: 'a1', spend: '123.45', impressions: '1000', clicks: '40', actions: [{ action_type: 'lead', value: '3' }, { action_type: 'onsite_conversion.lead_grouped', value: '3' }, { action_type: 'link_click', value: '40' }] }, 'usd');
  assert.equal(r.spendCents, 12345);
  assert.equal(r.platformLeads, 3);
  assert.equal(r.currency, 'USD');
  assert.equal(r.clicks, 40);
  assert.equal(mapInsight({ date_start: '2026-06-01', spend: '0.1' }, 'USD').spendCents, 10);
});

test('Lead Ads submissions map to leads with ad references and extra answers', () => {
  const { mapMetaLead } = require('../dist/src/connectors/meta');
  const lead = mapMetaLead({ id: 'L1', created_time: '2026-06-01T10:00:00+0000', platform: 'ig', campaign_id: 'c1', ad_id: 'a1', field_data: [{ name: 'full_name', values: ['Ann Lee'] }, { name: 'email', values: ['ann@x.com'] }, { name: 'phone_number', values: ['+15550001111'] }, { name: 'which_treatment?', values: ['Botox'] }] }, 'Spring offer');
  assert.equal(lead.fullName, 'Ann Lee');
  assert.equal(lead.leadSource, 'Instagram');
  assert.equal(lead.adRef.campaignId, 'c1');
  assert.equal(lead.externalRef.externalId, 'L1');
  assert.match(lead.message, /which treatment\?: Botox/);
});

test('Conversions API events carry only hashed identifiers, never clinical details', () => {
  const { buildCapiEvent, sha256, normalisePhoneForMeta } = require('../dist/src/connectors/meta');
  assert.equal(normalisePhoneForMeta('(555) 000-1111'), '15550001111');
  assert.equal(normalisePhoneForMeta('+44 20 7946 0000'), '442079460000');
  const p = { _id: 'p1', email: ' Ann@X.com ', phone: '555-000-1111', firstName: 'Ann', lastName: 'Lee', clickIds: { fbclid: 'abc', fbp: 'fb.1.1.2' } };
  const e = buildCapiEvent('Purchase', 'purchase:1', new Date('2026-06-01T00:00:00Z'), p, { valueCents: 45000, currency: 'usd' });
  assert.deepEqual(e.user_data.em, [sha256('ann@x.com')]);
  assert.deepEqual(e.user_data.ph, [sha256('15550001111')]);
  assert.match(e.user_data.fbc, /^fb\.1\.\d+\.abc$/);
  assert.equal(e.custom_data.value, 450);
  assert.equal(e.custom_data.currency, 'USD');
  const text = JSON.stringify(e);
  assert.ok(!text.includes('Ann') && !text.includes('ann@x.com'), 'no plain-text personal data');
  assert.equal(buildCapiEvent('Lead', 'lead:1', new Date(), p).custom_data, undefined);
});

test('acquisition ratios and Meta webhook helpers', () => {
  const { acquisitionMetrics } = require('../dist/src/services/kpi/reportViews');
  assert.deepEqual(acquisitionMetrics({ spendCents: 100000, leads: 20, booked: 10, patients: 5, revenueCents: 250000 }), { cpl: 5000, costPerBooking: 10000, cac: 20000, roas: 2.5, ltvToCac: 2.5 });
  assert.deepEqual(acquisitionMetrics({ spendCents: 0, leads: 0, booked: 0, patients: 0, revenueCents: 0 }), { cpl: null, costPerBooking: null, cac: null, roas: null, ltvToCac: null });
  const { verifyMetaSignature, leadgenPageIds } = require('../dist/src/routes/metaWebhook.routes');
  const body = '{"object":"page"}';
  const sig = `sha256=${crypto.createHmac('sha256', 'appsecret').update(body).digest('hex')}`;
  assert.equal(verifyMetaSignature('appsecret', body, sig), true);
  assert.equal(verifyMetaSignature('appsecret', body + 'x', sig), false);
  assert.equal(verifyMetaSignature('', body, sig), false, 'no secret configured = reject');
  assert.deepEqual(leadgenPageIds({ object: 'page', entry: [{ id: '111', changes: [{ field: 'leadgen', value: { page_id: '111', leadgen_id: 'L' } }, { field: 'feed', value: {} }] }] }), ['111']);
});

function fakeHttp(routes) {
  const calls = [];
  return {
    calls,
    async request(req) {
      calls.push(req);
      for (const [pattern, handler] of routes) if (pattern.test(req.url)) return { status: 200, headers: {}, data: typeof handler === 'function' ? handler(req) : handler };
      throw new Error(`unexpected ${req.method || 'GET'} ${req.url}`);
    },
  };
}

test('Meta connectors sync spend, leads and conversions; campaign report joins them', async () => {
  const { Clinic, User, Patient, Opportunity, AdSpend, CapiEvent, Payment, Appointment, PatientActivity, Pipeline, Notification, Counter } = require('../dist/src/models');
  const { tenantContext } = require('../dist/src/tenancy');
  const { metaAdsConnector, metaLeadsConnector, metaCapiConnector } = require('../dist/src/connectors/meta');
  const { buildReportView } = require('../dist/src/services/kpi/reportViews');
  const cleanup = await connectTestDatabase('adgenix_m4_marketing_test');
  const clinic = await Clinic.create({ name: 'Ads Clinic', slug: `ads-${Date.now()}`, timezone: 'UTC', currency: 'USD', marketing: { capiEnabled: true } });
  const cid = String(clinic._id);
  const ctx = { clinicId: cid, userId: String(oid()), role: 'owner' };
  const run = fn => tenantContext.run(ctx, fn);
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  try {
    await User.create({ clinicId: clinic._id, email: 'desk@x.com', role: 'front_desk', isActive: true, status: 'active' });
    // 1. spend
    const adsHttp = fakeHttp([[/\/act_12345678\/insights/, { data: [
      { date_start: today, campaign_id: 'c1', campaign_name: 'Spring Botox', adset_id: 's1', ad_id: 'a1', spend: '300.00', impressions: '5000', clicks: '120', actions: [{ action_type: 'lead', value: '2' }] },
      { date_start: today, campaign_id: 'c2', campaign_name: 'Lip Filler', adset_id: 's2', ad_id: 'a2', spend: '100.00', impressions: '900', clicks: '10' },
    ] }]]);
    const base = { clinicId: cid, integration: {}, credentials: {}, http: null, now, saveCredentials: async () => {}, log: () => {} };
    let r = await run(() => metaAdsConnector.sync({ ...base, http: adsHttp, config: { adAccountId: 'act_12345678', currency: 'USD' } }, { since: new Date(now.getTime() - DAY), full: false, budgetMs: 60_000 }));
    assert.equal(r.counts.adSpendRows, 2);
    await run(() => metaAdsConnector.sync({ ...base, http: adsHttp, config: { adAccountId: 'act_12345678', currency: 'USD' } }, { since: new Date(now.getTime() - DAY), full: false, budgetMs: 60_000 }));
    assert.equal(await AdSpend.countDocuments({ clinicId: clinic._id }), 2, 're-sync updates, never duplicates');

    // 2. Lead Ads: two leads from campaign c1, delivered twice
    const leads = [
      { id: 'L1', created_time: now.toISOString(), campaign_id: 'c1', ad_id: 'a1', platform: 'fb', field_data: [{ name: 'full_name', values: ['Ann Lee'] }, { name: 'email', values: ['ann@x.com'] }] },
      { id: 'L2', created_time: now.toISOString(), campaign_id: 'c1', ad_id: 'a1', platform: 'ig', field_data: [{ name: 'full_name', values: ['Bo Kim'] }, { name: 'phone_number', values: ['5550001111'] }] },
    ];
    const leadHttp = fakeHttp([[/\/999\/leadgen_forms/, { data: [{ id: 'F1', name: 'Spring offer' }] }], [/\/F1\/leads/, { data: leads }]]);
    r = await run(() => metaLeadsConnector.sync({ ...base, http: leadHttp, config: { pageId: '999' } }, { since: new Date(now.getTime() - DAY), full: false, budgetMs: 60_000 }));
    assert.equal(r.counts.newLeads, 2);
    r = await run(() => metaLeadsConnector.sync({ ...base, http: leadHttp, config: { pageId: '999' } }, { since: new Date(now.getTime() - DAY), full: false, budgetMs: 60_000 }));
    assert.equal(r.counts.newLeads, 0);
    assert.equal(await Opportunity.countDocuments({ clinicId: clinic._id }), 2);
    assert.equal(await PatientActivity.countDocuments({ clinicId: clinic._id }), 2, 'a re-delivered lead adds nothing');
    const ann = await Patient.findOne({ clinicId: clinic._id, email: 'ann@x.com' }).lean();
    assert.equal(ann.adRef.campaignId, 'c1');
    assert.equal(ann.leadSource, 'Facebook');

    // Ann books, attends and pays $450; Ann consented to marketing, Bo did not
    await Patient.updateOne({ _id: ann._id }, { $set: { 'consent.marketing': true } });
    const appt = await Appointment.create({ clinicId: clinic._id, patientId: ann._id, providerId: oid(), treatmentId: oid(), startsAt: new Date(now.getTime() - 3600_000), endsAt: now, status: 'completed', priceCents: 45000 });
    await Payment.create({ clinicId: clinic._id, patientId: ann._id, appointmentId: appt._id, amountCents: 45000, currency: 'USD', paidAt: now, method: 'card', status: 'succeeded', processor: 'manual' });

    const range = { start: new Date(now.getTime() - DAY), end: new Date(now.getTime() + 60_000) };
    const view = await run(() => buildReportView('campaigns', { clinicId: cid, range }));
    const spring = view.tables[0].rows.find(x => x.campaign === 'Spring Botox');
    assert.equal(spring.spend, 30000);
    assert.equal(spring.leads, 2);
    assert.equal(spring.cpl, 15000);
    assert.equal(spring.patients, 1);
    assert.equal(spring.cac, 30000);
    assert.equal(spring.revenue, 45000);
    assert.equal(spring.roas, 1.5);
    assert.equal(view.tables[0].rows.find(x => x.campaign === 'Lip Filler').leads, 0);
    assert.equal(view.summary[0].value, 40000);

    // 3. Conversions API: only Ann (consented) produces events; sent once
    const capiHttp = fakeHttp([[/\/777\/events/, req => ({ events_received: req.data.data.length })]]);
    r = await run(() => metaCapiConnector.sync({ ...base, http: capiHttp, config: { pixelId: '777', testEventCode: 'TEST1' } }, { since: new Date(now.getTime() - DAY), full: false, budgetMs: 60_000 }));
    assert.equal(r.counts.sent, 3); // Lead, Schedule, Purchase
    const sent = capiHttp.calls[0].data;
    assert.equal(sent.test_event_code, 'TEST1');
    assert.deepEqual(sent.data.map(e => e.event_name).sort(), ['Lead', 'Purchase', 'Schedule']);
    assert.ok(!JSON.stringify(sent).includes('ann@x.com'));
    r = await run(() => metaCapiConnector.sync({ ...base, http: capiHttp, config: { pixelId: '777' } }, { since: new Date(now.getTime() - DAY), full: false, budgetMs: 60_000 }));
    assert.equal(r.counts.sent, 0, 'never sent twice');
    assert.equal(await CapiEvent.countDocuments({ clinicId: clinic._id, status: 'sent' }), 3);
    // switched off = nothing sent
    await Clinic.updateOne({ _id: clinic._id }, { $set: { 'marketing.capiEnabled': false } });
    r = await run(() => metaCapiConnector.sync({ ...base, http: capiHttp, config: { pixelId: '777' } }, { since: new Date(now.getTime() - DAY), full: false, budgetMs: 60_000 }));
    assert.equal(r.counts.skipped, 1);
  } finally {
    for (const m of [User, Patient, Opportunity, AdSpend, CapiEvent, Payment, Appointment, PatientActivity, Pipeline, Notification, Counter]) await m.collection.deleteMany({ clinicId: clinic._id });
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});

test('ad spend CSV import upserts by day and campaign and reports bad rows', async () => {
  const { Readable } = require('node:stream');
  const { Clinic, AdSpend } = require('../dist/src/models');
  const { tenantContext } = require('../dist/src/tenancy');
  const { importCsv } = require('../dist/src/services/csvImport/importService');
  const cleanup = await connectTestDatabase('adgenix_m4_adspend_csv_test');
  const clinic = await Clinic.create({ name: 'CSV Ads', slug: `csv-ads-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const ctx = { clinicId: String(clinic._id), userId: String(oid()), role: 'owner' };
  try {
    const csv = 'date,platform,campaign_name,spend,clicks\n2026-06-01,Google,Brand search,120.50,30\n2026-06-01,google,Brand search,130.00,31\n06/02/2026,google,Brand search,10,1\n2026-06-02,radio,Morning show,50,\n';
    const summary = await tenantContext.run(ctx, () => importCsv('ad_spend', ctx.clinicId, Readable.from(csv)));
    assert.equal(summary.imported, 2, 'both rows for the day apply (the later figure replaces the earlier)');
    const rows = await AdSpend.find({ clinicId: clinic._id }).lean();
    assert.equal(rows.length, 1, 'same day + campaign updates the row');
    assert.ok([12050, 13000].includes(rows[0].spendCents), 'one of the two rows for the day wins');
    assert.equal(summary.failures.length, 2);
    assert.match(summary.failures.map(f => f.reason).join(' '), /YYYY-MM-DD/);
    assert.match(summary.failures.map(f => f.reason).join(' '), /platform must be one of/);
  } finally {
    await AdSpend.collection.deleteMany({ clinicId: clinic._id });
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});
