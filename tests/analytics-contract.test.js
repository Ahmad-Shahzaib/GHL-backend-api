const assert = require('node:assert/strict');
const test = require('node:test');

test('analytics date range rejects invalid and reversed dates', () => {
  const { getDateRange } = require('../dist/src/utils/dateRange');
  assert.throws(() => getDateRange({ query: { startDate: 'bad' } }), /valid ISO dates/);
  assert.throws(() => getDateRange({ query: { startDate: '2026-02-01', endDate: '2026-01-01' } }), /before or equal/);
});

test('analytics collections expose date, provider, and treatment indexes', () => {
  const { Appointment, Payment } = require('../dist/src/models');
  const appointmentIndexes = Appointment.schema.indexes().map(([fields]) => fields);
  const paymentIndexes = Payment.schema.indexes().map(([fields]) => fields);
  assert.ok(appointmentIndexes.some(index => index.clinicId === 1 && index.startsAt === 1));
  assert.ok(appointmentIndexes.some(index => index.clinicId === 1 && index.providerId === 1 && index.startsAt === 1));
  assert.ok(appointmentIndexes.some(index => index.clinicId === 1 && index.treatmentId === 1 && index.startsAt === 1));
  assert.ok(paymentIndexes.some(index => index.clinicId === 1 && index.paidAt === -1));
  assert.ok(paymentIndexes.some(index => index.clinicId === 1 && index.treatmentId === 1 && index.paidAt === -1));
});

test('dashboard keeps appointments and payments out of empty contact and opportunity stats', async t => {
  const { Appointment, Opportunity, Patient, Payment, Pipeline } = require('../dist/src/models');
  const { getDashboardStats } = require('../dist/src/services/analyticsService');

  t.mock.method(Appointment, 'countDocuments', async () => 5);
  t.mock.method(Appointment, 'find', () => ({ select: () => ({ lean: async () => [] }) })); // consult conversion lookup (no consults)
  t.mock.method(Patient, 'countDocuments', async () => 0);
  t.mock.method(Patient, 'aggregate', async () => []);
  t.mock.method(Opportunity, 'aggregate', async () => []);
  t.mock.method(Payment, 'aggregate', async () => [{ totalCents: 30000 }]);
  t.mock.method(Pipeline, 'find', () => ({ lean: async () => [] }));

  const stats = await getDashboardStats('665000000000000000000001', {
    start: new Date('2026-11-01T00:00:00Z'),
    end: new Date('2026-11-11T00:00:00Z'),
  });

  assert.equal(stats.totalAppointments, 5);
  assert.equal(stats.consultsAttended, 0);
  assert.equal(stats.consultConversionRate, null);
  assert.equal(stats.totalRevenue, 300);
  assert.equal(stats.avgDailyRevenue, 30);
  assert.equal(stats.totalContacts, 0);
  assert.equal(stats.totalOpportunities, 0);
  assert.equal(stats.contactConversion, 0);
  assert.equal(stats.totalPipelineValue, 0);
  assert.equal(stats.avgOpportunityValue, 0);
  assert.deepEqual(stats.recentContacts, []);
  assert.deepEqual(stats.pipelineSummary, []);
});
