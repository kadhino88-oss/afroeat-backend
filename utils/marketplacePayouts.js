'use strict';

const Order = require('../models/Order');
const User = require('../models/User');
const Restaurant = require('../models/Restaurant');
const { isMatchingPaymentIntent } = require('./paymentValidation');
const { isRealProduction } = require('./runtimeEnvironment');
const {performLiveDeliveredPayouts}=require('./liveDeliveredPayouts');
const { toMinorUnits } = require('./currency');
const { recordTransfer, recordTransferReversal, unixToDate } = require('./ledger');

const isConnectPayoutsEnabled = () => {
  if (
    String(process.env.STRIPE_CONNECT_PAYOUTS_ENABLED || '').trim().toLowerCase() !== 'true'
  ) {
    return false;
  }

  const secretKey = String(process.env.STRIPE_SECRET_KEY || '').trim();
  if (isRealProduction()) {
    return secretKey.startsWith('sk_live_');
  }

  // Local, test and staging environments must never send real-money transfers.
  return secretKey.startsWith('sk_test_');
};

const listCountryCodes = (value) => String(value || '')
  .split(',')
  .map((entry) => entry.trim().toUpperCase())
  .filter((entry) => /^[A-Z]{2}$/.test(entry));

const isTransferCountryAllowed = (countryCode, env = process.env) => {
  const country = String(countryCode || '').trim().toUpperCase();
  const platformCountry = String(env.STRIPE_PLATFORM_COUNTRY || '').trim().toUpperCase();
  const allowedCountries = listCountryCodes(env.STRIPE_CONNECT_COUNTRIES);
  const crossBorderCountries = listCountryCodes(env.STRIPE_CONNECT_CROSS_BORDER_COUNTRIES);

  if (!/^[A-Z]{2}$/.test(country) || !/^[A-Z]{2}$/.test(platformCountry)) return false;
  if (!allowedCountries.includes(country)) return false;
  return country === platformCountry || crossBorderCountries.includes(country);
};

const isPartialRefundCharge = (charge) => {
  const amount = Number(charge?.amount || 0);
  const refunded = Number(charge?.amount_refunded || 0);
  return Number.isFinite(amount) && Number.isFinite(refunded) &&
    amount > 0 && refunded > 0 && refunded < amount;
};

const getStripe = () => {
  const secretKey = String(process.env.STRIPE_SECRET_KEY || '').trim();
  if (!secretKey) throw new Error('STRIPE_SECRET_KEY est manquant.');
  return require('stripe')(secretKey);
};

// Montant de versement : strictement positif et entier sûr (sinon null).
const toStripeAmount = (amount, currency) => {
  const minorUnits = toMinorUnits(amount, currency);
  return Number.isSafeInteger(minorUnits) && minorUnits > 0 ? minorUnits : null;
};

const validatePayoutPaymentIntent = (order, intent) => {
  if (!isMatchingPaymentIntent({ order, paymentIntent: intent, toStripeAmount })) {
    return { valid: false, reason: 'payment_intent_mismatch', chargeId: null };
  }

  const chargeId = typeof intent.latest_charge === 'string'
    ? intent.latest_charge
    : intent.latest_charge?.id;

  if (!chargeId) {
    return { valid: false, reason: 'charge_missing', chargeId: null };
  }

  return { valid: true, reason: null, chargeId };
};

const isPartnerReadyForTransfers = (user) => {
  if (!user?.stripeConnectAccountId ||
      !user?.stripeConnectTransfersEnabled ||
      !user?.stripeConnectPayoutsEnabled) {
    return false;
  }
  return isTransferCountryAllowed(user.countryCode);
};

const getOrderRestaurantOwner = async (order) => {
  const restaurantId = order?.restaurant?._id || order?.restaurant;
  if (!restaurantId) return null;
  const restaurant = await Restaurant.findById(restaurantId).select('owner name');
  if (!restaurant?.owner) return null;
  // Country is required by the allow-list for cross-border transfers.
  return User.findById(restaurant.owner).select(
    '_id countryCode stripeConnectAccountId stripeConnectTransfersEnabled stripeConnectPayoutsEnabled'
  );
};

const markReconciliationRequired = async (order, message) => {
  order.payoutStatus = 'reconciliation_required';
  order.payoutError = String(message || 'Rapprochement manuel requis.').slice(0, 500);
  order.payoutUpdatedAt = new Date();
  await order.save();
};

