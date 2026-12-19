'use strict';

const accountId = (id) => /^acct_[A-Za-z0-9]+$/.test(String(id || ''));
const safeMinor = (n) => Number.isSafeInteger(n) && n >= 0;
const insist = (condition, error) => {
  if (!condition) throw new Error(error);
};

// Called on server-priced integer EUR amounts only. Clause must come from a
// versioned agreement for the restaurant, never from a checkout request.
function makePilotSnapshot({orderId, restaurantId, subtotalMinor, itemCount, deliveryMinor, currency, chargeAccount, clause, testMode}) {
  insist(/^[a-f0-9]{24}$/i.test(orderId || ''), 'pilot_order_invalid');
  insist(/^[a-f0-9]{24}$/i.test(restaurantId || ''), 'pilot_restaurant_invalid');
  insist(currency === 'EUR' && clause?.currency === 'EUR' && clause?.restaurantId === restaurantId, 'pilot_clause_scope_invalid');
  insist(typeof clause.version === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(clause.version), 'pilot_clause_version_invalid');
  insist(safeMinor(subtotalMinor) && safeMinor(deliveryMinor) && safeMinor(itemCount) && itemCount > 0, 'pilot_amount_invalid');
  const totalMinor = subtotalMinor + deliveryMinor;
  insist(safeMinor(totalMinor) && totalMinor >= 50, 'pilot_total_invalid');
  insist(accountId(chargeAccount) && (testMode === true || testMode === false), 'pilot_destination_invalid');
  const food = clause.food;
  const deliveryFee = clause.deliveryFeeMinor;
  insist(safeMinor(deliveryFee), 'pilot_delivery_clause_missing');
  let foodFee;
  if (food?.type === 'per_item' && safeMinor(food.minor)) {
    foodFee = food.minor * itemCount;
  } else if (food?.type === 'percent' && safeMinor(food.bps) && food.bps <= 10000) {
    foodFee = Number((BigInt(subtotalMinor) * BigInt(food.bps) + 5000n) / 10000n);
  } else {
    throw new Error('pilot_food_clause_missing');
  }
  insist(safeMinor(foodFee) && foodFee <= subtotalMinor && deliveryFee <= deliveryMinor, 'pilot_fee_exceeds_component');
  const feeMinor = foodFee + deliveryFee;
  insist(feeMinor < totalMinor, 'pilot_fee_exceeds_charge');
  return Object.freeze({orderId, restaurantId, chargeAccount, totalMinor, feeMinor, clauseVersion:clause.version, currency:'eur', testMode});
}

function requireRestaurantPaymentAccount(account, expectedAccountId) {
  insist(accountId(expectedAccountId) && account?.id === expectedAccountId, 'pilot_wrong_stripe_account');
  insist(account?.identity?.country?.toLowerCase() === 'fr' && account.dashboard === 'full', 'pilot_merchant_scope_invalid');
  insist(account?.defaults?.responsibilities?.fees_collector === 'stripe' && account?.defaults?.responsibilities?.losses_collector === 'stripe', 'pilot_merchant_responsibilities_invalid');
  insist(account?.configuration?.merchant?.capabilities?.card_payments?.status === 'active', 'pilot_merchant_cannot_charge');
}

// Merge the standard Checkout return links and request signature outside this
// module. Never pass a platform customer ID to a connected-account Checkout.
function checkoutArguments(snapshot, {successUrl, cancelUrl}) {
  const metadata = {platform:'afroeat', pilot:'restaurant_direct', orderId:snapshot.orderId, restaurantId:snapshot.restaurantId, clauseVersion:snapshot.clauseVersion};
  return [{mode:'payment',payment_method_types:['card'],client_reference_id:snapshot.orderId,success_url:successUrl,cancel_url:cancelUrl,metadata,
    payment_intent_data:{metadata,...(snapshot.feeMinor ? {application_fee_amount:snapshot.feeMinor} : {})},
    line_items:[{quantity:1,price_data:{currency:snapshot.currency,unit_amount:snapshot.totalMinor,product_data:{name:'Commande AfroEat'}}}]},
  {stripeAccount:snapshot.chargeAccount,idempotencyKey:'afroeat-direct-'+snapshot.orderId}];
}

function verifiedDirectPayment(snapshot,{account,intent}) {
  return Boolean(account === snapshot.chargeAccount && intent?.livemode === !snapshot.testMode
    && intent?.metadata?.pilot === 'restaurant_direct' && intent?.metadata?.orderId === snapshot.orderId
    && intent?.metadata?.restaurantId === snapshot.restaurantId && intent?.metadata?.clauseVersion === snapshot.clauseVersion
    && intent?.status === 'succeeded' && intent?.currency === snapshot.currency && intent?.amount_received === snapshot.totalMinor
    && (intent?.application_fee_amount ?? 0) === snapshot.feeMinor);
}

function refundArguments(snapshot,paymentIntentId) {
  insist(/^pi_[A-Za-z0-9]+$/.test(paymentIntentId || ''), 'pilot_intent_invalid');
  return [{payment_intent:paymentIntentId,...(snapshot.feeMinor ? {refund_application_fee:true} : {})},
    {stripeAccount:snapshot.chargeAccount,idempotencyKey:'afroeat-direct-refund-'+snapshot.orderId}];
}

module.exports={makePilotSnapshot,requireRestaurantPaymentAccount,checkoutArguments,verifiedDirectPayment,refundArguments};
