const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');
const oid = () => new mongoose.Types.ObjectId();

test('lifecycle stages follow consult / treatment visits and lapse after the configured days', () => {
  const { computeStage } = require('../dist/src/services/lifecycleService');
  const now = new Date('2026-06-01T00:00:00Z');
  const daysAgo = n => new Date(now.getTime() - n * 86_400_000);
  const stage = over => computeStage({ attendedTreatments: 0, hasConsult: false, lastVisitAt: null, lapsedAfterDays: 180, now, ...over });
  assert.equal(stage({}), 'lead');
  assert.equal(stage({ hasConsult: true }), 'consult');
  assert.equal(stage({ attendedTreatments: 1, lastVisitAt: daysAgo(10) }), 'patient');
  assert.equal(stage({ attendedTreatments: 2, lastVisitAt: daysAgo(10), hasConsult: true }), 'repeat');
  assert.equal(stage({ attendedTreatments: 3, lastVisitAt: daysAgo(181) }), 'lapsed');
  assert.equal(stage({ attendedTreatments: 3, lastVisitAt: daysAgo(180) }), 'repeat'); // boundary: exactly N days is not yet lapsed
  assert.equal(stage({ attendedTreatments: 1, lastVisitAt: daysAgo(100), lapsedAfterDays: 90 }), 'lapsed'); // configurable
  assert.equal(stage({ hasConsult: true, lastVisitAt: daysAgo(400) }), 'consult'); // a lead never "lapses"
});

test('duplicate detection groups by email, phone and name+dob, and chains them', () => {
  const { groupDuplicates, normalizePhone, normalizeEmail, normalizeName } = require('../dist/src/services/dedupeService');
  assert.equal(normalizePhone('+1 (555) 010-2020'), '5550102020');
  assert.equal(normalizePhone('555-0102'), '5550102');
  assert.equal(normalizePhone('12'), null);
  assert.equal(normalizeEmail('  Dana@X.COM '), 'dana@x.com');
  assert.equal(normalizeName('José', "O'Neil"), 'jose|oneil');

  const row = (id, o) => ({ _id: id, firstName: 'A', lastName: 'B', email: null, phone: null, dob: null, lifecycleStage: 'lead', visitCount: 0, createdAt: new Date(), externalRefs: [], ...o });
  const [a, b, c, d, e, f] = [oid(), oid(), oid(), oid(), oid(), oid()];
  const groups = groupDuplicates([
    row(a, { firstName: 'Dana', lastName: 'Lee', email: 'dana@x.com' }),
    row(b, { firstName: 'D', lastName: 'Lee', email: 'DANA@x.com', phone: '(555) 123-4567' }),
    row(c, { firstName: 'Danielle', lastName: 'Lee', phone: '+1 555 123 4567' }), // chained through b's phone
    row(d, { firstName: 'Sam', lastName: 'Roe', dob: new Date('1990-02-03') }),
    row(e, { firstName: 'sam', lastName: 'ROE', dob: new Date('1990-02-03') }),
    row(f, { firstName: 'Sam', lastName: 'Roe' }), // same name, no dob: NOT a match
  ]);
  assert.equal(groups.length, 2);
  const lee = groups.find(g => g.patients.length === 3);
  assert.equal(lee.confidence, 'high');
  assert.deepEqual([...lee.reasons].sort(), ['email', 'phone']);
  const roe = groups.find(g => g.patients.length === 2);
  assert.equal(roe.confidence, 'medium');
  assert.deepEqual(roe.reasons, ['name+dob']);
  assert.ok(!roe.patients.some(p => p.id === String(f)));
});

