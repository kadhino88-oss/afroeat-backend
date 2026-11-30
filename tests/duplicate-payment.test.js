'use strict';

// Double paiement d'une même commande : le second paiement réussi est remboursé automatiquement, le paiement
// qui a payé la commande n'est jamais touché, et au moindre doute on ne rembourse rien. Stripe est un double.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPaymentHarness, createRes, createReq } = require('./helpers/paymentHarness');
const { refundDuplicatePayment } = require('../utils/duplicatePayment');

const h = createPaymentHarness();
const { controller, store, events, announced, stripe, calls, ORDER_ID, USER_ID, PI_ID } = h;

test.beforeEach((t) => {
  store.clear(); events.clear(); announced.length = 0; calls.refundsCreate.length = 0;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
});

let seq = 0;
const send = async (type, object) => {
  const res = createRes();
  await controller.handleWebhook(createReq({ id: `evt_dup_${++seq}`, type, data: { object } }), res);
  return res;
};
const intentEvent = (overrides) => send('payment_intent.succeeded', h.paymentIntent(overrides));
const session = (overrides = {}) => ({
  id: 'cs_dup', mode: 'payment', payment_status: 'paid', payment_intent: 'pi_from_session',
  amount_total: 1000, currency: 'eur', client_reference_id: ORDER_ID,
  metadata: { orderId: ORDER_ID, userId: USER_ID }, ...overrides,
});

test('commande déjà payée par PI_ID : un second PaymentIntent identique est remboursé (une fois, clé stable)', async () => {
  h.addOrder({ paymentStatus: 'Payé', status: 'Confirmée', paidAt: new Date() });
  const res = await intentEvent({ id: 'pi_dup' });
  assert.equal(res.statusCode, 200);
  assert.equal(calls.refundsCreate.length, 1);
  assert.equal(calls.refundsCreate[0].params.payment_intent, 'pi_dup');
  assert.equal(calls.refundsCreate[0].params.reason, 'duplicate');
  assert.equal(calls.refundsCreate[0].params.metadata.orderId, ORDER_ID);
  assert.equal(calls.refundsCreate[0].options.idempotencyKey, 'duplicate_payment_pi_dup');
  // Le paiement d'origine et la commande ne bougent pas.
  const order = store.get(ORDER_ID);
  assert.equal(order.paymentStatus, 'Payé');
  assert.equal(order.stripePaymentIntentId, PI_ID);
  assert.equal(announced.length, 0);
});

test('paiement légitime : commande payée, aucun remboursement ; son rejeu n\'en déclenche pas non plus', async () => {
  h.addOrder();
  await intentEvent({});
  assert.equal(store.get(ORDER_ID).paymentStatus, 'Payé');
  assert.equal(calls.refundsCreate.length, 0);
  assert.equal(announced.length, 1);

  await intentEvent({}); // autre événement Stripe, même paiement
  assert.equal(calls.refundsCreate.length, 0);
  assert.equal(announced.length, 1);
});

test('rejeu du même événement Stripe : dédoublonné, aucun second appel', async () => {
  h.addOrder({ paymentStatus: 'Payé', status: 'Confirmée' });
  const event = { id: 'evt_same', type: 'payment_intent.succeeded', data: { object: h.paymentIntent({ id: 'pi_dup' }) } };
  await controller.handleWebhook(createReq(event), createRes());
  const second = createRes();
  await controller.handleWebhook(createReq(event), second);
  assert.equal(second.body.duplicate, true);
  assert.equal(calls.refundsCreate.length, 1);
});

test('paiement qui ne correspond pas (montant, client, devise, statut) : jamais remboursé', async () => {
  h.addOrder({ paymentStatus: 'Payé', status: 'Confirmée' });
  await intentEvent({ id: 'pi_a', amount: 999 });
  await intentEvent({ id: 'pi_b', metadata: { orderId: ORDER_ID, userId: 'autre-client' } });
  await intentEvent({ id: 'pi_c', currency: 'chf' });
  await intentEvent({ id: 'pi_d', status: 'processing' });
  assert.equal(calls.refundsCreate.length, 0);
});

