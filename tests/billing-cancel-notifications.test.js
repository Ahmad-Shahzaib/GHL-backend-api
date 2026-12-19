const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const express = require('express');
const mongoose = require('mongoose');
const { connectTestDatabase } = require('./helpers/testDatabase');

function listen(app) {
  return new Promise(resolve => { const server = http.createServer(app).listen(0, () => resolve(server)); });
}
const call = async (server, token, method, path, body) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

test('owner can cancel a trial plan and sees it in billing status; notifications dedupe, batch and can be cleared', async () => {
  const cleanup = await connectTestDatabase('adgenix_billing_cancel_test');
  let server;
  try {
    const { Clinic, User, Notification, AuditEvent } = require('../dist/src/models');
    const { tenantContext } = require('../dist/src/tenancy');
    const { authService } = require('../dist/src/services/authService');
    const { notify } = require('../dist/src/services/notifications/notify');
    const billing = require('../dist/src/routes/billing.routes').default;
    const notifications = require('../dist/src/routes/notifications.routes').default;
    const { errorHandler } = require('../dist/src/middleware/errorHandler');

    const clinic = await Clinic.create({ name: 'Trial Clinic', slug: `trial-${Date.now()}`, timezone: 'UTC', currency: 'USD', plan: 'trial', subscriptionStatus: 'trialing', trialEndsAt: new Date(Date.now() + 5 * 86_400_000) });
    const owner = await User.create({ clinicId: clinic._id, email: 'owner@trial.test', role: 'owner', isActive: true, status: 'active', fullName: 'Olive Owner' });
    const desk = await User.create({ clinicId: clinic._id, email: 'desk@trial.test', role: 'front_desk', isActive: true, status: 'active', fullName: 'Desk' });
    const token = authService.generateToken({ id: String(owner._id), email: owner.email, role: 'owner', clinicId: String(clinic._id) });
    const deskToken = authService.generateToken({ id: String(desk._id), email: desk.email, role: 'front_desk', clinicId: String(clinic._id) });

    const app = express();
    app.use(express.json());
    app.use('/billing', billing);
    app.use('/notifications', require('../dist/src/middleware/auth').authenticate, notifications);
    app.use(errorHandler);
    server = await listen(app);

    // Status exposes the trial countdown and cancel state.
    const s1 = await call(server, token, 'GET', '/billing/status');
    assert.equal(s1.status, 200);
    assert.equal(s1.json.data.isTrialing, true);
    assert.ok(s1.json.data.trialDaysLeft >= 4 && s1.json.data.trialDaysLeft <= 5);
    assert.equal(s1.json.data.cancelAtPeriodEnd, false);

    // Only the owner may cancel; confirmation is required.
    assert.equal((await call(server, deskToken, 'POST', '/billing/cancel', { confirm: true })).status, 403);
    assert.equal((await call(server, token, 'POST', '/billing/cancel', {})).status, 400);

    // A trial (no Stripe subscription) ends immediately and is audited.
    const c = await call(server, token, 'POST', '/billing/cancel', { confirm: true });
    assert.equal(c.status, 200);
    assert.equal(c.json.data.immediate, true);
    const stored = await tenantContext.bypass(() => Clinic.findById(clinic._id).lean());
    assert.equal(stored.subscriptionStatus, 'canceled');
    assert.equal(await tenantContext.bypass(() => AuditEvent.countDocuments({ clinicId: clinic._id, action: 'billing.plan_canceled' })), 1);
    assert.equal((await call(server, token, 'POST', '/billing/cancel', { confirm: true })).status, 400, 'already cancelled');
    assert.equal((await call(server, token, 'POST', '/billing/resume', {})).status, 400, 'nothing to resume without a subscription');

    // Notifications: the same unread message is not created twice.
    const base = { clinicId: String(clinic._id), userIds: [String(owner._id)], kind: 'alert.demo', title: 'Same title', body: 'x' };
    assert.equal((await notify(base)).notified, 1);
    assert.equal((await notify(base)).notified, 0, 'duplicate within a day is skipped');
    assert.equal((await notify({ ...base, title: 'Another title' })).notified, 1);

    // Read items can be cleared in one go; a single one can be deleted; nobody else's can.
    const list = await call(server, token, 'GET', '/notifications?limit=10');
    assert.equal(list.json.data.items.length, 2);
    const first = list.json.data.items[0];
    assert.equal((await call(server, token, 'POST', `/notifications/${first.id}/read`)).status, 200);
    assert.equal((await call(server, deskToken, 'DELETE', `/notifications/${first.id}`)).status, 404, 'not theirs');
    assert.equal((await call(server, token, 'DELETE', '/notifications/read')).json.data.deleted, 1);
    assert.equal((await call(server, token, 'GET', '/notifications?limit=10')).json.data.items.length, 1);
    const left = (await call(server, token, 'GET', '/notifications?limit=10')).json.data.items[0];
    assert.equal((await call(server, token, 'DELETE', `/notifications/${left.id}`)).status, 200);
    assert.equal(await tenantContext.bypass(() => Notification.countDocuments({ userId: owner._id })), 0);
  } finally {
    if (server) server.close();
    await cleanup();
  }
});
