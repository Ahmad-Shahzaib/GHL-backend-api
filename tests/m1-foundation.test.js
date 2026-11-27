const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');

// ── 1.2 Two-factor ───────────────────────────────────────────────────────────────────────
test('TOTP matches the RFC 6238 SHA-1 test vector and rejects wrong codes', () => {
  const { hotp, verifyTotp } = require('../dist/src/services/twoFactorService');
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // ASCII "12345678901234567890"
  assert.equal(hotp(secret, Math.floor(59 / 30)), '287082');
  assert.equal(verifyTotp(secret, '287082', 59_000), Math.floor(59 / 30));
  assert.equal(verifyTotp(secret, '000000', 59_000), null);
  assert.equal(verifyTotp(secret, 'abcdef', 59_000), null);
  // one step of clock drift is tolerated, two are not
  assert.notEqual(verifyTotp(secret, '287082', 59_000 + 30_000), null);
  assert.equal(verifyTotp(secret, '287082', 59_000 + 90_000), null);
});

test('TOTP secrets are encrypted at rest and recovery codes are stored hashed', () => {
  const svc = require('../dist/src/services/twoFactorService');
  const secret = svc.generateSecret();
  const enc = svc.encryptSecret(secret);
  assert.ok(!enc.includes(secret));
  assert.equal(svc.decryptSecret(enc), secret);
  assert.throws(() => svc.decryptSecret(enc.replace(/.$/, c => (c === 'A' ? 'B' : 'A'))));
  const { plain, hashed } = svc.generateRecoveryCodes(8);
  assert.equal(plain.length, 8);
  assert.equal(new Set(plain).size, 8);
  assert.ok(plain.every((code, i) => hashed[i] === svc.sha256(code) && hashed[i] !== code));
});

// ── 1.3 Roles ────────────────────────────────────────────────────────────────────────────
test('agency admins and owners get every permission; clinic roles stay limited', () => {
  const { resolvePermissions, hasPermission } = require('../dist/src/utils/permissions');
  assert.deepEqual(resolvePermissions('agency_admin'), ['*']);
  assert.deepEqual(resolvePermissions('owner'), ['*']);
  assert.ok(!hasPermission(resolvePermissions('front_desk'), 'reports'));
  assert.ok(hasPermission(resolvePermissions('front_desk'), 'payments'));
  assert.deepEqual(resolvePermissions('provider', ['reports', 'not-a-permission']), ['reports']);
});

