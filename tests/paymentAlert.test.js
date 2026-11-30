'use strict';

// Alertes e-mail pour les anomalies de paiement. Mailer et Stripe sont des doubles : aucun réseau.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPaymentHarness, createRes, createReq } = require('./helpers/paymentHarness');
const mailer = require('../utils/mailer');
const { alertPaymentIssue, buildPaymentAlertEmail, resetPaymentAlertMemory, KINDS } = require('../utils/paymentAlert');

const h = createPaymentHarness();
const { controller, store, events, announced, stripe, calls, ORDER_ID, PI_ID } = h;

const sent = [];
const realSendMail = mailer.sendMail;
let sendResult = { sent: true };

test.beforeEach((t) => {
  store.clear(); events.clear(); announced.length = 0; calls.refundsCreate.length = 0; sent.length = 0;
  sendResult = { sent: true };
  resetPaymentAlertMemory();
  mailer.sendMail = async (mail) => { sent.push(mail); return sendResult; };
  process.env.ALERT_EMAIL = 'ops@exemple.ch';
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
});
test.afterEach(() => {
  mailer.sendMail = realSendMail;
  delete process.env.ALERT_EMAIL; delete process.env.PARTNER_NOTIFY_EMAIL;
});

let seq = 0;
const send = async (type, object) => {
  const res = createRes();
  await controller.handleWebhook(createReq({ id: `evt_alert_${++seq}`, type, data: { object } }), res);
  return res;
};

test('contenu : action à faire, identifiants non secrets, aucune donnée personnelle', () => {
  const email = buildPaymentAlertEmail({ kind: 'dispute_opened', orderId: 'abc123', stripeId: 'dp_1', reason: 'fraudulent' });
  assert.match(email.subject, /Litige Stripe ouvert/);
  assert.match(email.text, /AVANT l'échéance/);
  assert.match(email.text, /Commande : abc123/);
  assert.match(email.text, /Identifiant Stripe : dp_1/);
  assert.equal(buildPaymentAlertEmail({ kind: 'inconnu' }), null);
  assert.deepEqual(Object.keys(KINDS).sort(), ['dispute_lost', 'dispute_opened', 'duplicate_refund_failed', 'late_refund_failed', 'refund_failed']);
});

test('les valeurs venant de Stripe ou de la base sont assainies (pas d\'injection de lignes ni de HTML)', () => {
  const email = buildPaymentAlertEmail({ kind: 'refund_failed', orderId: 'x\nBcc: pirate@x.ch', stripeId: '<script>', reason: 'a b\r\nc' });
  // Aucun caractère de balise ne survit à l'assainissement (quelle que soit la casse).
  assert.equal(/[<>]/.test(email.text), false);
  assert.equal(email.text.split('\n').filter((line) => /^Bcc:/i.test(line)).length, 0);
  assert.doesNotMatch(email.text, /\r/);
});

test('sans destinataire configuré : rien n\'est envoyé', async () => {
  delete process.env.ALERT_EMAIL;
  const result = await alertPaymentIssue({ kind: 'dispute_opened', stripeId: 'dp_1' });
  assert.deepEqual(result, { sent: false, reason: 'NO_RECIPIENT' });
  assert.equal(sent.length, 0);
});

test('une même anomalie n\'envoie qu\'un e-mail (anti-rafale), une autre anomalie en envoie un', async () => {
  assert.equal((await alertPaymentIssue({ kind: 'dispute_opened', stripeId: 'dp_1' })).sent, true);
  assert.equal((await alertPaymentIssue({ kind: 'dispute_opened', stripeId: 'dp_1' })).reason, 'COOLDOWN');
  assert.equal((await alertPaymentIssue({ kind: 'dispute_opened', stripeId: 'dp_2' })).sent, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].to, 'ops@exemple.ch');
});

test('échec d\'envoi : jamais d\'exception, et une nouvelle tentative reste possible', async () => {
  sendResult = { sent: false, reason: 'NETWORK' };
  assert.equal((await alertPaymentIssue({ kind: 'refund_failed', orderId: 'o1', stripeId: 're_1' })).sent, false);
  sendResult = { sent: true };
  assert.equal((await alertPaymentIssue({ kind: 'refund_failed', orderId: 'o1', stripeId: 're_1' })).sent, true);
  mailer.sendMail = async () => { throw new Error('boom'); };
  assert.deepEqual(await alertPaymentIssue({ kind: 'refund_failed', orderId: 'o2', stripeId: 're_2' }), { sent: false, reason: 'ERROR' });
});

test('webhook : litige ouvert -> un e-mail, réponse 200 inchangée', async () => {
  h.addOrder({ paymentStatus: 'Payé', status: 'Confirmée' });
  const res = await send('charge.dispute.created', { id: 'dp_1', payment_intent: PI_ID, reason: 'fraudulent' });
  assert.equal(res.statusCode, 200);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /Litige Stripe ouvert/);
  assert.match(sent[0].text, /dp_1/);
});

test('webhook : même litige sans ALERT_EMAIL -> aucun e-mail, réponse 200 identique', async () => {
  delete process.env.ALERT_EMAIL;
  h.addOrder({ paymentStatus: 'Payé', status: 'Confirmée' });
  const res = await send('charge.dispute.created', { id: 'dp_1', payment_intent: PI_ID, reason: 'fraudulent' });
  assert.equal(res.statusCode, 200);
  assert.equal(sent.length, 0);
});

test('webhook : doublon de paiement dont le remboursement échoue -> alerte, webhook répond 200', async () => {
  h.addOrder({ paymentStatus: 'Payé', status: 'Confirmée' });
  const original = stripe.refunds.create;
  stripe.refunds.create = async () => { throw Object.assign(new Error('x'), { code: 'insufficient_funds' }); };
  try {
    const res = await send('payment_intent.succeeded', h.paymentIntent({ id: 'pi_dup' }));
    assert.equal(res.statusCode, 200);
  } finally {
    stripe.refunds.create = original;
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /Doublon de paiement NON remboursé/);
  assert.match(sent[0].text, new RegExp(`Commande : ${ORDER_ID}`));
  assert.match(sent[0].text, /pi_dup/);
});

test('webhook : doublon remboursé avec succès -> pas d\'alerte (rien à faire pour un humain)', async () => {
  h.addOrder({ paymentStatus: 'Payé', status: 'Confirmée' });
  await send('payment_intent.succeeded', h.paymentIntent({ id: 'pi_dup' }));
  assert.equal(calls.refundsCreate.length, 1);
  assert.equal(sent.length, 0);
});
