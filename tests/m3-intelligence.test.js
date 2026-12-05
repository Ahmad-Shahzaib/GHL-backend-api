const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86_400_000;

test('KPI formulas: rates use past bookings only, money stays in cents, empty inputs are "no data"', () => {
  const { computeMetrics } = require('../dist/src/services/kpi/engine');
  const v = computeMetrics({
    revenueCents: 120000, attended: 8, attendedHours: 6, noShows: 1, cancelled: 1, newPatients: 4,
    patientsSeen: 5, rebooked: 3, returning: 2, consultConversion: 50, roomUtil: 62.5, primeUtil: 70, outstandingCents: 5000,
  });
  assert.equal(v.revenue, 120000);
  assert.equal(v.revenue_per_hour, 20000);
  assert.equal(v.avg_ticket_value, 15000);
  assert.equal(v.schedule_efficiency, 80);
  assert.equal(v.no_show_rate, 10);
  assert.equal(v.schedule_gaps, 10);
  assert.equal(v.idle_time, 37.5);
  assert.equal(v.rebooking_rate, 60);
  assert.equal(v.client_retention, 40);
  const empty = computeMetrics({ revenueCents: 0, attended: 0, attendedHours: 0, noShows: 0, cancelled: 0, newPatients: 0, patientsSeen: 0, rebooked: 0, returning: 0, consultConversion: null, roomUtil: null, primeUtil: null, outstandingCents: null });
  for (const k of ['revenue_per_hour', 'avg_ticket_value', 'schedule_efficiency', 'no_show_rate', 'room_utilization', 'idle_time', 'rebooking_rate']) assert.equal(empty[k], null, k);
  assert.equal(empty.revenue, 0);
});

test('KPI targets, trends and periods', () => {
  const { goalStatus, changePct, previousPeriod, sameRangeLastYear, buckets } = require('../dist/src/services/kpi/engine');
  const { goalTargetInMetricUnit, KPI_DEFINITIONS, KPI_BY_KEY } = require('../dist/src/services/kpi/definitions');
  assert.equal(KPI_DEFINITIONS.length, 15);
  assert.equal(new Set(KPI_DEFINITIONS.map(d => d.key)).size, 15);
  const up = { direction: 'higher_better' }, down = { direction: 'lower_better' };
  assert.equal(goalStatus(up, 80, 75), 'met');
  assert.equal(goalStatus(up, 70, 75), 'near');
  assert.equal(goalStatus(up, 40, 75), 'off');
  assert.equal(goalStatus(down, 6, 8), 'met');
  assert.equal(goalStatus(down, 20, 8), 'off');
  assert.equal(goalStatus(up, null, 75), 'no_data');
  assert.equal(goalStatus(up, 10, null), 'no_target');
  assert.equal(changePct(150, 100), 50);
  assert.equal(changePct(50, 100), -50);
  assert.equal(changePct(5, 0), null);
  assert.equal(changePct(0, 0), 0);
  // dollar goals are compared in cents; percent goals unchanged
  assert.equal(goalTargetInMetricUnit(KPI_BY_KEY.get('revenue_per_hour'), { target_value: 500, unit: '$/hr' }), 50000);
  assert.equal(goalTargetInMetricUnit(KPI_BY_KEY.get('no_show_rate'), { target_value: 8, unit: '%' }), 8);

  const range = { start: new Date('2026-03-01T00:00:00Z'), end: new Date('2026-03-31T23:59:59.999Z') };
  const prev = previousPeriod(range);
  assert.ok(prev.end < range.start);
  assert.equal(prev.end.getTime() - prev.start.getTime(), range.end.getTime() - range.start.getTime());
  assert.equal(sameRangeLastYear(range).start.toISOString(), '2025-03-01T00:00:00.000Z');
  const days = buckets(range, 'day');
  assert.equal(days.length, 31);
  assert.equal(days[30].end.toISOString(), range.end.toISOString());
  assert.equal(buckets(range, 'week').length, 5);
  assert.equal(buckets({ start: new Date('2026-01-01T00:00:00Z'), end: new Date('2026-12-31T23:59:59Z') }, 'month').length, 12);
});

test('data health score weights checks and ignores checks with nothing to check', () => {
  const { healthScore } = require('../dist/src/services/kpi/dataQuality');
  assert.equal(healthScore([]), 100);
  assert.equal(healthScore([{ count: 0, population: 0, weight: 5 }]), 100);
  assert.equal(healthScore([{ count: 5, population: 10, weight: 1 }]), 50);
  assert.equal(healthScore([{ count: 10, population: 10, weight: 3 }, { count: 0, population: 10, weight: 1 }]), 25);
  assert.equal(healthScore([{ count: 50, population: 10, weight: 1 }]), 0); // never below zero
});

