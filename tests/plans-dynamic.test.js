const assert = require('node:assert/strict');
const test = require('node:test');
const { connectTestDatabase } = require('./helpers/testDatabase');

/** A tiny in-memory stand-in for the Stripe client: records every call so prices and add-on items can be asserted. */
function fakeStripe() {
  const calls = { products: [], prices: [], priceUpdates: [], subUpdates: [] };
  let n = 0;
  const subscription = { id: 'sub_1', metadata: {}, items: { data: [{ id: 'si_plan', quantity: 1, price: { id: 'price_old_plan', metadata: { adgenix_kind: 'plan' } } }] } };
  return {
    calls, subscription,
    products: { create: async p => { calls.products.push(p); return { id: `prod_${++n}` }; }, update: async () => ({}) },
    prices: {
      create: async p => { calls.prices.push(p); return { id: `price_${++n}`, ...p }; },
      update: async (id, p) => { calls.priceUpdates.push({ id, ...p }); return {}; },
    },
    subscriptions: {
      retrieve: async () => subscription,
      update: async (id, p) => { calls.subUpdates.push(p); return { id, ...p }; },
    },
  };
}

test('plans are stored, editable, validated and drive trial days, prices and limits', async () => {
  const cleanup = await connectTestDatabase('adgenix_plans_dynamic_test');
  try {
    const svc = require('../dist/src/services/billing/planService');
    const { planFor, PLANS, selfServePlans } = require('../dist/src/services/billing/plans');
    const { Clinic } = require('../dist/src/models');
    const { tenantContext } = require('../dist/src/tenancy');

    await svc.seedDefaultPlans();
    await svc.loadPlans();
    assert.ok(PLANS.basic && PLANS.trial, 'default plans seeded');
    await svc.seedDefaultPlans();
    assert.equal((await svc.listPlansAdmin()).length, Object.keys(PLANS).length, 'seeding twice does not duplicate');

    // An admin creates a $50 plan with a 14-day trial and limits.
    const created = await svc.createPlan({ key: 'Boutique', name: 'Boutique', monthlyCents: 5000, trialDays: 14, includedLocations: 1, extraLocationCents: 1500, limits: { locations: 2, users: 4, aiQuestions: 20 }, features: ['Patients', 'Reports'] });
    assert.equal(created.plan.key, 'boutique', 'keys are lower-cased');
    assert.equal(created.stripeError, null, 'no Stripe configured: save still succeeds');
    assert.equal(planFor('boutique').monthlyCents, 5000);
    assert.equal(planFor('boutique').trialDays, 14);
    assert.ok(selfServePlans().some(p => p.key === 'boutique'));
    assert.ok(svc.publicPlans().every(p => !('stripePriceId' in p)), 'no Stripe ids sent to browsers');

    // Editing takes effect at once, including limits.
    await svc.updatePlan('boutique', { monthlyCents: 6000, trialDays: 0, limits: { users: 9 } });
    assert.equal(planFor('boutique').monthlyCents, 6000);
    assert.equal(planFor('boutique').trialDays, 0);
    assert.equal(planFor('boutique').limits.users, 9);
    assert.equal(planFor('boutique').limits.locations, 2, 'partial update keeps other limits');

    // Validation and reserved keys.
    await assert.rejects(() => svc.createPlan({ key: 'boutique', name: 'Dup', monthlyCents: 1 }), /already exists/);
    await assert.rejects(() => svc.createPlan({ key: 'trial', name: 'x', monthlyCents: 1 }), /reserved/);
    await assert.rejects(() => svc.createPlan({ key: 'bad key!', name: 'x', monthlyCents: 1 }), /Plan key/);
    await assert.rejects(() => svc.createPlan({ key: 'neg', name: 'x', monthlyCents: -5 }), /monthlyCents/);

    // Inactive or hidden plans cannot be chosen; unknown ones neither.
    svc.assertChoosablePlan('boutique');
    await svc.updatePlan('boutique', { active: false });
    assert.throws(() => svc.assertChoosablePlan('boutique'), /not available/);
    assert.throws(() => svc.assertChoosablePlan('trial'), /not available/);
    assert.throws(() => svc.assertChoosablePlan('nope'), /not available/);
    assert.ok(!selfServePlans().some(p => p.key === 'boutique'));
    assert.equal(planFor('boutique').key, 'boutique', 'clinics already on an inactive plan keep its limits');

    // A plan in use cannot be deleted; an unused one can; the trial plan never.
    await tenantContext.bypass(() => Clinic.create({ name: 'On Boutique', slug: `b-${Date.now()}`, timezone: 'UTC', currency: 'USD', plan: 'boutique', subscriptionStatus: 'active' }));
    await assert.rejects(() => svc.deletePlan('boutique'), /clinic\(s\) are on this plan/);
    await svc.createPlan({ key: 'temp', name: 'Temp', monthlyCents: 100 });
    assert.deepEqual(await svc.deletePlan('temp'), { deleted: true });
    assert.equal(PLANS.temp, undefined);
    await assert.rejects(() => svc.deletePlan('trial'), /cannot be deleted/);
    const trialEdit = await svc.updatePlan('trial', { trialDays: 30, monthlyCents: 999, selfServe: true });
    assert.equal(trialEdit.plan.trialDays, 30);
    assert.equal(trialEdit.plan.monthlyCents, 0, 'trial plan stays free and hidden');
    assert.equal(trialEdit.plan.selfServe, false);
  } finally { await cleanup(); }
});