const createTransfer = async ({ order, stripe, owner, amount, kind, chargeId }) => {
  if (amount <= 0) return null;
  const destination = owner?.stripeConnectAccountId;
  if (!destination || !isPartnerReadyForTransfers(owner)) {
    throw new Error('Le compte de versement ' + kind + ' n’est pas activé.');
  }

  const amountMinor = toStripeAmount(amount, order.currency);
  if (!amountMinor) {
    throw new Error('Le montant ou la devise du versement ' + kind + ' est invalide.');
  }

  const field = kind === 'restaurant' ? 'stripeRestaurantTransferId' : 'stripeCourierTransferId';
  if (order[field]) return order[field];

  const transfer = await stripe.transfers.create(
    {
      amount: amountMinor,
      currency: String(order.currency || '').toLowerCase(),
      destination,
      source_transaction: chargeId,
      transfer_group: 'afroeat_order_' + order._id.toString(),
      metadata: {
        orderId: order._id.toString(),
        payoutType: kind,
        platform: 'afroeat',
      },
    },
    { idempotencyKey: 'afroeat_' + kind + '_transfer_' + order._id.toString() }
  );

  // Ledger avant la sauvegarde de la commande : le mouvement Stripe a eu lieu quoi qu'il arrive ensuite.
  await recordTransfer(order, kind, transfer.id, { amountMinor, occurredAt: unixToDate(transfer.created) });
  order[field] = transfer.id;
  order.payoutUpdatedAt = new Date();
  await order.save();
  return transfer.id;
};

const TRANSFER_KINDS = [
  ['restaurant', 'stripeRestaurantTransferId', 'stripeRestaurantReversalId'],
  ['courier', 'stripeCourierTransferId', 'stripeCourierReversalId'],
];

// Litige perdu (charge.dispute.closed, statut « lost ») : les fonds sont repris à la plateforme.
// - aucun transfert Connect effectué : le versement est simplement annulé (aucun appel Stripe) ;
// - transferts effectués : réversion Stripe (même clé d'idempotence que la réversion de remboursement,
//   stable par transfert) si les versements Connect sont activés ;
// - tout échec (solde insuffisant…) ne lève jamais : la commande passe en `reconciliation_required`
//   avec le motif, pour traitement administrateur. Rejouable sans double réversion.
// A durable attempt is not proof that Stripe did or did not create a transfer.
// On refunds/disputes, do not announce full reversal while an unknown live
// movement remains; known transfer references retain their existing reversal path.
const hasUnknownLiveTransferAttempt = async (order) => {
  if(!isRealProduction())return false;
  try {
    const fresh=await Order.findById(order._id).select('+liveRestaurantTransferAttemptAt +liveCourierTransferAttemptAt');
    if(!fresh)return true;
    return [['liveRestaurantTransferAttemptAt','stripeRestaurantTransferId'],['liveCourierTransferAttemptAt','stripeCourierTransferId']]
      .some(([attempt,field])=>Boolean(fresh[attempt]&&!fresh[field])||String(fresh[field]||'')!==String(order[field]||''));
  }catch{return true;}
};
const markUnknownMovement = async (order) => {
  await markReconciliationRequired(order,'Tentative de transfert LIVE non attestée : contrôler Stripe avant de clore le rapprochement.');
  return {success:false,reason:'transfer_attempt_unconfirmed'};
};