test('patient input validation: tags, consent, utm, dob; lifecycle is not writable', () => {
  const { readPatientInput, normalizeTags, parseBool } = require('../dist/src/services/patientInput');
  assert.deepEqual(normalizeTags([' VIP ', 'vip', 'Botox Fan']), ['vip', 'botox-fan']);
  assert.throws(() => normalizeTags('x'));
  assert.throws(() => normalizeTags(Array.from({ length: 21 }, (_, i) => `t${i}`)));
  const out = readPatientInput({ phone: '+1 555 123 4567', consent: { sms: true }, utm: { source: 'fb' }, lifecycleStage: 'repeat', dob: '1990-01-01' });
  assert.equal(out.phoneKey, '5551234567');
  assert.equal(out['consent.sms'], true);
  assert.ok(out['consent.updatedAt'] instanceof Date);
  assert.equal(out['utm.source'], 'fb');
  assert.ok(!('lifecycleStage' in out));
  assert.throws(() => readPatientInput({ consent: { sms: 'yes' } }));
  assert.throws(() => readPatientInput({ dob: '2999-01-01' }));
  assert.throws(() => readPatientInput({ status: 'vip' }));
  assert.equal(parseBool('Yes', 'x'), true);
  assert.equal(parseBool('', 'x'), undefined);
  assert.throws(() => parseBool('maybe', 'x'));
});