test('Stripe prices are created from the plan and only re-created when the amount changes', async () => {
  const { paymentService } = require('../dist/src/services/paymentService');
  const stripe = fakeStripe();
  paymentService.ensureStripe = () => stripe;
  const plan = { key: 'boutique', name: 'Boutique', description: 'x', monthlyCents: 5000, extraLocationCents: 1500, stripe: {} };

  const first = await paymentService.ensurePlanPrices(plan);
  assert.equal(stripe.calls.products.length, 1);
  assert.equal(stripe.calls.products[0].name, 'Boutique');
  const planPrice = stripe.calls.prices.find(p => p.metadata.adgenix_kind === 'plan');
  assert.equal(planPrice.unit_amount, 5000, 'checkout will show $50.00');
  assert.deepEqual(planPrice.recurring, { interval: 'month' });
  const addOn = stripe.calls.prices.find(p => p.metadata.adgenix_kind === 'extra_location');
  assert.equal(addOn.unit_amount, 1500);

  const again = await paymentService.ensurePlanPrices({ ...plan, stripe: first });
  assert.equal(stripe.calls.prices.length, 2, 'same amounts: nothing new created');
  assert.equal(again.priceId, first.priceId);

  const changed = await paymentService.ensurePlanPrices({ ...plan, monthlyCents: 7500, stripe: first });
  assert.notEqual(changed.priceId, first.priceId);
  assert.equal(changed.priceCents, 7500);
  assert.deepEqual(stripe.calls.priceUpdates.find(u => u.id === first.priceId), { id: first.priceId, active: false }, 'old price archived');
  assert.equal(changed.extraPriceId, first.extraPriceId, 'add-on untouched when only the plan price changed');

  const noExtra = await paymentService.ensurePlanPrices({ ...plan, extraLocationCents: 0, stripe: changed });
  assert.equal(noExtra.extraPriceId, null);
});

test('extra-location add-on is added, resized, swapped when the plan changes, and removed', async () => {
  const { paymentService } = require('../dist/src/services/paymentService');
  const stripe = fakeStripe();
  paymentService.ensureStripe = () => stripe;

  await paymentService.syncExtraLocations('sub_1', 'price_addon_a', 2);
  assert.deepEqual(stripe.calls.subUpdates.at(-1).items, [{ price: 'price_addon_a', quantity: 2 }]);

  stripe.subscription.items.data.push({ id: 'si_addon', quantity: 2, price: { id: 'price_addon_a', metadata: { adgenix_kind: 'extra_location' } } });
  const before = stripe.calls.subUpdates.length;
  await paymentService.syncExtraLocations('sub_1', 'price_addon_a', 2);
  assert.equal(stripe.calls.subUpdates.length, before, 'same price and quantity: no call');

  await paymentService.syncExtraLocations('sub_1', 'price_addon_a', 3);
  assert.deepEqual(stripe.calls.subUpdates.at(-1).items, [{ id: 'si_addon', quantity: 3 }]);

  await paymentService.syncExtraLocations('sub_1', 'price_addon_b', 3);
  assert.deepEqual(stripe.calls.subUpdates.at(-1).items, [{ id: 'si_addon', deleted: true }, { price: 'price_addon_b', quantity: 3 }], 'new plan has a different add-on price');

  await paymentService.syncExtraLocations('sub_1', null, 3);
  assert.deepEqual(stripe.calls.subUpdates.at(-1).items, [{ id: 'si_addon', deleted: true }], 'plan without a per-location fee removes the add-on');

  await paymentService.changeSubscriptionPlan('sub_1', 'boutique', 'price_new_plan', 'key-1');
  const swap = stripe.calls.subUpdates.at(-1);
  assert.deepEqual(swap.items, [{ id: 'si_plan', price: 'price_new_plan', quantity: 1 }], 'the plan item, not the add-on, is swapped');
  assert.equal(swap.metadata.plan, 'boutique');
});

test('checkout starts the trial the plan defines (and none when it is 0)', async () => {
  const { paymentService } = require('../dist/src/services/paymentService');
  const sessions = [];
  paymentService.ensureStripe = () => ({ checkout: { sessions: { create: async p => { sessions.push(p); return { id: 'cs_1', url: 'https://x' }; } } } });
  const base = { customerId: 'cus_1', userId: 'u1', clinicId: 'c1', plan: 'boutique', priceId: 'price_1' };
  await paymentService.createCheckoutSession({ ...base, trialDays: 14 });
  assert.equal(sessions[0].subscription_data.trial_period_days, 14);
  assert.deepEqual(sessions[0].line_items, [{ price: 'price_1', quantity: 1 }]);
  assert.equal(sessions[0].subscription_data.metadata.plan, 'boutique');
  await paymentService.createCheckoutSession({ ...base, trialDays: 0, extraPriceId: 'price_add', extraLocations: 2 });
  assert.equal('trial_period_days' in sessions[1].subscription_data, false, 'no trial when the plan has 0 days');
  assert.deepEqual(sessions[1].line_items, [{ price: 'price_1', quantity: 1 }, { price: 'price_add', quantity: 2 }]);
});
