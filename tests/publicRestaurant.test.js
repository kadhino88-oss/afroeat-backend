'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Restaurant = require('../models/Restaurant');
const MenuItem = require('../models/MenuItem');
const Order = require('../models/Order');
const ctrl = require('../controllers/restaurantController');

const res = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const chain = (result) => {
  const q = { populate: () => q, sort: () => q, skip: () => q, limit: () => q, lean: () => q, select: () => q, then: (ok, ko) => Promise.resolve(result).then(ok, ko) };
  return q;
};

const ID = '64b000000000000000000001';
const rawRestaurant = (extra = {}) => ({
  _id: ID, name: 'Chez Awa', cuisine: 'Africaine', address: '1 rue X', city: 'Paris', country: 'France',
  latitude: 48.85, longitude: 2.35, isActive: true, isOpen: true, deliveryFee: 2, currency: 'EUR',
  owner: { _id: 'o1', name: 'Awa', email: 'owner@secret.test', phone: '+33600000000', role: 'restaurant', accountStatus: 'approved', isIdentityVerified: true },
  revenue: 9999, totalOrders: 42, stats: { revenue: 9999 }, autoAcceptOrders: true, email: 'private@secret.test',
  ...extra,
});

const assertNoLeak = (restaurant) => {
  const json = JSON.stringify(restaurant);
  for (const forbidden of ['owner@secret.test', '+33600000000', 'private@secret.test', 'accountStatus', 'isIdentityVerified']) {
    assert.ok(!json.includes(forbidden), `fuite: ${forbidden}`);
  }
  for (const key of ['owner', 'revenue', 'totalOrders', 'pendingOrders', 'deliveredOrders', 'cancelledOrders', 'stats', 'autoAcceptOrders', 'email']) {
    assert.equal(key in restaurant, false, `champ interdit: ${key}`);
  }
  assert.equal(restaurant.name, 'Chez Awa');
};

