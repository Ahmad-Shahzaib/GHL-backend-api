const assert = require('node:assert/strict');
const test = require('node:test');

const perms = () => require('../dist/src/utils/permissions');
const { requirePermission } = require('../dist/src/middleware/auth');
const { redactFields, requirePaymentRemoval, stripKeys } = require('../dist/src/middleware/redaction');

/** Run a middleware against a fake request and report what it did. */
function run(middleware, { role, method = 'GET', custom, body } = {}) {
  const { resolvePermissions } = perms();
  const req = { method, body, user: { role, permissions: resolvePermissions(role, custom) } };
  let outcome = 'blocked';
  let error;
  middleware(req, {}, err => { if (err) error = err; else outcome = 'allowed'; });
  return { outcome: error ? 'blocked' : outcome, status: error?.statusCode, message: error?.message };
}
const allowed = (...args) => run(...args).outcome === 'allowed';

test('role defaults: view-only forms never grant writes, full grants both', () => {
  const { resolvePermissions, hasView, hasPermission } = perms();
  const viewer = resolvePermissions('viewer');
  assert.ok(viewer.includes('reports:view') && !viewer.includes('reports'));
  assert.ok(hasView(viewer, 'reports') && !hasPermission(viewer, 'reports'));
  assert.ok(!hasView(viewer, 'settings') && !hasView(viewer, 'staff'));
  const manager = resolvePermissions('manager');
  assert.ok(hasView(manager, 'reports') && hasPermission(manager, 'reports'));
});

test('a custom list normalises: full access beats view-only and unknown values are dropped', () => {
  const { resolvePermissions } = perms();
  assert.deepEqual(resolvePermissions('staff', ['reports', 'reports:view', 'bogus', 'patients:view']).sort(), ['patients:view', 'reports']);
});

test('requirePermission: viewer can read but not change', () => {
  const mw = requirePermission('patients', ['scheduling']);
  assert.ok(allowed(mw, { role: 'viewer', method: 'GET' }));
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const r = run(mw, { role: 'viewer', method });
    assert.equal(r.outcome, 'blocked', method);
    assert.equal(r.status, 403);
    assert.match(r.message, /view-only/);
  }
});

test('requirePermission: front desk works the desk but is locked out of reports and settings', () => {
  assert.ok(allowed(requirePermission('scheduling', []), { role: 'front_desk', method: 'POST' }));
  assert.ok(allowed(requirePermission('patients', []), { role: 'front_desk', method: 'PUT' }));
  assert.ok(allowed(requirePermission('payments', []), { role: 'front_desk', method: 'POST' }));
  for (const module of ['reports', 'analytics', 'alerts', 'staff', 'treatments']) {
    assert.ok(!allowed(requirePermission(module, []), { role: 'front_desk', method: 'GET' }), module);
  }
  assert.ok(!allowed(requirePermission('settings', []), { role: 'front_desk', method: 'PUT' }));
});

test('requirePermission: readAlso lets scheduling read treatments but never write them', () => {
  const mw = requirePermission('treatments', ['scheduling']);
  assert.ok(allowed(mw, { role: 'front_desk', method: 'GET' }));
  assert.ok(!allowed(mw, { role: 'front_desk', method: 'POST' }));
});

test('requirePermission: owners and agency admins pass everything; custom view-only override applies', () => {
  const mw = requirePermission('staff', []);
  assert.ok(allowed(mw, { role: 'owner', method: 'DELETE' }));
  assert.ok(allowed(mw, { role: 'agency_admin', method: 'POST' }));
  const reports = requirePermission('reports', []);
  assert.ok(allowed(reports, { role: 'provider', method: 'GET', custom: ['reports:view'] }));
  assert.ok(!allowed(reports, { role: 'provider', method: 'POST', custom: ['reports:view'] }));
  assert.ok(!allowed(reports, { role: 'provider', method: 'GET' })); // provider default has no reports
});

test('deleting or refunding a payment needs payments.delete (front desk lacks it, manager has it)', () => {
  assert.ok(!allowed(requirePaymentRemoval, { role: 'front_desk', method: 'DELETE' }));
  assert.ok(!allowed(requirePaymentRemoval, { role: 'front_desk', method: 'PUT', body: { status: 'refunded' } }));
  assert.ok(allowed(requirePaymentRemoval, { role: 'front_desk', method: 'POST', body: { amount: 10 } }));
  assert.ok(allowed(requirePaymentRemoval, { role: 'front_desk', method: 'PUT', body: { amount: 12 } }));
  assert.ok(allowed(requirePaymentRemoval, { role: 'manager', method: 'DELETE' }));
  assert.ok(allowed(requirePaymentRemoval, { role: 'owner', method: 'PUT', body: { status: 'refunded' } }));
  // granting the action to a front desk user individually works
  assert.ok(allowed(requirePaymentRemoval, { role: 'front_desk', method: 'DELETE', custom: ['payments', 'payments.delete'] }));
});

test('cost fields are removed for users who cannot see costs, kept for those who can', () => {
  const body = { success: true, data: [{ name: 'Botox', price: 300, costOfGoodsCents: 5000, nested: { marginPct: 40, keep: 1 } }] };
  const call = role => {
    const { resolvePermissions } = perms();
    let sent;
    const res = { json: b => { sent = b; return res; } };
    redactFields(['costOfGoodsCents', 'marginPct'], ['treatments', 'analytics'])({ user: { role, permissions: resolvePermissions(role) } }, res, () => {});
    res.json(body);
    return sent;
  };
  const frontDesk = call('front_desk');
  assert.equal(frontDesk.data[0].price, 300);
  assert.equal(frontDesk.data[0].costOfGoodsCents, undefined);
  assert.deepEqual(frontDesk.data[0].nested, { keep: 1 });
  assert.equal(call('manager').data[0].costOfGoodsCents, 5000); // full access
  assert.equal(call('viewer').data[0].costOfGoodsCents, 5000); // view access to treatments
  assert.equal(call('owner').data[0].nested.marginPct, 40);
  assert.deepEqual(stripKeys([{ a: 1, b: new Date(0) }], new Set(['a'])), [{ b: new Date(0) }]);
});
