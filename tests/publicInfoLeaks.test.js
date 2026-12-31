'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'x'.repeat(48);
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:1/afroeat_unit';
delete process.env.HEALTH_DETAILS_TOKEN;

const mongoose = require('mongoose');
const app = require('../server');
const Restaurant = require('../models/Restaurant');
const { publicBase } = require('../controllers/imageController');
const { buildUpdatePayload } = require('../controllers/restaurantController');
const User = require('../models/User');

const withServer = async (fn) => {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
};

test('GET / ne révèle pas l\'environnement', async () => {
  await withServer(async (base) => {
    const body = await (await fetch(`${base}/`)).json();
    assert.equal('environment' in body, false);
    assert.equal(body.success, true);
  });
});

test('GET /health garde la readiness sans nom ni hôte de base', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    assert.ok([200, 503].includes(response.status));
    assert.equal(typeof body.database.connected, 'boolean');
    assert.equal(typeof body.database.stateLabel, 'string');
    assert.equal('name' in body.database, false);
    assert.equal('host' in body.database, false);
    assert.equal('testSandbox' in body.database, false);
    assert.equal('orderIdempotencyReady' in body.database, false);
  });
});

const withMongoState = async (state, run) => {
  const connection = mongoose.connection;
  const initial = Object.getOwnPropertyDescriptor(connection, 'readyState');
  Object.defineProperty(connection, 'readyState', { configurable: true, get: () => state });
  try {
    return await run();
  } finally {
    if (initial) Object.defineProperty(connection, 'readyState', initial);
    else delete connection.readyState;
  }
};

test('GET /health indique une erreur applicative quand MongoDB est indisponible', async () => {
  await withMongoState(0, () => withServer(async (base) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.success, false);
    assert.equal(body.database.connected, false);
    assert.notEqual(body.message, 'Afroeat API OK');
  }));
});

test('GET /health confirme la disponibilité quand MongoDB est connecté', async () => {
  await withMongoState(1, () => withServer(async (base) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.database.connected, true);
  }));
});

test('GET /health expose le nom de base seulement avec le bon jeton dédié', async () => {
  process.env.HEALTH_DETAILS_TOKEN = 'health-token-0123456789';
  try {
    await withServer(async (base) => {
      const bad = await (await fetch(`${base}/health`, { headers: { 'x-health-token': 'health-token-wrong-000' } })).json();
      assert.equal('name' in bad.database, false);
      assert.equal('testSandbox' in bad.database, false);
      const good = await (await fetch(`${base}/health`, { headers: { 'x-health-token': 'health-token-0123456789' } })).json();
      assert.equal('name' in good.database, true);
      assert.equal(typeof good.database.testSandbox, 'boolean');
      assert.equal(typeof good.database.orderIdempotencyReady, 'boolean');
    });
  } finally { delete process.env.HEALTH_DETAILS_TOKEN; }
});

test('URL publique des images : uniquement une origine de confiance configurée côté serveur', () => {
  const hosted = { NODE_ENV: 'production' };
  assert.equal(publicBase({ ...hosted, PUBLIC_API_URL: 'https://api.afroeat.example/' }), 'https://api.afroeat.example');
  assert.equal(publicBase(hosted), null);
  assert.equal(publicBase({ ...hosted, PUBLIC_API_URL: 'http://api.afroeat.example' }), null);
  assert.equal(publicBase({ ...hosted, PUBLIC_API_URL: 'https://api.afroeat.example/api' }), 'https://api.afroeat.example');
  assert.equal(publicBase({ ...hosted, PUBLIC_API_URL: 'https://api.afroeat.example/?x=1' }), null);
  assert.equal(publicBase({ VERCEL: '1', VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'catalogue.vercel.app', VERCEL_URL: 'build.vercel.app' }), 'https://catalogue.vercel.app');
  assert.equal(publicBase({ VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_PROJECT_PRODUCTION_URL: 'catalogue.vercel.app', VERCEL_URL: 'preview.vercel.app' }), 'https://preview.vercel.app');
  assert.equal(publicBase({ PORT: '5080' }), 'http://localhost:5080');
});

test('PUT /restaurants/:id : `owner` ignoré pour un restaurant, pris en compte pour un admin', async () => {
  const target = '64b000000000000000000009';
  User.findById = () => ({ select: async () => ({ _id: target, role: 'restaurant' }) });
  const asRestaurant = await buildUpdatePayload({ name: 'X', owner: target }, { role: 'restaurant', _id: 'me' });
  assert.equal('owner' in asRestaurant, false);
  assert.equal(asRestaurant.name, 'X');
  const asAdmin = await buildUpdatePayload({ owner: target }, { role: 'admin', _id: 'adm' });
  assert.equal(String(asAdmin.owner), target);
  void Restaurant;
});

test('le service livreur renvoie un message générique quand sa dépendance échoue', async () => {
  const { getAvailableDeliveryOrders } = require('../controllers/deliveryController');
  const oldFind = User.findById;
  User.findById = () => { throw new Error('Diagnostic interne de test'); };
  const req = { user: { _id: 'test' }, requestId: 'req-test' };
  const res = {
    locals: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  try {
    await getAvailableDeliveryOrders(req, res);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { success: false, message: 'Erreur serveur.', requestId: 'req-test' });
    assert.equal(res.locals.errorDetail, 'Diagnostic interne de test');
  } finally { User.findById = oldFind; }
});

test('une fiche publique ne révèle pas le détail d’une erreur interne', async () => {
  const { getRestaurantById } = require('../controllers/restaurantController');
  const oldFind = Restaurant.findById;
  Restaurant.findById = () => { throw new Error('Diagnostic interne de test'); };
  const req = { params: { id: '64b000000000000000000009' }, requestId: 'req-test-public' };
  const res = {
    locals: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  try {
    await getRestaurantById(req, res);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, {
      success: false, message: 'Impossible de charger ce restaurant.', requestId: 'req-test-public',
    });
  } finally { Restaurant.findById = oldFind; }
});
