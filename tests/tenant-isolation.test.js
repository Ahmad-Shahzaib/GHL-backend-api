const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');

test('tenant plugin isolates reads and writes between two clinics', async () => {
  const { Clinic, Patient } = require('../dist/src/models');
  const { tenantContext } = require('../dist/src/tenancy');
  const cleanupDatabase = await connectTestDatabase('adgenix_tenant_isolation_test');
  const marker = `tenant-test-${Date.now()}`;
  const [clinicA, clinicB] = await Clinic.create([
    { name: 'Clinic A', slug: `${marker}-a`, timezone: 'UTC', currency: 'USD' },
    { name: 'Clinic B', slug: `${marker}-b`, timezone: 'UTC', currency: 'USD' },
  ]);
  try {
    await tenantContext.run({ clinicId: clinicA._id.toString(), userId: new mongoose.Types.ObjectId().toString(), role: 'owner' }, () => Patient.create({ firstName: 'Only', lastName: 'A', email: `${marker}-a@test.local` }));
    await tenantContext.run({ clinicId: clinicB._id.toString(), userId: new mongoose.Types.ObjectId().toString(), role: 'owner' }, () => Patient.create({ firstName: 'Only', lastName: 'B', email: `${marker}-b@test.local` }));
    const seenByA = await tenantContext.run({ clinicId: clinicA._id.toString(), userId: new mongoose.Types.ObjectId().toString(), role: 'owner' }, async () => Patient.find({ email: new RegExp(marker) }).lean().exec());
    const seenByB = await tenantContext.run({ clinicId: clinicB._id.toString(), userId: new mongoose.Types.ObjectId().toString(), role: 'owner' }, async () => Patient.find({ email: new RegExp(marker) }).lean().exec());
    assert.deepEqual(seenByA.map(x => x.lastName), ['A']);
    assert.deepEqual(seenByB.map(x => x.lastName), ['B']);
    const aggregatedByA = await tenantContext.run(
      { clinicId: clinicA._id.toString(), userId: new mongoose.Types.ObjectId().toString(), role: 'owner' },
      async () => Patient.aggregate([{ $match: { email: new RegExp(marker) } }, { $project: { lastName: 1 } }]),
    );
    assert.deepEqual(aggregatedByA.map(x => x.lastName), ['A']);
  } finally {
    await Patient.deleteMany({ clinicId: { $in: [clinicA._id, clinicB._id] } });
    await Clinic.deleteMany({ _id: { $in: [clinicA._id, clinicB._id] } });
    await cleanupDatabase();
  }
});

test('every registered tenant model filters clinic B records from clinic A', async () => {
  require('../dist/src/models');
  const { Clinic } = require('../dist/src/models');
  const { tenantContext } = require('../dist/src/tenancy');
  const cleanupDatabase = await connectTestDatabase('adgenix_all_models_isolation_test');
  const marker = `all-models-${Date.now()}`;
  const [clinicA, clinicB] = await Clinic.create([
    { name: 'All Models A', slug: `${marker}-a`, timezone: 'UTC', currency: 'USD' },
    { name: 'All Models B', slug: `${marker}-b`, timezone: 'UTC', currency: 'USD' },
  ]);
  try {
    const tenantModels = mongoose.modelNames()
      .map(name => mongoose.model(name))
      .filter(model => model.schema.path('clinicId'));
    assert.ok(tenantModels.length >= 10, 'expected the tenant model registry to be loaded');
    for (const model of tenantModels) {
      // This test only checks clinic scoping, so bare documents are inserted. Wait for background index builds and drop the
      // indexes first: a unique index on other fields (e.g. provider overrides) would otherwise reject the second bare document
      // depending on whether the build had finished yet.
      await model.init().catch(() => undefined);
      await model.collection.dropIndexes().catch(() => undefined);
      const idA = new mongoose.Types.ObjectId();
      const idB = new mongoose.Types.ObjectId();
      await model.collection.insertMany([
        { _id: idA, clinicId: clinicA._id, qaMarker: marker },
        { _id: idB, clinicId: clinicB._id, qaMarker: marker },
      ]);
      const visible = await tenantContext.run(
        { clinicId: clinicA._id.toString(), userId: new mongoose.Types.ObjectId().toString(), role: 'owner' },
        async () => model.find({ _id: { $in: [idA, idB] } }).select('_id clinicId').lean().exec(),
      );
      assert.deepEqual(visible.map(row => row._id.toString()), [idA.toString()], `${model.modelName} leaked another clinic`);
      await model.collection.deleteMany({ _id: { $in: [idA, idB] } });
    }
  } finally {
    await cleanupDatabase();
  }
});

