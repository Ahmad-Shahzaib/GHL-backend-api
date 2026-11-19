const assert = require('node:assert/strict');
const test = require('node:test');

test('non-superadmin is rejected by requireSuperAdmin middleware with 403', () => {
  const { requireSuperAdmin } = require('../dist/src/middleware/auth');
  
  // Test owner role
  let errorOwner;
  requireSuperAdmin({ user: { role: 'owner' } }, {}, (err) => { errorOwner = err; });
  assert.equal(errorOwner.statusCode, 403);
  assert.equal(errorOwner.message, 'Access denied: Super admin only');

  // Test staff role
  let errorStaff;
  requireSuperAdmin({ user: { role: 'staff' } }, {}, (err) => { errorStaff = err; });
  assert.equal(errorStaff.statusCode, 403);
  assert.equal(errorStaff.message, 'Access denied: Super admin only');

  // Test undefined user
  let errorNoUser;
  requireSuperAdmin({}, {}, (err) => { errorNoUser = err; });
  assert.equal(errorNoUser.statusCode, 403);
});

test('superadmin passes requireSuperAdmin middleware', () => {
  const { requireSuperAdmin } = require('../dist/src/middleware/auth');
  let error = 'not-called';
  requireSuperAdmin({ user: { role: 'superadmin' } }, {}, (err) => { error = err; });
  assert.equal(error, undefined);
});

test('requireRole supports superadmin', () => {
  const { requireRole } = require('../dist/src/middleware/auth');
  const middleware = requireRole('owner', 'superadmin');

  let errorSuperadmin = 'not-called';
  middleware({ user: { role: 'superadmin' } }, {}, (err) => { errorSuperadmin = err; });
  assert.equal(errorSuperadmin, undefined);

  let errorOwner = 'not-called';
  middleware({ user: { role: 'owner' } }, {}, (err) => { errorOwner = err; });
  assert.equal(errorOwner, undefined);

  let errorStaff;
  middleware({ user: { role: 'staff' } }, {}, (err) => { errorStaff = err; });
  assert.equal(errorStaff.statusCode, 403);
});