test('GET /restaurants : projection publique, isActive forcé, aucune requête de stats', async () => {
  let seenFilters; let orderQueried = false;
  Restaurant.countDocuments = async (f) => { seenFilters = f; return 1; };
  Restaurant.find = (f) => { seenFilters = f; return chain([rawRestaurant()]); };
  MenuItem.find = () => chain([{ _id: 'm1', restaurant: ID, name: 'Mafé', price: 10, category: 'Plats', createdAt: 'x' }]);
  Order.find = () => { orderQueried = true; return chain([]); };

  const r = res();
  await ctrl.getRestaurants({ query: { isActive: 'false', ownerId: 'o1' } }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(seenFilters.isActive, true);
  assert.equal('owner' in seenFilters, false);
  assert.equal(orderQueried, false);
  assertNoLeak(r.body.restaurants[0]);
  assert.equal(r.body.restaurants[0].menu[0].name, 'Mafé');
  assert.deepEqual(r.body.restaurants[0].categories, ['Plats']);
});

test('GET /restaurants/nearby : projection publique et distance', async () => {
  Restaurant.find = (f) => { assert.equal(f.isActive, true); return chain([rawRestaurant()]); };
  MenuItem.find = () => chain([]);
  const r = res();
  await ctrl.getNearbyRestaurants({ query: { lat: '48.85', lng: '2.35' } }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.restaurants.length, 1);
  assert.equal(typeof r.body.restaurants[0].distanceKm, 'number');
  assertNoLeak(r.body.restaurants[0]);
});

test('GET /restaurants/:id : projection publique ; restaurant désactivé = 404', async () => {
  MenuItem.find = () => chain([]);
  Restaurant.findById = () => chain(rawRestaurant());
  const ok = res();
  await ctrl.getRestaurantById({ params: { id: ID } }, ok);
  assert.equal(ok.statusCode, 200);
  assertNoLeak(ok.body.restaurant);

  Restaurant.findById = () => chain(rawRestaurant({ isActive: false }));
  const off = res();
  await ctrl.getRestaurantById({ params: { id: ID } }, off);
  assert.equal(off.statusCode, 404);
});

// Evaluate the actual generated query over deterministic public fixtures, not a live database.
// MongoDB regex semantics for the used Unicode expressions are emulated with JS i/u.
const queryMatches = (r, q) => Object.entries(q).every(([key, value]) => {
  if (key === '$and') return value.every(v => queryMatches(r, v));
  if (key === '$or') return value.some(v => queryMatches(r, v));
  if (value instanceof RegExp) return value.test(String(r[key] ?? ''));
  const testRegex = (v) => new RegExp(v.$regex, 'iu').test(String(r[key] ?? ''));
  if (value && typeof value === 'object') {
    if ('$ne' in value) return r[key] !== value.$ne;
    if ('$not' in value) return !testRegex(value.$not);
    if ('$regex' in value) return testRegex(value);
  }
  return r[key] === value;
});
test('catalogue public: restaurants actifs africains uniquement, recherche et total concordants', async () => {
  const rows = [
    rawRestaurant({ _id: '64b000000000000000000001', name: "O'Saveurs d'Afrique", cuisine: 'Africaine' }),
    rawRestaurant({ _id: '64b000000000000000000002', name: 'Le 224', cuisine: 'Africaine' }),
    rawRestaurant({ _id: '64b000000000000000000003', name: 'Nyala Barka', cuisine: 'Africaine' }),
    rawRestaurant({ _id: '64b000000000000000000004', name: 'Bombay Snacks', cuisine: 'Indienne, fast-food halal' }),
    rawRestaurant({ _id: '64b000000000000000000005', name: 'Table Maghreb', cuisine: 'Marocaine' }),
    rawRestaurant({ _id: '64b000000000000000000006', name: 'Archive', cuisine: 'Congo', isActive: false }),
  ];
  const original = { count: Restaurant.countDocuments, find: Restaurant.find, menu: MenuItem.find };
  try {
    Restaurant.countDocuments = async f => rows.filter(r => queryMatches(r, f)).length;
    Restaurant.find = f => chain(rows.filter(r => queryMatches(r, f)));
    MenuItem.find = () => chain([]);
    const full = res();
    await ctrl.getRestaurants({ query: {} }, full);
    assert.equal(full.statusCode, 200);
    assert.equal(full.body.total, 4);
    assert.deepEqual(full.body.restaurants.map(r => r.name), ["O'Saveurs d'Afrique", "Le 224", "Nyala Barka", "Table Maghreb"]);
    const search = res();
    await ctrl.getRestaurants({ query: { search: 'Bombay' } }, search);
    assert.equal(search.body.total, 0);
    const nearby = res();
    await ctrl.getNearbyRestaurants({ query: { lat: '48.85', lng: '2.35' } }, nearby);
    assert.equal(nearby.body.count, 4);
    assert.ok(nearby.body.restaurants.every(r => !('owner' in r)));
  } finally {
    Restaurant.countDocuments = original.count;
    Restaurant.find = original.find;
    MenuItem.find = original.menu;
  }
});
test('annuaire public: exclusion exacte Yamba Genève, sans blacklist du nom', () => {
  const { strictAfricanQuery } = require('../utils/osmPlaces');
  const q = strictAfricanQuery();
  assert.equal(queryMatches({ osmKey: 'curated/yamba-geneve', name: 'Yamba', cuisine: 'Cuisine africaine contemporaine' }, q), false);
  assert.equal(queryMatches({ osmKey: 'curated/yamba-dakar', name: 'Yamba Dakar', cuisine: 'Sénégalaise' }, q), true);
  assert.equal(queryMatches({ osmKey: 'node/2050875955', name: 'Yamba', cuisine: 'mexican' }, q), false);
  const record = require('../data/curated-african-places.json').find(r => r.name === 'Yamba' && r.city === 'Genève');
  assert.equal(record.verified, false);
});
