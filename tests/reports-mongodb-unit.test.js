const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Appointment, Opportunity, Payment, Room } = require('../dist/src/models');
const { getReportsData } = require('../dist/src/services/reportsService');

test('reports use clinic-scoped MongoDB data and keep pipeline value out of revenue', async t => {
  const clinicId = '665000000000000000000001';
  const roomId = '665000000000000000000002';
  const start = new Date('2026-11-01T00:00:00Z');
  const end = new Date('2026-11-03T00:00:00Z');

  function checkDates(match, field) {
    assert.equal(String(match.clinicId), clinicId);
    assert.deepEqual(match[field], { $gte: start, $lte: end });
  }

  t.mock.method(Appointment, 'aggregate', ([{ $match }, { $group }]) => {
    checkDates($match, 'startsAt');
    assert.equal($match.deletedAt, null);
    if ($group._id === null) return [{ total: 7, completed: 5, cancelled: 1, completedHours: 4 }];
    return [{ _id: { roomId, hour: 10 }, booked: 2, revenueCents: 12000 }];
  });
  t.mock.method(Payment, 'aggregate', ([{ $match }]) => {
    checkDates($match, 'paidAt');
    assert.equal($match.status, 'succeeded');
    return [{ cents: 12025 }];
  });
  t.mock.method(Opportunity, 'aggregate', ([{ $match }]) => {
    checkDates($match, 'openedAt');
    return [{ cents: 50000 }];
  });
  t.mock.method(Room, 'find', filter => {
    assert.equal(String(filter.clinicId), clinicId);
    assert.equal(filter.status, 'active');
    return { lean: async () => [{ _id: roomId, name: 'Treatment room' }] };
  });

  const report = await getReportsData(clinicId, { start, end });
  assert.equal(report.totalRevenue, 120.25);
  assert.equal(report.totalOpportunityValue, 500);
  assert.equal(report.totalAppointments, 7);
  assert.equal(report.completedAppointments, 5);
  assert.equal(report.cancelledAppointments, 1);
  assert.equal(report.avgRevenuePerHour, 30);
  assert.equal(report.avgUtilization, 8);
  assert.equal(report.primeHourUtilization, 13);
  assert.equal(report.dateRange.startDate, start.toISOString());
});

test('empty clinic reports do not invent rooms, revenue, or projections', async t => {
  for (const model of [Appointment, Payment, Opportunity]) {
    t.mock.method(model, 'aggregate', async () => []);
  }
  t.mock.method(Room, 'find', () => ({ lean: async () => [] }));
  const report = await getReportsData('665000000000000000000001', {
    start: new Date('2026-11-01T00:00:00Z'),
    end: new Date('2026-11-02T00:00:00Z'),
  });
  assert.equal(report.totalRevenue, 0);
  assert.equal(report.idleTimePercentage, 0);
  assert.equal(report.projections.totalUpside, 0);
  assert.equal(report.successMetrics[0].current, 'No active rooms');
});
