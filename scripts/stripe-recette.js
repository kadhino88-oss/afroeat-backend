'use strict';

/**
 * Recette des paiements Stripe en MODE TEST, contre l'API de TEST uniquement (jamais la production).
 * Joue : paiement réussi, carte refusée, remboursement, paiement tardif après annulation (remboursé
 * automatiquement), puis, si le secret du webhook de test est fourni, un webhook rejoué (sans effet en double).
 * Utilise les jetons de test de Stripe (pm_card_visa…), aucun numéro de carte. Ne montre ni clé ni jeton.
 *
 * Garde-fous (avant tout appel réseau) : API de test seulement, clé Stripe de TEST seulement (sk_test_/rk_test_),
 * et chaque objet Stripe lu doit avoir livemode=false.
 *
 * Usage : TEST_OWNER_PASSWORD=... STRIPE_TEST_SECRET_KEY=sk_test_... [STRIPE_TEST_WEBHOOK_SECRET=whsec_...] \
 *         node scripts/stripe-recette.js
 */
const crypto = require('crypto');
const { assertTestApiReady } = require('../utils/testEnvironmentGuard');

const API = String(process.env.E2E_API_URL || 'https://afroeat-api-test.vercel.app/api').replace(/\/+$/, '');
const PASSWORD = process.env.TEST_OWNER_PASSWORD || '';
const STRIPE_KEY = String(process.env.STRIPE_TEST_SECRET_KEY || process.env.STRIPE_SECRET_KEY || '').trim();
const WEBHOOK_SECRET = String(process.env.STRIPE_TEST_WEBHOOK_SECRET || '').trim();

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

if (!/^https:\/\/afroeat-api-test[a-z0-9-]*\.vercel\.app\//.test(`${API}/`)) {
  fail("Refusé : cette recette ne tourne que contre l'API de TEST (afroeat-api-test).");
}
if (!PASSWORD) fail('TEST_OWNER_PASSWORD est requis.');
if (/^(sk|rk)_live_/.test(STRIPE_KEY)) {
  fail('Refusé : une clé Stripe RÉELLE a été fournie. Cette recette n’accepte qu’une clé de test (sk_test_…).');
}
if (!/^(sk|rk)_test_[A-Za-z0-9]{10,}$/.test(STRIPE_KEY)) {
  fail(
    "Clé Stripe de test introuvable : enregistre-la dans l'environnement GitHub choisi sous le nom STRIPE_TEST_SECRET_KEY " +
      '(ou STRIPE_SECRET_KEY), elle doit commencer par sk_test_.'
  );
}

