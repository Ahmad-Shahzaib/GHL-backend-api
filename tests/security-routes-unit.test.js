const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const source = relativePath => fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');

test('legacy GHL authentication and token routes are not exposed', () => {
  const authRoutes = source('src/routes/auth.routes.ts');
  const routeIndex = source('src/routes/index.ts');
  assert.doesNotMatch(authRoutes, /generate-location-token|auth\/ghl|auto-login/);
  assert.doesNotMatch(routeIndex, /connectors\/ghl|ghlConnectorRoutes|webhookRoutes/);
});

test('billing router applies authentication and owner-role guards globally', () => {
  const billingRoutes = source('src/routes/billing.routes.ts');
  assert.match(billingRoutes, /router\.use\(authenticate, requireRole\('owner', 'superadmin'\)\)/);
});

test('rate limiters are active middleware rather than no-op debug handlers', () => {
  const security = source('src/middleware/security.ts');
  assert.match(security, /export const rateLimiter = rateLimit\(/);
  assert.match(security, /export const authRateLimiter = rateLimit\(/);
  assert.match(security, /export const workflowRateLimiter = rateLimit\(/);
  assert.doesNotMatch(security, /Rate limiting disabled/);
});