test('commande non payée : un paiement qui ne correspond pas à l\'identifiant enregistré n\'est pas remboursé automatiquement', async () => {
  h.addOrder(); // Non payé, PaymentIntent enregistré = PI_ID
  await intentEvent({ id: 'pi_other' });
  assert.equal(store.get(ORDER_ID).paymentStatus, 'Non payé');
  assert.equal(calls.refundsCreate.length, 0);
});

test('Checkout payé alors que la commande l\'est déjà par un PaymentIntent : le doublon est remboursé', async () => {
  h.addOrder({ paymentStatus: 'Payé', status: 'Confirmée', stripeCheckoutSessionId: 'cs_dup' });
  const res = await send('checkout.session.completed', session());
  assert.equal(res.statusCode, 200);
  assert.equal(calls.refundsCreate.length, 1);
  assert.equal(calls.refundsCreate[0].params.payment_intent, 'pi_from_session');
  assert.equal(calls.refundsCreate[0].options.idempotencyKey, 'duplicate_payment_pi_from_session');
  assert.equal(store.get(ORDER_ID).stripePaymentIntentId, PI_ID);
});

test('Checkout légitime : la commande prend le PaymentIntent de la session, rien n\'est remboursé', async () => {
  h.addOrder({ stripeCheckoutSessionId: 'cs_dup', paymentMethod: 'stripe_checkout' });
  await send('checkout.session.completed', session());
  const order = store.get(ORDER_ID);
  assert.equal(order.paymentStatus, 'Payé');
  assert.equal(order.stripePaymentIntentId, 'pi_from_session');
  assert.equal(calls.refundsCreate.length, 0);
  // Même session rejouée (autre événement) : toujours rien.
  await send('checkout.session.completed', session());
  assert.equal(calls.refundsCreate.length, 0);
});

test('échec du remboursement du doublon : le webhook répond quand même 200 et rien n\'est modifié', async () => {
  h.addOrder({ paymentStatus: 'Payé', status: 'Confirmée' });
  const original = stripe.refunds.create;
  stripe.refunds.create = async () => { throw Object.assign(new Error('boom'), { code: 'insufficient_funds' }); };
  try {
    const res = await intentEvent({ id: 'pi_dup' });
    assert.equal(res.statusCode, 200);
    assert.equal(store.get(ORDER_ID).paymentStatus, 'Payé');
  } finally {
    stripe.refunds.create = original;
  }
});

test('doublon déjà remboursé côté Stripe : considéré comme remboursé, sans erreur', async () => {
  const order = { _id: ORDER_ID, user: USER_ID, paymentStatus: 'Payé', totalPrice: 10, currency: 'EUR', stripePaymentIntentId: PI_ID };
  const fakeStripe = { refunds: { create: async () => { throw Object.assign(new Error('x'), { code: 'charge_already_refunded' }); } } };
  const toStripeAmount = (amount) => Math.round(amount * 100);
  const result = await refundDuplicatePayment({ order, paymentIntent: h.paymentIntent({ id: 'pi_dup' }), stripe: fakeStripe, toStripeAmount });
  assert.equal(result.refunded, true);
  assert.equal(result.alreadyRefunded, true);
});

test('garde-fous : commande sans PaymentIntent connu, ou paiement identique à celui de la commande : aucun remboursement', async () => {
  const toStripeAmount = (amount) => Math.round(amount * 100);
  let called = 0;
  const fakeStripe = { refunds: { create: async () => { called += 1; return { id: 're_x' }; } } };
  const base = { _id: ORDER_ID, user: USER_ID, paymentStatus: 'Payé', totalPrice: 10, currency: 'EUR' };

  const unknown = await refundDuplicatePayment({ order: { ...base }, paymentIntent: h.paymentIntent({ id: 'pi_dup' }), stripe: fakeStripe, toStripeAmount });
  assert.equal(unknown.reason, 'order_payment_unknown');

  const same = await refundDuplicatePayment({ order: { ...base, stripePaymentIntentId: PI_ID }, paymentIntent: h.paymentIntent({}), stripe: fakeStripe, toStripeAmount });
  assert.equal(same.reason, 'same_payment');

  const unpaid = await refundDuplicatePayment({ order: { ...base, paymentStatus: 'Non payé', stripePaymentIntentId: PI_ID }, paymentIntent: h.paymentIntent({ id: 'pi_dup' }), stripe: fakeStripe, toStripeAmount });
  assert.equal(unpaid.reason, 'order_not_paid');
  assert.equal(called, 0);
});