test('merge re-points every related record, unites data, keeps consent conservative and soft-deletes duplicates', async () => {
  const { Clinic, Patient, Appointment, Payment, PatientActivity } = require('../dist/src/models');
  const { mergePatients } = require('../dist/src/services/dedupeService');
  const cleanup = await connectTestDatabase('adgenix_merge_test');
  const clinic = await Clinic.create({ name: 'Merge Clinic', slug: `merge-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const other = await Clinic.create({ name: 'Other Clinic', slug: `other-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = clinic._id;
  try {
    const base = { clinicId: cid, status: 'active' };
    const primary = await Patient.create({ ...base, firstName: 'Dana', lastName: 'Lee', email: null, tags: ['vip'], consent: { marketing: true, sms: true, email: false }, externalRefs: [{ source: 'csv', externalId: 'p1' }] });
    const dup = await Patient.create({ ...base, firstName: 'Dana', lastName: 'Lee', email: 'dana@x.com', phone: '(555) 123-4567', notes: 'allergic to latex', tags: ['botox'], consent: { marketing: true, sms: false, email: true }, externalRefs: [{ source: 'square', externalId: 'sq1' }] });
    const stranger = await Patient.create({ clinicId: other._id, firstName: 'Dana', lastName: 'Lee', status: 'active' });
    const [prov, treat] = [oid(), oid()];
    const t0 = new Date(Date.now() - 10 * 86_400_000); // recent, so the stage does not depend on today's date
    await Appointment.create({ clinicId: cid, patientId: dup._id, providerId: prov, treatmentId: treat, startsAt: t0, endsAt: new Date(+t0 + 3600_000), status: 'completed', priceCents: 10000 });
    await Payment.create({ clinicId: cid, patientId: dup._id, amountCents: 10000, currency: 'USD', paidAt: t0, method: 'card', status: 'succeeded', processor: 'manual' });
    await PatientActivity.create({ clinicId: cid, patientId: dup._id, kind: 'note', body: 'called' });

    await assert.rejects(() => mergePatients(String(cid), String(primary._id), [String(stranger._id)]), /not found/i); // other clinic's patient can't be merged
    await assert.rejects(() => mergePatients(String(cid), String(primary._id), [String(primary._id)]), /cannot also be/);

    const result = await mergePatients(String(cid), String(primary._id), [String(dup._id)]);
    assert.equal(result.merged, 1);
    assert.equal(result.moved.Appointment, 1);
    assert.equal(result.moved.Payment, 1);
    assert.equal(result.moved.PatientActivity, 1);

    const merged = await Patient.collection.findOne({ _id: primary._id });
    assert.equal(merged.email, 'dana@x.com');
    assert.equal(merged.phoneKey, '5551234567');
    assert.deepEqual([...merged.tags].sort(), ['botox', 'vip']);
    assert.deepEqual(merged.consent.marketing, true);
    assert.equal(merged.consent.sms, false);   // one record opted out -> stays out
    assert.equal(merged.consent.email, false); // primary never opted in -> stays out
    assert.match(merged.notes, /latex/);
    assert.deepEqual(merged.externalRefs.map(r => r.source).sort(), ['csv', 'square']);
    assert.equal(merged.visitCount, 1);
    assert.equal(merged.lifecycleStage, 'patient'); // one recent treatment visit moved over from the duplicate
  } finally {
    const stale = await Patient.collection.findOne({ clinicId: cid, mergedIntoId: { $ne: null } });
    if (stale) { assert.ok(stale.deletedAt, 'the duplicate must be soft-deleted'); assert.equal(stale.status, 'inactive'); }
    for (const m of [Appointment, Payment, PatientActivity, Patient]) await m.collection.deleteMany({ clinicId: { $in: [cid, other._id] } });
    await Clinic.deleteMany({ _id: { $in: [cid, other._id] } });
    await cleanup();
  }
});

test('the importer accepts the new patient columns and builds a fixable error report', async () => {
  const { Readable } = require('node:stream');
  const { Clinic, Patient } = require('../dist/src/models');
  const { importCsv, buildErrorReport } = require('../dist/src/services/csvImport/importService');
  const { tenantContext } = require('../dist/src/tenancy');
  const cleanup = await connectTestDatabase('adgenix_csv_patients_test');
  const clinic = await Clinic.create({ name: 'CSV Clinic', slug: `csv-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const ctx = { clinicId: String(clinic._id), userId: String(oid()), role: 'owner' };
  try {
    const csv = [
      'external_id,first_name,last_name,email,phone,status,source,dob,lead_source,utm_source,utm_medium,utm_campaign,tags,consent_marketing,consent_sms',
      'p1,Jane,Doe,jane@t.local,+1 555 010 2020,active,csv,1990-04-02,meta_ads,facebook,cpc,spring,vip|botox,yes,no',
      'p2,Bad,Row,,,active,csv,not-a-date,,,,,,,',
      'p3,Also,Bad,,,active,csv,,,,,,tags,maybe,',
      'p4,"Quoted, Name",Ok,,,lead,csv,,,,,,,,',
    ].join('\n') + '\n';
    const summary = await tenantContext.run(ctx, async () => importCsv('patients', ctx.clinicId, Readable.from(csv)));
    assert.equal(summary.imported, 2);
    assert.equal(summary.failures.length, 2);
    assert.match(summary.failures[0].reason, /Date of birth/);
    assert.match(summary.failures[1].reason, /consent_marketing must be true or false/);
    assert.equal(summary.failures[0].data.first_name, 'Bad');
    const p1 = await Patient.collection.findOne({ clinicId: clinic._id, 'externalRefs.externalId': 'p1' });
    assert.equal(p1.leadSource, 'meta_ads');
    assert.equal(p1.utm.campaign, 'spring');
    assert.deepEqual(p1.tags, ['vip', 'botox']);
    assert.equal(p1.consent.marketing, true);
    assert.equal(p1.consent.sms, false);
    assert.equal(p1.phoneKey, '5550102020');
    assert.equal(p1.dob.toISOString().slice(0, 10), '1990-04-02');

    const lines = summary.errorReportCsv.trim().split('\n');
    assert.equal(lines[0].split(',').slice(0, 3).join(','), 'row,error,external_id');
    assert.equal(lines.length, 3);
    assert.match(lines[1], /^3,/); // header is line 1, so the first bad row is line 3
    // formulas in uploaded cells are neutralised in the report
    assert.match(buildErrorReport([{ row: 2, reason: 'x', data: { name: '=cmd|calc' } }]), /'=cmd\|calc/);
  } finally {
    await Patient.collection.deleteMany({ clinicId: clinic._id });
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});
