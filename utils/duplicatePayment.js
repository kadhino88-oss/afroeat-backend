'use strict';

/**
 * Double paiement d'une même commande (deux onglets, mobile + web, deux sessions Checkout ouvertes…).
 * Seul UN paiement fait passer la commande à « Payé » ; tout autre paiement réussi qui correspond pourtant à cette
 * commande (même commande, même client, même montant, même devise) est remboursé automatiquement, avec une clé
 * d'idempotence propre à ce paiement. Le paiement qui a payé la commande n'est jamais touché.
 *
 * Volontairement prudent : en cas de doute (commande non payée, paiement qui ne correspond pas, même paiement),
 * on ne rembourse rien. Le ledger n'enregistre ni la charge ni le remboursement de ce doublon (une seule charge
 * par commande dans le ledger) : le solde reste cohérent.
 */
const { expectedPaymentDetails } = require('./paymentValidation');

const piIdOf = (value) => (typeof value === 'string' ? value : value?.id || '');

// Identifiant du PaymentIntent d'un paiement réussi qui correspond bien à cette commande, sinon ''.
const matchingPaymentIntentId = ({ order, paymentIntent, checkoutSession, toStripeAmount }) => {
  const expected = expectedPaymentDetails(order, toStripeAmount);
  if (!expected.orderId || !expected.userId || !Number.isSafeInteger(expected.amount) || expected.amount <= 0) return '';

  if (paymentIntent) {
    const ok = paymentIntent.status === 'succeeded'
      && paymentIntent.id
      && paymentIntent.metadata?.orderId === expected.orderId
      && paymentIntent.metadata?.userId === expected.userId
      && paymentIntent.amount === expected.amount
      && String(paymentIntent.currency || '').toLowerCase() === expected.currency;
    return ok ? String(paymentIntent.id) : '';
  }

  if (checkoutSession) {
    const sessionOrderId = checkoutSession.metadata?.orderId || checkoutSession.client_reference_id;
    const ok = checkoutSession.mode === 'payment'
      && checkoutSession.payment_status === 'paid'
      && sessionOrderId === expected.orderId
      && checkoutSession.metadata?.userId === expected.userId
      && checkoutSession.amount_total === expected.amount
      && String(checkoutSession.currency || '').toLowerCase() === expected.currency;
    return ok ? String(piIdOf(checkoutSession.payment_intent)) : '';
  }
  return '';
};

/**
 * @returns {Promise<{refunded:boolean, failed?:boolean, reason?:string, paymentIntentId?:string, refundId?:string}>}
 */
const refundDuplicatePayment = async ({ order, paymentIntent = null, checkoutSession = null, stripe, toStripeAmount }) => {
  if (!order || !stripe || typeof toStripeAmount !== 'function') return { refunded: false, reason: 'inputs' };
  // Seule une commande déjà payée (ou remboursée) par un AUTRE paiement peut avoir un doublon.
  if (!['Payé', 'Remboursé'].includes(order.paymentStatus)) return { refunded: false, reason: 'order_not_paid' };

  const candidate = matchingPaymentIntentId({ order, paymentIntent, checkoutSession, toStripeAmount });
  if (!candidate) return { refunded: false, reason: 'payment_does_not_match_order' };

  // Garde-fou : sans PaymentIntent connu sur la commande, on ne sait pas quel paiement est le bon.
  const orderIntentId = String(order.stripePaymentIntentId || '');
  if (!orderIntentId) return { refunded: false, reason: 'order_payment_unknown' };
  if (candidate === orderIntentId) return { refunded: false, reason: 'same_payment' };

  try {
    const refund = await stripe.refunds.create(
      {
        payment_intent: candidate,
        reason: 'duplicate',
        metadata: { orderId: String(order._id), kind: 'duplicate_payment' },
      },
      { idempotencyKey: `duplicate_payment_${candidate}` }
    );
    return { refunded: true, paymentIntentId: candidate, refundId: refund?.id };
  } catch (error) {
    if (error?.code === 'charge_already_refunded') return { refunded: true, alreadyRefunded: true, paymentIntentId: candidate };
    return { refunded: false, failed: true, reason: error?.code || error?.type || 'stripe_error', paymentIntentId: candidate };
  }
};

module.exports = { refundDuplicatePayment, matchingPaymentIntentId };