const handleLostDisputePayout = async (order) => {
  if (order.payoutStatus === 'manually_reconciled') {
    return { success: true, reason: 'manually_reconciled' };
  }

  const unknownMovement=await hasUnknownLiveTransferAttempt(order);
  const transfers = TRANSFER_KINDS.filter(([, transferField]) => order[transferField]);
  const pending = transfers.filter(([, , reversalField]) => !order[reversalField]);

  if (order.payoutStatus === 'processing') {
    // Un versement est peut-être en cours de création : ne rien annuler à l'aveugle.
    await markReconciliationRequired(
      order,
      'Litige Stripe perdu pendant un versement en cours : vérification manuelle requise.'
    );
    return { success: false, reason: 'payout_in_progress' };
  }

  if (!pending.length) {
    if(unknownMovement)return markUnknownMovement(order);
    if (order.payoutStatus === 'reversed') return { success: true, reason: 'already_reversed' };
    order.payoutStatus = 'reversed';
    order.payoutError = transfers.length
      ? ''
      : 'Litige Stripe perdu : versement annulé (aucun transfert effectué).';
    order.payoutUpdatedAt = new Date();
    await order.save();
    return { success: true, reason: transfers.length ? 'reversed' : 'payout_cancelled' };
  }

  if (!isConnectPayoutsEnabled()) {
    await markReconciliationRequired(
      order,
      'Litige Stripe perdu : transferts à réverser manuellement (versements Connect désactivés).'
    );
    return { success: false, reason: 'connect_disabled' };
  }

  try {
    const stripe = getStripe();
    for (const [kind, transferField, reversalField] of pending) {
      const reversal = await stripe.transfers.createReversal(
        order[transferField],
        {
          metadata: {
            orderId: order._id.toString(), payoutType: kind, platform: 'afroeat', reason: 'dispute_lost',
          },
        },
        { idempotencyKey: 'afroeat_' + kind + '_reversal_' + order._id.toString() }
      );
      await recordTransferReversal(order, kind, reversal.id, {
        amountMinor: reversal.amount, occurredAt: unixToDate(reversal.created),
      });
      order[reversalField] = reversal.id;
      order.payoutUpdatedAt = new Date();
      await order.save();
    }
    if(unknownMovement||await hasUnknownLiveTransferAttempt(order))return markUnknownMovement(order);
    order.payoutStatus = 'reversed';
    order.payoutError = '';
    order.payoutUpdatedAt = new Date();
    await order.save();
    return { success: true, reason: 'reversed' };
  } catch (error) {
    await markReconciliationRequired(
      order,
      'Litige Stripe perdu : réversion de transfert impossible (' +
        (error?.code || error?.type || 'erreur Stripe') + ') : traitement admin requis.'
    );
    console.error('STRIPE DISPUTE REVERSAL ERROR =>', {
      orderId: String(order._id), code: error?.code, type: error?.type,
    });
    return { success: false, reason: 'reversal_failed' };
  }
};

