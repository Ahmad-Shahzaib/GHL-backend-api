const assert = require('node:assert/strict');
const test = require('node:test');

test('tenant context keeps concurrent clinic identities separate', async () => {
  const { tenantContext } = require('../dist/src/tenancy');
  const values = await Promise.all([
    tenantContext.run({ clinicId: '000000000000000000000001', userId: 'a', role: 'owner' }, async () => {
      await new Promise(resolve => setImmediate(resolve));
      return tenantContext.get().clinicId;
    }),
    tenantContext.run({ clinicId: '000000000000000000000002', userId: 'b', role: 'staff' }, async () => {
      await new Promise(resolve => setImmediate(resolve));
      return tenantContext.get().clinicId;
    }),
  ]);
  assert.deepEqual(values, ['000000000000000000000001', '000000000000000000000002']);
});

test('staff is rejected by owner-only middleware', () => {
  const { requireRole } = require('../dist/src/middleware/auth');
  const middleware = requireRole('owner');
  let error;
  middleware({ user: { role: 'staff' } }, {}, value => { error = value; });
  assert.equal(error.statusCode, 403);
});

test('owner passes owner-only middleware', () => {
  const { requireRole } = require('../dist/src/middleware/auth');
  const middleware = requireRole('owner');
  let error = 'not-called';
  middleware({ user: { role: 'owner' } }, {}, value => { error = value; });
  assert.equal(error, undefined);
});

test('all standalone tenant models expose a clinicId index', () => {
  const models = require('../dist/src/models');
  const tenantModels = ['Provider','Patient','Room','Appointment','Payment','Opportunity','Pipeline','Workflow','Report','Subscription','Integration','IntegrationMapping','AuditEvent'];
  for (const name of tenantModels) {
    const hasTenantIndex = models[name].schema.indexes().some(([fields]) => Object.prototype.hasOwnProperty.call(fields, 'clinicId'));
    assert.equal(hasTenantIndex, true, `${name} must have a clinicId index`);
  }
});
