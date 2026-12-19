'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {makePilotSnapshot,requireRestaurantPaymentAccount,checkoutArguments,verifiedDirectPayment,refundArguments}=require('../utils/directRestaurantPilot');
const restaurantId='111111111111111111111111';
const orderId='222222222222222222222222';
const terms={orderId,restaurantId,subtotalMinor:2000,itemCount:2,deliveryMinor:450,currency:'EUR',chargeAccount:'acct_restaurant',testMode:true,
  clause:{restaurantId,currency:'EUR',version:'test-v1',food:{type:'per_item',minor:100},deliveryFeeMinor:0}};
test('each item clause credits only the fee on restaurant Checkout',()=>{
  const s=makePilotSnapshot(terms);
  const [p,o]=checkoutArguments(s,{successUrl:'https://preview.example/success',cancelUrl:'https://preview.example/cancel'});
  assert.equal(p.payment_intent_data.application_fee_amount,200);
  assert.equal(p.line_items[0].price_data.unit_amount,2450);
  assert.equal(p.customer,undefined);
  assert.equal(p.payment_intent_data.transfer_data,undefined);
  assert.equal(o.stripeAccount,'acct_restaurant');
});
test('delivery-only or mixed signed fees do not introduce a courier transfer',()=>{
  const s=makePilotSnapshot({...terms,clause:{...terms.clause,food:{type:'per_item',minor:0},deliveryFeeMinor:100}});
  assert.equal(s.feeMinor,100);
  assert.equal(s.totalMinor,2450);
});
test('percentage is calculated on food, rounded on integer cents',()=>{
  const s=makePilotSnapshot({...terms,subtotalMinor:2010,clause:{...terms.clause,food:{type:'percent',bps:250},deliveryFeeMinor:0}});
  assert.equal(s.feeMinor,50);
});
test('rejects missing/foreign/unversioned clauses and fee excess',()=>{
  for(const clause of [undefined,{...terms.clause,currency:'CHF'},{...terms.clause,restaurantId:orderId},{...terms.clause,version:null},{...terms.clause,deliveryFeeMinor:451},{...terms.clause,food:{type:'per_item',minor:1001}}]) {
    assert.throws(()=>makePilotSnapshot({...terms,clause}),/pilot_/);
  }
});
test('allows no fee only when versioned contract expressly says zero',()=>{
  const s=makePilotSnapshot({...terms,clause:{...terms.clause,food:{type:'per_item',minor:0}}});
  assert.equal(checkoutArguments(s,{})[0].payment_intent_data.application_fee_amount,undefined);
});
test('restaurant must be eligible and Stripe retains negative balance and fee responsibility',()=>{
  const a={id:'acct_restaurant',identity:{country:'FR'},dashboard:'full',defaults:{responsibilities:{fees_collector:'stripe',losses_collector:'stripe'}},configuration:{merchant:{capabilities:{card_payments:{status:'active'}}}}};
  assert.doesNotThrow(()=>requireRestaurantPaymentAccount(a,'acct_restaurant'));
  assert.throws(()=>requireRestaurantPaymentAccount(a,'acct_courier'),/wrong_stripe_account/);
  assert.throws(()=>requireRestaurantPaymentAccount({...a,configuration:{}},'acct_restaurant'),/cannot_charge/);
  assert.throws(()=>requireRestaurantPaymentAccount({...a,defaults:{responsibilities:{fees_collector:'stripe',losses_collector:'application'}}},'acct_restaurant'),/responsibilities_invalid/);
});
test('a payment must match stripe account, exact amount, fee, scope and test mode',()=>{
  const s=makePilotSnapshot(terms);
  const [params]=checkoutArguments(s,{});
  const intent={status:'succeeded',livemode:false,currency:'eur',amount_received:2450,application_fee_amount:200,metadata:params.metadata};
  assert.ok(verifiedDirectPayment(s,{account:'acct_restaurant',intent}));
  for(const altered of [{livemode:true},{application_fee_amount:199},{amount_received:2000},{metadata:{...intent.metadata,clauseVersion:'other'}},{status:'processing'}]){
    assert.equal(verifiedDirectPayment(s,{account:'acct_restaurant',intent:{...intent,...altered}}),false);
  }
  assert.equal(verifiedDirectPayment(s,{account:'acct_other',intent}),false);
});
test('full refund reverses the fee and is issued on the identical account',()=>{
  const s=makePilotSnapshot(terms);
  assert.deepEqual(refundArguments(s,'pi_test123'),[{payment_intent:'pi_test123',refund_application_fee:true},{stripeAccount:'acct_restaurant',idempotencyKey:'afroeat-direct-refund-'+orderId}]);
});