const createDeliveredOrderTransfers = async (orderId) => {
  if (!isConnectPayoutsEnabled()) return { skipped: true, reason: 'connect_disabled' };

  const order = await Order.findById(orderId);
  if (!order) return { skipped: true, reason: 'order_missing' };
  if (order.status !== 'Livrée') return { skipped: true, reason: 'not_delivered' };
  if (order.marketplaceSplitCalculated !== true) {
    await markReconciliationRequired(
      order,
      'Commande historique sans répartition marketplace vérifiée : contrôle manuel requis.'
    );
    return { success: false, reason: 'marketplace_split_missing' };
  }
  if (order.payoutStatus === 'manually_reconciled') {
    return { success: true, payoutStatus: order.payoutStatus };
  }
  if (order.stripeDisputeLostAt) return handleLostDisputePayout(order);
  if (order.paymentMethod === 'cash') {
    order.payoutStatus = 'not_applicable';
    order.payoutError = 'Commande encaissée en espèces : règlement hors Stripe à rapprocher.';
    order.payoutUpdatedAt = new Date();
    await order.save();
    return { skipped: true, reason: 'cash_order' };
  }
  if (order.payoutStatus === 'reversed') return { skipped: true, reason: 'already_reversed' };

  if (order.paymentStatus === 'Remboursé') {
    if(await hasUnknownLiveTransferAttempt(order))return markUnknownMovement(order);
    if (order.stripeRestaurantTransferId || order.stripeCourierTransferId) {
      await markReconciliationRequired(order, 'Remboursement confirmé : les transferts doivent être réversés.');
      return { success: false, reason: 'refund_reversal_required' };
    }
    order.payoutStatus = 'reversed';
    order.payoutError = '';
    order.payoutUpdatedAt = new Date();
    await order.save();
    return { success: true, reason: 'refunded_before_transfer' };
  }
  if (order.stripeDisputeId && !order.stripeDisputeClosedAt) {
    await markReconciliationRequired(order, 'Litige Stripe ouvert : versement suspendu jusqu’au rapprochement.');
    return { success: false, reason: 'open_dispute' };
  }
  if (Number(order.stripeAmountRefunded || 0) > 0) {
    await markReconciliationRequired(order, 'Remboursement partiel enregistré : versement suspendu pour rapprochement manuel.');
    return { success: false, reason: 'partial_refund' };
  }
  if (!['card', 'stripe_checkout'].includes(order.paymentMethod) || order.paymentStatus !== 'Payé') {
    await markReconciliationRequired(order, 'Commande livrée sans paiement carte confirmé.');
    return { success: false, reason: 'payment_not_confirmed' };
  }
  if (order.payoutStatus === 'transferred') {
    return { success: true, payoutStatus: order.payoutStatus };
  }

  try {
    if(isRealProduction())return await performLiveDeliveredPayouts({Order,Restaurant,User,stripe:getStripe(),orderId:order._id,
      toStripeAmount,validatePayoutPaymentIntent,recordTransfer,unixToDate,env:process.env});
    const restaurantOwner = await getOrderRestaurantOwner(order);
    const courier = order.deliveryPerson
      ? await User.findById(order.deliveryPerson).select(
          '_id countryCode stripeConnectAccountId stripeConnectTransfersEnabled stripeConnectPayoutsEnabled'
        )
      : null;

    if (Number(order.restaurantEarning || 0) > 0 && !isPartnerReadyForTransfers(restaurantOwner)) {
      throw new Error('Le compte de versement du restaurant n’est pas activé.');
    }
    if (Number(order.driverEarning || 0) > 0 && !isPartnerReadyForTransfers(courier)) {
      throw new Error('Le compte de versement du livreur n’est pas activé.');
    }
    if (!order.stripePaymentIntentId) throw new Error('PaymentIntent absent pour cette commande.');

    const stripe = getStripe();
    const intent = await stripe.paymentIntents.retrieve(order.stripePaymentIntentId, {
      expand: ['latest_charge'],
    });
    const paymentCheck = validatePayoutPaymentIntent(order, intent);
    if (!paymentCheck.valid) {
      throw new Error(
        paymentCheck.reason === 'charge_missing'
          ? 'Charge Stripe introuvable pour cette commande.'
          : 'Le paiement Stripe ne correspond pas à la commande, au montant ou à la devise enregistrés.'
      );
    }
    const { chargeId } = paymentCheck;

    order.payoutStatus = 'processing';
    order.payoutError = '';
    order.payoutUpdatedAt = new Date();
    await order.save();

    await createTransfer({
      order, stripe, owner: restaurantOwner,
      amount: Number(order.restaurantEarning || 0), kind: 'restaurant', chargeId,
    });
    await createTransfer({
      order, stripe, owner: courier,
      amount: Number(order.driverEarning || 0), kind: 'courier', chargeId,
    });

    order.payoutStatus = order.stripeRestaurantTransferId || order.stripeCourierTransferId
      ? 'transferred'
      : 'not_applicable';
    order.payoutError = '';
    order.payoutUpdatedAt = new Date();
    await order.save();
    return { success: true, payoutStatus: order.payoutStatus };
  } catch (error) {
    if(isRealProduction()){
      const code=/^[A-Z][A-Z0-9_]{2,80}$/.test(String(error?.code||''))?error.code:'LIVE_TRANSFER_UNCONFIRMED';
      await markReconciliationRequired(order,'Contrôle manuel du versement LIVE requis ('+code+').');
      console.error('STRIPE_CONNECT_LIVE_TRANSFER_UNCONFIRMED', {code});
      return {success:false,reason:'transfer_failed'};
    }
    await markReconciliationRequired(order, error?.message);
    console.error('STRIPE CONNECT TRANSFER ERROR =>', {
      orderId: String(order._id), message: error?.message, code: error?.code,
    });
    return { success: false, reason: 'transfer_failed' };
  }
};

