'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateJwtSecret, createMongoMiddleware } = require('../utils/mongoConnection');

test('JWT production secret is required and cannot be a placeholder', () => {
  assert.throws(() => validateJwtSecret('short'), /JWT_SECRET/);
  assert.throws(() => validateJwtSecret('replace-me-' + 'x'.repeat(40)), /JWT_SECRET/);
  assert.doesNotThrow(() => validateJwtSecret('s'.repeat(40)));
});

test('Vercel middleware connects before continuing and fails closed without leaking errors', async () => {
  const env = { VERCEL: '1' };
  let continued = false;
  const middleware = createMongoMiddleware({ env, ensure: async () => {} });
  await middleware({}, { status: assert.fail, json: assert.fail }, () => { continued = true; });
  assert.equal(continued, true);

  let responseStatus;
  let responseBody;
  const failing = createMongoMiddleware({ env, ensure: async () => { throw new Error('mongodb://user:secret@host/db'); } });
  const originalError = console.error;
  console.error = () => {};
  try {
    await failing({ requestId: 'req_test' }, {
      status(code) { responseStatus = code; return this; },
      json(body) { responseBody = body; return this; },
    }, assert.fail);
  } finally {
    console.error = originalError;
  }
  assert.equal(responseStatus, 503);
  assert.equal(JSON.stringify(responseBody).includes('secret'), false);
});

test('Mongo middleware runs before raw Stripe webhook and JSON parsers', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const mongo = server.indexOf("createMongoMiddleware()");
  const webhook = server.indexOf("express.raw({ type: 'application/json' })");
  const json = server.indexOf("express.json({ limit: '2mb' })");
  assert.ok(mongo >= 0 && webhook > mongo && json > webhook);
});
