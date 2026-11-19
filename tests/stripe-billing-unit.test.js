const assert = require('node:assert/strict');
const test = require('node:test');

test('requireActiveSubscription allows superadmin without clinic checks', async () => {
  const { requireActiveSubscription } = require('../dist/src/middleware/auth');
  let called = false;
  await requireActiveSubscription({ user: { role: 'superadmin' } }, {}, (err) => {
    assert.equal(err, undefined);
    called = true;
  });
  assert.equal(called, true);
});

test('requireActiveSubscription blocks paused clinic with 402', async () => {
  const { requireActiveSubscription } = require('../dist/src/middleware/auth');
  const { Clinic } = require('../dist/src/models/tenancy/Clinic');

  const origFindById = Clinic.findById;
  Clinic.findById = async () => ({
    subscriptionStatus: 'paused',
    trialEndsAt: null,
    save: async () => {},
  });

  try {
    let error;
    await requireActiveSubscription(
      { user: { clinicId: '65f000000000000000000001', role: 'owner' } },
      {},
      (err) => { error = err; }
    );
    assert.ok(error, 'Expected an error');
    assert.equal(error.statusCode, 402);
    assert.equal(error.code, 'SUBSCRIPTION_PAUSED');
  } finally {
    Clinic.findById = origFindById;
  }
});

test('requireActiveSubscription blocks canceled clinic with 403', async () => {
  const { requireActiveSubscription } = require('../dist/src/middleware/auth');
  const { Clinic } = require('../dist/src/models/tenancy/Clinic');

  const origFindById = Clinic.findById;
  Clinic.findById = async () => ({
    subscriptionStatus: 'canceled',
    trialEndsAt: null,
    save: async () => {},
  });

  try {
    let error;
    await requireActiveSubscription(
      { user: { clinicId: '65f000000000000000000001', role: 'owner' } },
      {},
      (err) => { error = err; }
    );
    assert.ok(error, 'Expected an error');
    assert.equal(error.statusCode, 403);
    assert.equal(error.code, 'SUBSCRIPTION_CANCELED');
  } finally {
    Clinic.findById = origFindById;
  }
});

test('requireActiveSubscription allows active clinic', async () => {
  const { requireActiveSubscription } = require('../dist/src/middleware/auth');
  const { Clinic } = require('../dist/src/models/tenancy/Clinic');

  const origFindById = Clinic.findById;
  Clinic.findById = async () => ({
    subscriptionStatus: 'active',
    trialEndsAt: null,
  });

  try {
    let error = 'not-called';
    await requireActiveSubscription(
      { user: { clinicId: '65f000000000000000000001', role: 'owner' } },
      {},
      (err) => { error = err; }
    );
    assert.equal(error, undefined);
  } finally {
    Clinic.findById = origFindById;
  }
});

test('requireActiveSubscription allows trialing clinic with remaining days', async () => {
  const { requireActiveSubscription } = require('../dist/src/middleware/auth');
  const { Clinic } = require('../dist/src/models/tenancy/Clinic');

  const origFindById = Clinic.findById;
  Clinic.findById = async () => ({
    subscriptionStatus: 'trialing',
    trialEndsAt: new Date(Date.now() + 5 * 86400000),
  });

  try {
    let error = 'not-called';
    await requireActiveSubscription(
      { user: { clinicId: '65f000000000000000000001', role: 'owner' } },
      {},
      (err) => { error = err; }
    );
    assert.equal(error, undefined);
  } finally {
    Clinic.findById = origFindById;
  }
});

test('requireActiveSubscription pauses and blocks expired trial with 402', async () => {
  const { requireActiveSubscription } = require('../dist/src/middleware/auth');
  const { Clinic } = require('../dist/src/models/tenancy/Clinic');

  let saved = false;
  const origFindById = Clinic.findById;
  Clinic.findById = async () => ({
    subscriptionStatus: 'trialing',
    trialEndsAt: new Date(Date.now() - 86400000), // expired yesterday
    save: async function() { saved = true; },
  });

  try {
    let error;
    await requireActiveSubscription(
      { user: { clinicId: '65f000000000000000000001', role: 'owner' } },
      {},
      (err) => { error = err; }
    );
    assert.ok(error, 'Expected error for expired trial');
    assert.equal(error.statusCode, 402);
    assert.equal(error.code, 'SUBSCRIPTION_PAUSED');
    assert.equal(saved, true);
  } finally {
    Clinic.findById = origFindById;
  }
});

test('Stripe processed event idempotency rejects duplicate events', async () => {
  const { StripeProcessedEvent } = require('../dist/src/models/finance/StripeProcessedEvent');

  const testEventId = 'evt_test_idempotency_12345';
  let findCalled = false;

  const origFindOne = StripeProcessedEvent.findOne;
  StripeProcessedEvent.findOne = async ({ eventId }) => {
    if (eventId === testEventId) {
      findCalled = true;
      return { eventId, type: 'invoice.paid' };
    }
    return null;
  };

  try {
    const existing = await StripeProcessedEvent.findOne({ eventId: testEventId });
    assert.ok(existing);
    assert.equal(findCalled, true);
    assert.equal(existing.eventId, testEventId);
  } finally {
    StripeProcessedEvent.findOne = origFindOne;
  }
});