const reverseOrderTransfers = async (order, charge) => {
  if (order.payoutStatus === 'manually_reconciled') {
    return { success: true, reason: 'manually_reconciled' };
  }
  if (isPartialRefundCharge(charge)) {
    await markReconciliationRequired(
      order,
      'Remboursement partiel : les transferts doivent être rapprochés manuellement.'
    );
    return { success: false, reason: 'partial_refund' };
  }

  const unknownMovement=await hasUnknownLiveTransferAttempt(order);
  if (!order.stripeRestaurantTransferId && !order.stripeCourierTransferId) {
    if(unknownMovement)return markUnknownMovement(order);
    order.payoutStatus = 'reversed';
    order.payoutError = '';
    order.payoutUpdatedAt = new Date();
    await order.save();
    return { success: true };
  }

  try {
    const stripe = getStripe();
    for (const [field, reversalField, kind] of [
      ['stripeRestaurantTransferId', 'stripeRestaurantReversalId', 'restaurant'],
      ['stripeCourierTransferId', 'stripeCourierReversalId', 'courier'],
    ]) {
      if (!order[field] || order[reversalField]) continue;
      const reversal = await stripe.transfers.createReversal(
        order[field],
        { metadata: { orderId: order._id.toString(), payoutType: kind, platform: 'afroeat' } },
        { idempotencyKey: 'afroeat_' + kind + '_reversal_' + order._id.toString() }
      );
      await recordTransferReversal(order, kind, reversal.id, {
        amountMinor: reversal.amount, occurredAt: unixToDate(reversal.created),
      });
      order[reversalField] = reversal.id;
      order.payoutUpdatedAt = new Date();
      await order.save();
    }
    if(unknownMovement||await hasUnknownLiveTransferAttempt(order))return markUnknownMovement(order);
    order.payoutStatus = 'reversed';
    order.payoutError = '';
    order.payoutUpdatedAt = new Date();
    await order.save();
    return { success: true };
  } catch (error) {
    await markReconciliationRequired(
      order,
      'Réversion de transfert à reprendre : ' + (error?.message || 'erreur Stripe')
    );
    console.error('STRIPE CONNECT REVERSAL ERROR =>', {
      orderId: String(order._id), message: error?.message, code: error?.code,
    });
    return { success: false, reason: 'reversal_failed' };
  }
};

const reconcileOrderPayout = async (orderId) => {
  const order = await Order.findById(orderId);
  if (!order) return { success: false, reason: 'order_missing' };
  if (order.status !== 'Livrée') return { success: false, reason: 'not_delivered' };
  if (order.payoutStatus === 'manually_reconciled') {
    return { success: true, payoutStatus: order.payoutStatus };
  }
  if (order.stripeDisputeId && !order.stripeDisputeClosedAt) {
    await markReconciliationRequired(order, 'Litige Stripe ouvert : examen manuel requis.');
    return { success: false, reason: 'open_dispute' };
  }
  if (order.stripeDisputeLostAt) return handleLostDisputePayout(order);
  if (order.paymentStatus === 'Remboursé') {
    if (!order.stripePaymentIntentId) {
      await markReconciliationRequired(order, 'PaymentIntent absent pour réverser les transferts remboursés.');
      return { success: false, reason: 'payment_intent_missing' };
    }
    try {
      const stripe = getStripe();
      const intent = await stripe.paymentIntents.retrieve(order.stripePaymentIntentId, {
        expand: ['latest_charge'],
      });
      const charge = typeof intent.latest_charge === 'string'
        ? await stripe.charges.retrieve(intent.latest_charge)
        : intent.latest_charge;
      if (!charge) throw new Error('Charge Stripe introuvable.');
      return reverseOrderTransfers(order, charge);
    } catch (error) {
      await markReconciliationRequired(
        order,
        'Impossible de récupérer le remboursement Stripe : ' + (error?.message || 'erreur')
      );
      return { success: false, reason: 'refund_lookup_failed' };
    }
  }
  return createDeliveredOrderTransfers(order._id);
};

const flagOrderDispute = async (paymentIntentId, disputeId) => {
  const order = await Order.findOne({ stripePaymentIntentId: paymentIntentId });
  if (!order) return null;
  order.payoutStatus = 'reconciliation_required';
  order.stripeDisputeId = String(disputeId || '');
  order.stripeDisputeClosedAt = null;
  order.payoutError = ('Litige Stripe à examiner : ' + String(disputeId || '')).slice(0, 500);
  order.payoutUpdatedAt = new Date();
  await order.save();
  return order;
};

module.exports = {
  isConnectPayoutsEnabled,
  isTransferCountryAllowed,
  isPartnerReadyForTransfers,
  createDeliveredOrderTransfers,
  reverseOrderTransfers,
  reconcileOrderPayout,
  flagOrderDispute,
  handleLostDisputePayout,
  toStripeAmount,
  isPartialRefundCharge,
  validatePayoutPaymentIntent,
};