// ── 1.1 Location scoping ─────────────────────────────────────────────────────────────────
test('location scope filters reads, aggregates and defaults new records', async () => {
  const { Clinic, Room } = require('../dist/src/models');
  const { Location } = require('../dist/src/models/tenancy');
  const { tenantContext } = require('../dist/src/tenancy');
  const cleanup = await connectTestDatabase('adgenix_location_scope_test');
  const clinic = await Clinic.create({ name: 'Scope Clinic', slug: `scope-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const [main, branch] = await Location.create([
    { clinicId: clinic._id, name: 'Main', isDefault: true },
    { clinicId: clinic._id, name: 'Branch' },
  ]);
  const ctx = (extra = {}) => ({ clinicId: clinic._id.toString(), userId: new mongoose.Types.ObjectId().toString(), role: 'owner', defaultLocationId: main._id.toString(), ...extra });
  try {
    // No filter: record lands in the default location.
    await tenantContext.run(ctx(), async () => Room.create({ name: 'Default room' }));
    // Active filter: record lands in the chosen location.
    await tenantContext.run(ctx({ locationId: branch._id.toString() }), async () => Room.create({ name: 'Branch room' }));

    const all = await tenantContext.run(ctx(), async () => Room.find({}).sort({ name: 1 }).lean());
    const inMain = await tenantContext.run(ctx({ locationId: main._id.toString() }), async () => Room.find({}).lean());
    const inBranch = await tenantContext.run(ctx({ locationId: branch._id.toString() }), async () => Room.find({}).lean());
    assert.deepEqual(all.map(r => r.name), ['Branch room', 'Default room']);
    assert.deepEqual(inMain.map(r => r.name), ['Default room']);
    assert.deepEqual(inBranch.map(r => r.name), ['Branch room']);

    const counted = await tenantContext.run(ctx({ locationId: branch._id.toString() }), async () => Room.aggregate([{ $count: 'n' }]));
    assert.equal(counted[0].n, 1);
    assert.equal(await tenantContext.run(ctx({ locationId: branch._id.toString() }), async () => Room.countDocuments({})), 1);
  } finally {
    await Room.collection.deleteMany({ clinicId: clinic._id });
    await Location.collection.deleteMany({ clinicId: clinic._id });
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});

// ── 1.5 Costs, margin and ROI ────────────────────────────────────────────────────────────
test('treatment margin is derived from price and cost of goods', () => {
  const { withMargin, readCosts } = require('../dist/src/routes/treatments.routes');
  assert.deepEqual(
    (({ marginCents, marginPct }) => ({ marginCents, marginPct }))(withMargin({ price: 600, costOfGoodsCents: 21000 })),
    { marginCents: 39000, marginPct: 65 },
  );
  assert.equal(withMargin({ price: 0, costOfGoodsCents: 500 }).marginPct, 0);
  assert.deepEqual(readCosts({ cost_of_goods: '12.34', unitsUsed: '2' }), { costOfGoodsCents: 1234, unitsUsed: 2 });
  assert.throws(() => readCosts({ cost_of_goods: -1 }));
});

test('onboarding validation rejects bad rows and accepts a complete payload', () => {
  const { validateOnboardingData } = require('../dist/src/services/onboardingService');
  assert.throws(() => validateOnboardingData({ providers: [{ name: 'X', commissionPct: 150 }] }), /Commission/);
  assert.throws(() => validateOnboardingData({ treatments: [{ name: 'T', price: 10, durationMinutes: 0 }] }), /duration/i);
  assert.throws(() => validateOnboardingData({ hours: { mon: { open: '18:00', close: '08:00', closed: false } } }), /before closing/);
  assert.doesNotThrow(() => validateOnboardingData({
    hours: { mon: { open: '08:00', close: '18:00', closed: false } },
    providers: [{ name: 'Dr A', commissionPct: 20, hourlyCost: 80 }],
    treatments: [{ name: 'Peel', category: 'entry', price: 100, durationMinutes: 30, costOfGoods: 20 }],
    equipment: [{ name: 'Laser', purchaseCost: 5000, monthlyCost: 200 }],
    goals: { room_utilization: 80 },
  }));
});

test('equipment ROI nets revenue against running cost and splits shared machines', async () => {
  const { Clinic, Appointment } = require('../dist/src/models');
  const { Equipment } = require('../dist/src/models/Equipment');
  const { Treatment } = require('../dist/src/models/Treatment');
  const { tenantContext } = require('../dist/src/tenancy');
  const { getEquipmentRoi } = require('../dist/src/services/equipmentRoiService');
  const cleanup = await connectTestDatabase('adgenix_equipment_roi_test');
  const clinic = await Clinic.create({ name: 'ROI Clinic', slug: `roi-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = clinic._id.toString();
  const oid = () => new mongoose.Types.ObjectId();
  const ctx = { clinicId: cid, userId: oid().toString(), role: 'owner' };
  const start = new Date('2026-01-01T00:00:00Z');
  const end = new Date('2026-01-31T00:00:00Z'); // 30 days ≈ 0.9856 month
  try {
    await tenantContext.run(ctx, async () => {
      await Equipment.create({ clinicId: cid, name: 'Laser', purchaseCostCents: 1_000_000, monthlyCostCents: 100_000 });
      await Equipment.create({ clinicId: cid, name: 'Hydra', monthlyCostCents: 0 });
      const solo = await Treatment.create({ clinicId: cid, locationId: cid, name: 'Laser only', required_equipment: ['Laser'], price: 400 });
      const both = await Treatment.create({ clinicId: cid, locationId: cid, name: 'Combo', required_equipment: ['Laser', 'Hydra'], price: 200 });
      const base = { clinicId: cid, patientId: oid(), providerId: oid(), startsAt: new Date('2026-01-10T10:00:00Z'), endsAt: new Date('2026-01-10T11:00:00Z') };
      await Appointment.create({ ...base, treatmentId: solo._id, priceCents: 40_000, status: 'completed' });
      await Appointment.create({ ...base, treatmentId: both._id, priceCents: 20_000, status: 'completed' });
      await Appointment.create({ ...base, treatmentId: solo._id, priceCents: 99_999, status: 'cancelled' }); // must not count
    });
    const rows = await tenantContext.run(ctx, async () => getEquipmentRoi(cid, { start, end }));
    const laser = rows.find(r => r.name === 'Laser');
    const hydra = rows.find(r => r.name === 'Hydra');
    assert.equal(laser.revenueCents, 40_000 + 10_000); // solo + half of the combo
    assert.equal(hydra.revenueCents, 10_000); // other half of the combo; never double counted
    assert.equal(laser.appointments, 2);
    assert.equal(laser.runningCostCents, Math.round(100_000 * (30 / 30.4375)));
    assert.equal(laser.netCents, laser.revenueCents - laser.runningCostCents);
    assert.ok(laser.roiPct < 0 && laser.paybackMonths === null); // negative net → no payback
    assert.equal(hydra.roiPct, null); // nothing invested → ROI undefined, not infinity
  } finally {
    await Promise.all([Appointment, Equipment, Treatment].map(m => m.collection.deleteMany({ clinicId: clinic._id })));
    await Clinic.deleteMany({ _id: clinic._id });
    await cleanup();
  }
});
