'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PILOT_NAME, ACTIONS, buildPilotRestaurant, buildPilotMenu, planPilot } = require('../utils/pilotRestaurant');
const { isRestaurantOpenNow } = require('../utils/openingHours');

const activeOwner = { role: 'restaurant', accountStatus: 'active' };

test('create : la fiche pilote naît masquée et fermée, devise selon le pays, jamais commandable', () => {
  const ch = buildPilotRestaurant({ ownerId: 'o1', address: 'Rue Test 1', city: 'Genève', country: 'Suisse' });
  assert.equal(ch.name, PILOT_NAME);
  assert.equal(ch.isActive, false);
  assert.equal(ch.isOpen, false);
  assert.equal(ch.currency, 'CHF');
  assert.equal(ch.deliveryFee, 0);
  assert.equal(isRestaurantOpenNow(ch), false);
  assert.equal(buildPilotRestaurant({ ownerId: 'o1', address: 'Rue Test 1', city: 'Annemasse', country: 'France' }).currency, 'EUR');
});

test('menu pilote : deux plats symboliques à 1 et 2, disponibles', () => {
  const menu = buildPilotMenu('r1');
  assert.deepEqual(menu.map((m) => m.price), [1, 2]);
  assert.ok(menu.every((m) => m.available === true && m.restaurant === 'r1'));
});

test('create : refuse sans compte, avec un mauvais rôle ou un compte inactif, ne crée jamais de compte', () => {
  assert.equal(planPilot({ action: 'create' }).action, 'skip');
  assert.equal(planPilot({ action: 'create', owner: { role: 'client', accountStatus: 'active' } }).action, 'skip');
  assert.equal(planPilot({ action: 'create', owner: { role: 'restaurant', accountStatus: 'suspended' } }).action, 'skip');
  assert.equal(planPilot({ action: 'create', owner: activeOwner }).action, 'create');
});

test('create : rejouable sans doublon (fiche déjà là = noop)', () => {
  assert.equal(planPilot({ action: 'create', owner: activeOwner, pilot: { _id: 'r1' } }).action, 'noop');
});

test('open : exige une fiche pilote, un propriétaire actif et au moins un plat', () => {
  assert.equal(planPilot({ action: 'open', owner: activeOwner }).action, 'skip');
  assert.equal(planPilot({ action: 'open', owner: activeOwner, pilot: { _id: 'r1' }, itemCount: 0 }).action, 'skip');
  assert.equal(planPilot({ action: 'open', owner: { role: 'restaurant', accountStatus: 'suspended' }, pilot: { _id: 'r1' }, itemCount: 2 }).action, 'skip');
  assert.equal(planPilot({ action: 'open', owner: activeOwner, pilot: { _id: 'r1' }, itemCount: 2 }).action, 'open');
});

test('close est toujours permis dès que la fiche existe ; remove refuse s’il y a des commandes', () => {
  assert.equal(planPilot({ action: 'close', pilot: { _id: 'r1' } }).action, 'close');
  assert.equal(planPilot({ action: 'close' }).action, 'skip');
  assert.equal(planPilot({ action: 'remove', pilot: { _id: 'r1' }, orderCount: 1 }).action, 'skip');
  assert.equal(planPilot({ action: 'remove', pilot: { _id: 'r1' }, orderCount: 0 }).action, 'remove');
});

test('action inconnue refusée', () => {
  assert.deepEqual(ACTIONS, ['create', 'open', 'close', 'remove']);
  assert.equal(planPilot({ action: 'delete-everything', owner: activeOwner, pilot: { _id: 'r1' } }).action, 'skip');
});

test('les documents pilote passent la validation des modèles (sans base de données)', () => {
  const mongoose = require('mongoose');
  const Restaurant = require('../models/Restaurant');
  const MenuItem = require('../models/MenuItem');
  const ownerId = new mongoose.Types.ObjectId();
  const restaurant = new Restaurant(buildPilotRestaurant({ ownerId, address: 'Rue Test 1', city: 'Genève', country: 'Suisse' }));
  assert.equal(restaurant.validateSync(), undefined);
  for (const item of buildPilotMenu(restaurant._id)) assert.equal(new MenuItem(item).validateSync(), undefined);
});
