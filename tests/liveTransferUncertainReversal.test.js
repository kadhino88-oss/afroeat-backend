'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createPaymentHarness}=require('./helpers/paymentHarness');
const h=createPaymentHarness();
const {stripe}=h;
const Order=require('../models/Order');
const {reverseOrderTransfers,handleLostDisputePayout}=require('../utils/marketplacePayouts');
const {buildRetryQuery}=require('../utils/payoutRetry');
test.beforeEach(t=>{
 const env={NODE_ENV:'production',AFROEAT_ENV:'live',STRIPE_SECRET_KEY:'sk_live_fixture',STRIPE_CONNECT_PAYOUTS_ENABLED:'true'};
 for(const [k,v] of Object.entries(env)){const prior=process.env[k];process.env[k]=v;t.after(()=>{if(prior===undefined)delete process.env[k];else process.env[k]=prior});}
 t.mock.method(console,'error',()=>{});
});
test('refund without refs but durable unconfirmed LIVE attempt never says reversed',async t=>{
 const order={_id:h.ORDER_ID,payoutStatus:'reconciliation_required',save:async()=>{}};
 t.mock.method(Order,'findById',()=>({select:async()=>({liveRestaurantTransferAttemptAt:new Date()})}));
 const result=await reverseOrderTransfers(order,{amount:1000,amount_refunded:1000});
 assert.deepEqual(result,{success:false,reason:'transfer_attempt_unconfirmed'});assert.equal(order.payoutStatus,'reconciliation_required');
});
test('known transfer remains reversible on lost dispute, unknown second attempt keeps manual reconciliation',async t=>{
 const order={_id:h.ORDER_ID,payoutStatus:'reconciliation_required',stripeRestaurantTransferId:'tr_known',stripeCourierTransferId:null,save:async()=>{}};
 t.mock.method(Order,'findById',()=>({select:async()=>({stripeRestaurantTransferId:'tr_known',liveCourierTransferAttemptAt:new Date()})}));
 const calls=[];stripe.transfers={createReversal:async(id,params,opts)=>{calls.push({id,opts});return {id:'trr_known',amount:700,created:1800000000}}};
 const result=await handleLostDisputePayout(order);assert.equal(result.reason,'transfer_attempt_unconfirmed');assert.equal(order.stripeRestaurantReversalId,'trr_known');assert.equal(order.payoutStatus,'reconciliation_required');assert.equal(calls.length,1);
 assert.equal(calls[0].opts.idempotencyKey,'afroeat_restaurant_reversal_'+h.ORDER_ID);
});
test('cron only includes stale processing LIVE with durable plan; TEST selection unchanged',()=>{
 const now=1800000000000;
 const live=buildRetryQuery({env:{NODE_ENV:'production'},now});
 assert.equal(live.payoutStatus,undefined);assert.deepEqual(live.$and[0].$or[1],{payoutStatus:'processing',livePayoutPlanHash:{$type:'string'},payoutUpdatedAt:{$lt:new Date(now-300000)}});
 const sandbox=buildRetryQuery({env:{NODE_ENV:'production',AFROEAT_ENV:'staging',STRIPE_SECRET_KEY:'sk_test_fixture'},now});
 assert.deepEqual(sandbox.payoutStatus,{$in:['pending','reconciliation_required']});assert.equal(sandbox.$and,undefined);
});