test('report CSV: dollars from cents, per-row units, quoting and formula-injection guard', () => {
  const { tableToCsv } = require('../dist/src/services/kpi/reportViews');
  const csv = tableToCsv({
    key: 't', title: 'T',
    columns: [{ key: 'name', label: 'Name', unit: 'text' }, { key: 'revenue', label: 'Revenue', unit: 'cents' }, { key: 'value', label: 'Value', unit: 'number' }],
    rows: [
      { name: '=HYPERLINK("x")', revenue: 123456, value: 5000, unit: 'cents' },
      { name: 'Smith, Jane', revenue: -500, value: 12.5, unit: 'percent' },
      { name: null, revenue: null, value: null },
    ],
  });
  const lines = csv.trim().split('\n');
  assert.equal(lines[0], 'Name,Revenue ($),Value');
  assert.equal(lines[1], `"'=HYPERLINK(""x"")",1234.56,50.00`);
  assert.equal(lines[2], '"Smith, Jane",-5.00,12.5');
  assert.equal(lines[3], ',,');
});

test('KPI engine, reports and data quality on a real database, scoped to one clinic', async () => {
  const { Clinic, Patient, Appointment, Payment, Provider, Treatment, Invoice, Room, ClinicKpiGoal } = require('../dist/src/models');
  const { tenantContext } = require('../dist/src/tenancy');
  const { getKpiOverview, clearKpiCache, getKpiSeries } = require('../dist/src/services/kpi/engine');
  const { buildReportView } = require('../dist/src/services/kpi/reportViews');
  const { getDataHealth, getCheckQueue } = require('../dist/src/services/kpi/dataQuality');
  const cleanup = await connectTestDatabase('adgenix_m3_test');
  const clinic = await Clinic.create({ name: 'KPI Clinic', slug: `kpi-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const other = await Clinic.create({ name: 'Other Clinic', slug: `kpi-other-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = clinic._id;
  const ctx = { clinicId: String(cid), userId: String(oid()), role: 'owner' };
  try {
    const now = Date.now();
    const at = (daysAgo, hour = 10) => { const d = new Date(now - daysAgo * DAY); d.setUTCHours(hour, 0, 0, 0); return d; };
    const prov = await Provider.create({ clinicId: cid, displayName: 'Dr Rivera', hourlyCostCents: 5000, commissionPct: 10 });
    const botox = await Treatment.create({ clinicId: cid, locationId: 'main', name: 'Botox', priceCents: 40000, durationMinutes: 60, costOfGoodsCents: 10000 });
    await Room.create({ clinicId: cid, name: 'Room 1' });
    const p1 = await Patient.create({ clinicId: cid, firstName: 'Ann', lastName: 'Lee', email: 'ann@x.com', leadSource: 'Instagram', createdAt: at(5) });
    const p2 = await Patient.create({ clinicId: cid, firstName: 'Bo', lastName: 'Kim', phone: '5550001111', createdAt: at(4) }); // no lead source
    const p3 = await Patient.create({ clinicId: cid, firstName: 'Cy', lastName: 'Ng', createdAt: at(400) }); // no contact, old patient

    const appt = (patient, daysAgo, status, extra = {}) => Appointment.create({ clinicId: cid, patientId: patient._id, providerId: prov._id, treatmentId: botox._id, startsAt: at(daysAgo), endsAt: new Date(+at(daysAgo) + 3600_000), status, priceCents: 40000, ...extra });
    const a1 = await appt(p1, 3, 'completed');
    const a2 = await appt(p2, 2, 'showed');           // attended, never paid → data-quality critical
    await appt(p3, 1, 'no_show');
    await appt(p3, 2, 'cancelled');
    await appt(p3, 6, 'booked');                       // stale: in the past, never closed
    await appt(p3, 300, 'completed');                  // p3 seen before the period → returning
    await appt(p3, 1, 'completed');                    // p3 seen in period
    await appt(p1, -7, 'booked');                      // p1 rebooked in the future
    await appt(p1, 1, 'completed', { treatmentId: oid() }); // unknown treatment
    await Payment.create({ clinicId: cid, patientId: p1._id, appointmentId: a1._id, amountCents: 40000, currency: 'USD', paidAt: at(3), method: 'card', status: 'succeeded', processor: 'manual' });
    await Payment.create({ clinicId: cid, patientId: p1._id, kind: 'refund', amountCents: -5000, currency: 'USD', paidAt: at(2), method: 'card', status: 'succeeded', processor: 'manual' });
    await Invoice.create({ clinicId: cid, patientId: p3._id, number: 'INV-1', status: 'open', totalCents: 20000, balanceCents: 20000, lineItems: [{ description: 'Peel', quantity: 1, unitPriceCents: 20000, totalCents: 20000 }] });
    await ClinicKpiGoal.create({ clinicId: cid, preset_key: 'revenue_per_hour', preset_name: 'RPH', target_value: 100, direction: 'higher_better', unit: '$/hr' });
    // another clinic's money must never show up
    await Payment.create({ clinicId: other._id, patientId: oid(), amountCents: 999999, currency: 'USD', paidAt: at(2), method: 'cash', status: 'succeeded', processor: 'manual' });

    const range = { start: new Date(now - 30 * DAY), end: new Date(now) };
    clearKpiCache();
    const o = await tenantContext.run(ctx, () => getKpiOverview(String(cid), range));
    const v = Object.fromEntries(o.metrics.map(m => [m.key, m]));
    assert.equal(v.revenue.value, 35000, 'net of the refund, other clinic excluded');
    assert.equal(v.appointments_attended.value, 4);
    assert.equal(v.revenue_per_hour.value, 8750);
    assert.equal(v.revenue_per_hour.target, 10000, 'clinic goal ($100/hr) overrides the default');
    assert.equal(v.revenue_per_hour.status, 'off');
    assert.equal(v.no_show_rate.value, 16.7); // 1 of 6 past bookings (4 attended, 1 no-show, 1 cancelled); the stale "booked" one is not counted
    assert.equal(v.new_patients.value, 2);
    assert.equal(v.outstanding_balance.value, 20000);
    assert.equal(v.outstanding_balance.previous, null, 'point-in-time metric has no comparison');
    assert.equal(v.client_retention.value, 33.3); // p3 of p1,p2,p3
    assert.equal(v.rebooking_rate.value, 33.3);   // p1 has a future booking
    assert.ok(v.room_utilization.value !== null);
    assert.ok(typeof o.score === 'number');

    const series = await tenantContext.run(ctx, () => getKpiSeries(String(cid), range, 'revenue', 'week'));
    assert.equal(series.points.reduce((s, p) => s + p.value, 0), 35000);
    await assert.rejects(() => tenantContext.run(ctx, () => getKpiSeries(String(cid), range, 'room_utilization', 'week')), /not available/);

    const rev = await tenantContext.run(ctx, () => buildReportView('revenue', { clinicId: String(cid), range }));
    assert.equal(rev.summary[0].value, 35000);
    assert.equal(rev.summary[2].value, 5000);
    const byProvider = rev.tables.find(t => t.key === 'by_provider').rows;
    assert.equal(byProvider.find(r => r.provider === 'Dr Rivera').revenue, 40000);
    const prov1 = (await tenantContext.run(ctx, () => buildReportView('providers', { clinicId: String(cid), range }))).tables[0].rows[0];
    assert.equal(prov1.provider, 'Dr Rivera');
    assert.equal(prov1.attended, 4);
    assert.equal(prov1.labourCost, 20000);
    assert.equal(prov1.commission, 4000);
    const treat = (await tenantContext.run(ctx, () => buildReportView('treatments', { clinicId: String(cid), range }))).tables[0].rows.find(r => r.treatment === 'Botox');
    assert.equal(treat.attended, 3);
    assert.equal(treat.productCost, 30000);
    const mkt = (await tenantContext.run(ctx, () => buildReportView('marketing', { clinicId: String(cid), range }))).tables[0].rows;
    assert.equal(mkt.find(r => r.source === 'Instagram').revenue, 35000);
    assert.equal(mkt.find(r => r.source === 'Unknown').leads, 1);
    const heat = await tenantContext.run(ctx, () => buildReportView('heatmap', { clinicId: String(cid), range }));
    assert.equal(heat.heatmap.bookings.flat().reduce((a, b) => a + b, 0), 5); // not cancelled / no-show; the future booking is outside the range
    await assert.rejects(() => tenantContext.run(ctx, () => buildReportView('clinics', { clinicId: String(cid), range })), /agency/);

    const health = await tenantContext.run(ctx, () => getDataHealth(String(cid)));
    const c = Object.fromEntries(health.checks.map(x => [x.key, x.count]));
    assert.equal(c.attended_without_payment, 3); // a2, p3's in-period visit, the unknown-treatment visit
    assert.equal(c.stale_appointments, 1);
    assert.equal(c.missing_lead_source, 2);
    assert.equal(c.missing_contact, 1);
    assert.equal(c.unmapped_treatment, 1);
    assert.equal(c.invoice_missing_provider, 1);
    assert.ok(health.score < 100 && health.score > 0);
    const q = await tenantContext.run(ctx, () => getCheckQueue(String(cid), 'attended_without_payment'));
    assert.ok(q.items.some(i => i.id === String(a2._id)));
    await assert.rejects(() => tenantContext.run(ctx, () => getCheckQueue(String(cid), 'nope')), /Unknown/);
  } finally {
    for (const m of [Appointment, Payment, Patient, Provider, Treatment, Invoice, Room, ClinicKpiGoal]) await m.collection.deleteMany({ clinicId: { $in: [cid, other._id] } });
    await Clinic.deleteMany({ _id: { $in: [cid, other._id] } });
    await cleanup();
  }
});