const run = Date.now().toString(36);
const results = [];
const state = {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const uuid = () => crypto.randomUUID();
const strongPassword = () => `Rct-${crypto.randomBytes(6).toString('hex')}#Aa1`;

const call = async (method, path, { token, body, headers } = {}) => {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers || {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => null);
  return { status: response.status, json };
};

const stripe = async (method, path, params) => {
  const query = method === 'GET' && params ? `?${new URLSearchParams(params)}` : '';
  const response = await fetch(`https://api.stripe.com/v1${path}${query}`, {
    method,
    headers: { Authorization: `Bearer ${STRIPE_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: method !== 'GET' && params ? new URLSearchParams(params).toString() : undefined,
  });
  const json = await response.json().catch(() => null);
  if (json && json.livemode === true) throw new Error('objet Stripe en mode RÉEL rencontré : arrêt immédiat');
  return { status: response.status, json };
};

const step = async (name, fn) => {
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log(`✅ ${name}${detail ? ` — ${detail}` : ''}`);
    return true;
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`❌ ${name} — ${error.message}`);
    return false;
  }
};

const skip = (name, reason) => {
  results.push({ name, ok: true, skipped: true });
  console.log(`⏭️  ${name} — non vérifié : ${reason}`);
};

const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};
const expectStatus = (response, status, label = '') =>
  expect(
    response.status === status,
    `${label}attendu ${status}, reçu ${response.status} (${String(response.json?.message || response.json?.code || response.json?.error?.code || '').slice(0, 140)})`
  );

const eventually = async (check, { tries = 8, delayMs = 2500 } = {}) => {
  let last;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    last = await check();
    if (last) return last;
    await sleep(delayMs);
  }
  return last;
};

const orderIdOf = (json) => json?.order?._id || json?.order?.id || json?._id;
const readOrder = async (orderId) => {
  const response = await call('GET', `/orders/${orderId}`, { token: state.admin.token });
  expectStatus(response, 200, 'lecture commande : ');
  return response.json?.order || response.json?.data || response.json || {};
};

const login = async (email, role, password) => {
  const response = await call('POST', '/users/login', { body: { email, password, role } });
  expectStatus(response, 200, `connexion ${role} : `);
  expect(response.json?.token, 'pas de jeton');
  return { token: response.json.token };
};

const newOrder = async () => {
  const quote = await call('POST', '/orders/quote', { token: state.client.token, body: { restaurant: state.restaurantId, items: state.items } });
  expectStatus(quote, 200, 'devis : ');
  const total = quote.json?.quote?.totalPrice;
  expect(Number.isFinite(total) && total > 0, `total de devis invalide (${total})`);
  const response = await call('POST', '/orders', {
    token: state.client.token,
    headers: { 'Idempotency-Key': uuid() },
    body: {
      restaurant: state.restaurantId,
      items: state.items,
      quotedTotal: total,
      quotedCurrency: quote.json.quote.currency || 'CHF',
      deliveryAddress: 'Rue du Rhône 1, 1204 Genève',
      deliveryAddressDetails: { address: 'Rue du Rhône 1, 1204 Genève', fullAddress: 'Rue du Rhône 1, 1204 Genève' },
      notes: `recette stripe ${run}`,
    },
  });
  expect(response.status === 201 || response.status === 200, `commande : ${response.status} (${response.json?.code || response.json?.message})`);
  const orderId = orderIdOf(response.json);
  expect(orderId, 'identifiant de commande introuvable');
  return { orderId, total };
};

/** Crée le paiement côté API, puis le confirme côté Stripe avec un jeton de test (comme le ferait la feuille de paiement). */
/** Le paiement créé par l'API doit être visible avec NOTRE clé : sinon les deux clés viennent de comptes Stripe différents. */
const assertSameAccount = async (paymentIntentId) => {
  const seen = await stripe('GET', `/payment_intents/${paymentIntentId}`);
  if (seen.json?.error?.code === 'resource_missing') {
    throw new Error(
      "le paiement créé par l'API de test est introuvable avec la clé de GitHub : cette clé n'appartient pas au même compte Stripe " +
        "(ou pas au même mode) que STRIPE_SECRET_KEY du projet Vercel « afroeat-api-test ». Utilise la MÊME clé sk_test_ aux deux endroits."
    );
  }
  expect(seen.status === 200, `lecture du paiement Stripe : ${seen.status} (${seen.json?.error?.code || ''})`);
};

const payWith = async (orderId, paymentMethod) => {
  const created = await call('POST', '/payments/create-payment-intent', { token: state.client.token, body: { orderId } });
  expectStatus(created, 200, 'création du paiement : ');
  const paymentIntentId = created.json?.paymentIntentId;
  expect(/^pi_/.test(paymentIntentId || '') && created.json?.clientSecret, 'paiement non créé');
  await assertSameAccount(paymentIntentId);
  const confirmed = await stripe('POST', `/payment_intents/${paymentIntentId}/confirm`, {
    payment_method: paymentMethod,
    return_url: 'https://example.com/retour',
  });
  return { paymentIntentId, stripeResponse: confirmed };
};

const refundsOf = async (paymentIntentId) => {
  const response = await stripe('GET', '/refunds', { payment_intent: paymentIntentId, limit: '10' });
  expectStatus(response, 200, 'remboursements Stripe : ');
  return response.json?.data || [];
};

const finish = () => {
  const failed = results.filter((result) => !result.ok);
  const skipped = results.filter((result) => result.skipped);
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies${skipped.length ? ` (dont ${skipped.length} non vérifiée(s))` : ''}.`);
  if (failed.length) {
    console.log(`À corriger : ${failed.map((result) => result.name).join(' | ')}`);
    process.exit(1);
  }
};

const main = async () => {
  console.log(`Recette Stripe (mode test) — ${API}\n`);

  if (!(await step('API de recette : base et mode Stripe TEST confirmés', async () => {
    await assertTestApiReady(API, process.env.HEALTH_DETAILS_TOKEN);
  }))) return finish();

  if (!(await step('Stripe : clé de test valide, compte en mode test', async () => {
    const response = await stripe('GET', '/balance');
    expectStatus(response, 200, 'solde Stripe : ');
    expect(response.json?.livemode === false, 'le compte répond en mode réel : arrêt');
  }))) return finish();

  await step('préparation : restaurant de test, client, comptes', async () => {
    const menu = await call('GET', '/menu');
    expectStatus(menu, 200);
    const items = menu.json?.menuItems || [];
    const yassa = items.find((item) => item.name === 'Poulet yassa (TEST)');
    expect(yassa, 'plats de test introuvables (lance la préparation des comptes de test)');
    state.restaurantId = yassa.restaurant?._id || yassa.restaurant;
    state.items = [{ menuItem: String(yassa._id), quantity: 1 }];
    const email = `recette-client-${run}@afroeat.test`;
    const password = strongPassword();
    const created = await call('POST', '/users/register', {
      body: { name: 'Client Recette', email, password, role: 'client', phone: '+41791234567', address: 'Rue du Rhône 1, 1204 Genève', country: 'Suisse' },
    });
    expectStatus(created, 201, 'inscription : ');
    state.client = await login(email, 'client', password);
    state.admin = await login('admin-test@afroeat.test', 'admin', PASSWORD);
  });
  if (!state.client || !state.admin || !state.restaurantId) return finish();

  // 1) Paiement réussi
  await step('carte acceptée : commande payée et confirmée', async () => {
    const { orderId, total } = await newOrder();
    state.paid = { orderId, total };
    const { paymentIntentId, stripeResponse } = await payWith(orderId, 'pm_card_visa');
    expect(stripeResponse.json?.status === 'succeeded', `Stripe : ${stripeResponse.json?.status || stripeResponse.json?.error?.code}`);
    state.paid.paymentIntentId = paymentIntentId;
    const confirm = await call('POST', '/payments/confirm', { token: state.client.token, body: { orderId, paymentIntentId } });
    expectStatus(confirm, 200, 'confirmation : ');
    const order = await eventually(async () => {
      const current = await readOrder(orderId);
      return current.paymentStatus === 'Payé' ? current : null;
    });
    expect(order, 'la commande n’est pas passée à « Payé »');
    return `${total} CHF, statut « ${order.status} »`;
  });

  // 2) Confirmation rejouée : aucun effet en double
  if (state.paid?.paymentIntentId) {
    await step('confirmation rejouée : réponse correcte, état inchangé', async () => {
      const { orderId, paymentIntentId } = state.paid;
      const again = await call('POST', '/payments/confirm', { token: state.client.token, body: { orderId, paymentIntentId } });
      expectStatus(again, 200, 'seconde confirmation : ');
      const order = await readOrder(orderId);
      expect(order.paymentStatus === 'Payé', `paiement ${order.paymentStatus}`);
    });
  }

  // 3) Carte refusée
  await step('carte refusée (fonds insuffisants) : commande reste non payée', async () => {
    const { orderId } = await newOrder();
    const { paymentIntentId, stripeResponse } = await payWith(orderId, 'pm_card_chargeDeclinedInsufficientFunds');
    expect(stripeResponse.json?.error?.code === 'card_declined', `Stripe aurait dû refuser la carte (card_declined) : ${stripeResponse.json?.error?.code || stripeResponse.json?.status}`);
    const confirm = await call('POST', '/payments/confirm', { token: state.client.token, body: { orderId, paymentIntentId } });
    expect(confirm.status === 402 || confirm.status === 409, `confirmation : ${confirm.status} au lieu d'un refus`);
    const order = await readOrder(orderId);
    expect(order.paymentStatus === 'Non payé', `paiement ${order.paymentStatus}`);
  });

  // 4) Webhook rejoué (si le secret du webhook de test est fourni)
  if (state.paid?.paymentIntentId && WEBHOOK_SECRET) {
    await step('webhook rejoué deux fois : 200 puis « doublon », état inchangé', async () => {
      const { orderId, paymentIntentId } = state.paid;
      const pi = await stripe('GET', `/payment_intents/${paymentIntentId}`);
      expectStatus(pi, 200, 'paiement Stripe : ');
      const event = { id: `evt_recette_${run}`, object: 'event', type: 'payment_intent.succeeded', livemode: false, created: Math.floor(Date.now() / 1000), data: { object: pi.json } };
      const payload = JSON.stringify(event);
      const send = async () => {
        const timestamp = Math.floor(Date.now() / 1000);
        const signature = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${payload}`).digest('hex');
        const response = await fetch(`${API}/payments/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${timestamp},v1=${signature}` },
          body: payload,
        });
        return { status: response.status, json: await response.json().catch(() => null) };
      };
      const first = await send();
      expectStatus(first, 200, 'premier envoi : ');
      const second = await send();
      expectStatus(second, 200, 'second envoi : ');
      expect(second.json?.duplicate === true, 'le second envoi n’est pas reconnu comme doublon');
      const order = await readOrder(orderId);
      expect(order.paymentStatus === 'Payé', `paiement ${order.paymentStatus}`);
    });
  } else {
    skip('webhook rejoué (déduplication)', 'secret STRIPE_TEST_WEBHOOK_SECRET absent de l’environnement');
  }

  // 5) Remboursement total par l'administration
  if (state.paid?.paymentIntentId) {
    await step('remboursement total par l’admin : Stripe et commande alignés', async () => {
      const { orderId, paymentIntentId } = state.paid;
      const refund = await call('POST', '/payments/refund', { token: state.admin.token, body: { orderId, reason: 'recette stripe' } });
      expectStatus(refund, 200, 'remboursement : ');
      const refunds = await eventually(async () => {
        const list = await refundsOf(paymentIntentId);
        return list.length ? list : null;
      });
      expect(refunds && refunds.length === 1, `${refunds?.length || 0} remboursement(s) côté Stripe au lieu de 1`);
      expect(['succeeded', 'pending'].includes(refunds[0].status), `remboursement ${refunds[0].status}`);
      const order = await eventually(async () => {
        const current = await readOrder(orderId);
        return current.paymentStatus === 'Remboursé' ? current : null;
      });
      expect(order, 'la commande n’est pas passée à « Remboursé »');
      const again = await call('POST', '/payments/refund', { token: state.admin.token, body: { orderId } });
      expect(again.status !== 200 || again.json?.success === false, 'un second remboursement a été accepté');
      expect((await refundsOf(paymentIntentId)).length === 1, 'second remboursement créé côté Stripe');
    });
  }

  // 6) Paiement tardif après annulation : remboursé automatiquement
  await step('paiement après annulation : commande reste annulée et paiement remboursé', async () => {
    const { orderId } = await newOrder();
    const created = await call('POST', '/payments/create-payment-intent', { token: state.client.token, body: { orderId } });
    expectStatus(created, 200, 'création du paiement : ');
    const paymentIntentId = created.json.paymentIntentId;
    await assertSameAccount(paymentIntentId);
    const cancel = await call('PUT', `/orders/${orderId}/status`, { token: state.client.token, body: { status: 'Annulée' } });
    expectStatus(cancel, 200, 'annulation : ');
    const paid = await stripe('POST', `/payment_intents/${paymentIntentId}/confirm`, { payment_method: 'pm_card_visa', return_url: 'https://example.com/retour' });
    if (paid.json?.status !== 'succeeded') {
      // Le serveur a pu annuler le paiement en même temps que la commande : c'est aussi une réponse correcte.
      const code = paid.json?.error?.code;
      expect(code === 'payment_intent_unexpected_state' || paid.json?.status === 'canceled', `Stripe : ${code || paid.json?.status}`);
      return 'paiement refusé ou annulé avec la commande (aucun débit)';
    }
    await call('POST', '/payments/confirm', { token: state.client.token, body: { orderId, paymentIntentId } });
    const refunds = await eventually(async () => {
      const list = await refundsOf(paymentIntentId);
      return list.length ? list : null;
    });
    expect(refunds && refunds.length === 1, 'le paiement tardif n’a pas été remboursé automatiquement');
    const order = await readOrder(orderId);
    expect(order.status === 'Annulée', `statut ${order.status}`);
    return 'remboursé automatiquement, commande toujours annulée';
  });

  // 7) Litige (nécessite que Stripe puisse joindre le webhook de test)
  await step('litige : la commande est signalée (si le webhook de test est branché)', async () => {
    const { orderId } = await newOrder();
    const { paymentIntentId, stripeResponse } = await payWith(orderId, 'pm_card_createDispute');
    expect(stripeResponse.json?.status === 'succeeded', `Stripe : ${stripeResponse.json?.status || stripeResponse.json?.error?.code}`);
    await call('POST', '/payments/confirm', { token: state.client.token, body: { orderId, paymentIntentId } });
    const flagged = await eventually(async () => {
      const current = await readOrder(orderId);
      return current.stripeDisputeId || current.payoutStatus === 'reconciliation_required' ? current : null;
    }, { tries: 10, delayMs: 3000 });
    if (!flagged) {
      throw new Error(
        'aucun signalement reçu : vérifie que le point de réception Stripe (mode test) vise ' +
          `${API}/payments/webhook avec l'événement charge.dispute.created`
      );
    }
  });

  finish();
};

main().catch((error) => {
  console.error(`Échec inattendu : ${error.message}`);
  process.exit(1);
});
