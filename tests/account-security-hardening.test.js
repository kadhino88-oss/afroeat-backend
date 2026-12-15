'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const User = require('../models/User');
const { updateMe, getDrivers } = require('../controllers/userController');
const { normalizePath, redactTelemetry } = require('../utils/errorTracker');

const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test('email change requires fresh password proof; existing profile edits do not', async (t) => {
  const data = { _id: 'user-example', name: 'Fixture', email: 'old@example.invalid' };
  t.mock.method(User, 'findById', () => ({
    select: async (projection) => projection === '+password'
      ? { matchPassword: async (value) => value === 'valid-test-password' } : data,
  }));
  t.mock.method(User, 'findOne', async () => null);
  const write = t.mock.method(User, 'findByIdAndUpdate', (_id, updates) => ({
    select: async () => ({ ...data, ...updates }),
  }));
  const user = { id: data._id };
  for (const currentPassword of [undefined, 'wrong-test-password']) {
    const res = response();
    await updateMe({ user, body: { email: 'new@example.invalid', currentPassword } }, res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'EMAIL_REAUTH_REQUIRED');
  }
  assert.equal(write.mock.callCount(), 0);

  const ordinary = response();
  await updateMe({ user, body: { address: 'Test street', email: data.email } }, ordinary);
  assert.equal(ordinary.statusCode, 200);
  assert.equal(write.mock.calls[0].arguments[1].email, undefined);

  const verified = response();
  await updateMe({ user, body: { email: 'new@example.invalid', currentPassword: 'valid-test-password' } }, verified);
  assert.equal(verified.statusCode, 200);
  const updates = write.mock.calls[1].arguments[1];
  assert.equal(updates.email, 'new@example.invalid');
  assert.equal(updates.passwordResetTokenHash, '');
  assert.equal(updates.passwordResetExpires, null);
  assert.equal(updates.currentPassword, undefined);
});

test('restaurant assignment directory omits and does not search courier contacts', async (t) => {
  const rows = [{ _id: 'courier-fixture', name: 'Courier', email: 'courier@example.invalid', phone: '123456789' }];
  const find = t.mock.method(User, 'find', () => ({
    select(fields) { this.projection = fields; return this; },
    sort() { return this; }, skip() { return this; }, limit() { return rows; },
  }));
  t.mock.method(User, 'countDocuments', async () => 1);
  const res = response();
  await getDrivers({ user: { role: 'restaurant' }, query: { search: 'Courier', status: 'all' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.drivers, [{ _id: 'courier-fixture', id: 'courier-fixture', name: 'Courier' }]);
  assert.deepEqual(find.mock.calls[0].arguments[0].$or.map(Object.keys).flat(), ['name']);
  assert.equal(find.mock.calls[0].arguments[0].isIdentityVerified, true);
  const admin = response();
  await getDrivers({ user: { role: 'admin' }, query: { search: 'Courier' } }, admin);
  assert.equal(admin.body.drivers[0].email, 'courier@example.invalid');
  assert.deepEqual(find.mock.calls[1].arguments[0].$or.map(Object.keys).flat(), ['name', 'email', 'phone']);
});

test('logging removes query and invitation token from diagnostic paths', () => {
  assert.equal(normalizePath('/api/payments/connect/refresh?token=fake'), '/api/payments/connect/refresh');
  assert.equal(normalizePath('/api/partner-applications/invite/demo-token/register'), '/api/partner-applications/invite/:token/register');
});

test('error telemetry redacts account and credential material before persistence', () => {
  assert.equal(redactTelemetry('email=demo@example.invalid token=fixture-value'),
    'email=[redacted] token=[redacted]');
  assert.equal(redactTelemetry('Authorization: Bearer fixtureCredential'),
    'Authorization: Bearer [redacted]');
  assert.equal(redactTelemetry('connection mongodb://user:fixture@localhost/db'),
    'connection [redacted-uri]');
});
