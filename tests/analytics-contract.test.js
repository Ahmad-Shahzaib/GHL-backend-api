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
