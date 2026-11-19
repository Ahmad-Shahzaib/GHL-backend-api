const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable } = require('node:stream');
const mongoose = require('mongoose');
const { performance } = require('node:perf_hooks');
const { connectTestDatabase } = require('./helpers/testDatabase');

test('CSV imports good rows, reports bad rows, and is idempotent', async () => {
  const { Clinic, Patient } = require('../dist/src/models'); const { importCsv } = require('../dist/src/services/csvImport/importService'); const { tenantContext } = require('../dist/src/tenancy');
  const cleanupDatabase = await connectTestDatabase('adgenix_csv_import_test'); const clinic = await Clinic.create({ name: 'CSV Test', slug: `csv-test-${Date.now()}`, timezone: 'UTC', currency: 'USD' }); const context = { clinicId: clinic._id.toString(), userId: new mongoose.Types.ObjectId().toString(), role: 'owner' };
  try { const csv = 'external_id,first_name,last_name,email,phone,status,source\np1,Jane,Doe,jane@test.local,,active,csv\np2,Bad,Row,,,invalid,csv\n'; const first = await tenantContext.run(context, () => importCsv('patients', context.clinicId, Readable.from(csv))); assert.equal(first.imported, 1); assert.equal(first.skipped, 1); assert.match(first.failures[0].reason, /status must be one of/); const second = await tenantContext.run(context, () => importCsv('patients', context.clinicId, Readable.from(csv))); assert.equal(second.imported, 0); assert.equal(second.skipped, 2); }
  finally { await Patient.deleteMany({ clinicId: clinic._id }); await Clinic.deleteOne({ _id: clinic._id }); await cleanupDatabase(); }
});

test('CSV import processes 5,000 patients in bounded batches and remains idempotent', async () => {
  const { Clinic, Patient } = require('../dist/src/models');
  const { importCsv } = require('../dist/src/services/csvImport/importService');
  const { tenantContext } = require('../dist/src/tenancy');
  const cleanupDatabase = await connectTestDatabase('adgenix_csv_performance_test');
  const clinic = await Clinic.create({ name: 'CSV Performance', slug: `csv-performance-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const context = { clinicId: clinic._id.toString(), userId: new mongoose.Types.ObjectId().toString(), role: 'owner' };
  const header = 'external_id,first_name,last_name,email,phone,status,source\n';
  const rows = Array.from({ length: 5000 }, (_, index) => `perf-${index},Patient,${index},patient-${index}@example.test,,active,csv`).join('\n');
  const csv = `${header}${rows}\n`;
  try {
    const startedAt = performance.now();
    const first = await tenantContext.run(context, () => importCsv('patients', context.clinicId, Readable.from(csv)));
    const durationMs = performance.now() - startedAt;
    assert.equal(first.rowsProcessed, 5000);
    assert.equal(first.imported, 5000);
    assert.equal(first.skipped, 0);
    assert.equal(await tenantContext.run(context, () => Patient.countDocuments({})), 5000);
    assert.ok(durationMs < 120000, `5,000-row import took ${Math.round(durationMs)}ms`);
    const second = await tenantContext.run(context, () => importCsv('patients', context.clinicId, Readable.from(csv)));
    assert.equal(second.imported, 0);
    assert.equal(second.skipped, 5000);
  } finally {
    await cleanupDatabase();
  }
});
