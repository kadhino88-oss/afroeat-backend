'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {validateLiveMerchantSettlement}=require('../utils/liveMerchantSettlement');
const restaurantId='111111111111111111111111',ownerId='222222222222222222222222';
const live={NODE_ENV:'production',AFROEAT_LIVE_COMMERCE:'open',AFROEAT_LIVE_RESTAURANT_IDS:restaurantId,STRIPE_SECRET_KEY:'sk_live_fixture',STRIPE_WEBHOOK_SECRET:'whsec_fixture',MARKETPLACE_RATES_JSON:'{"EUR":{"commissionBps":1500,"courierPayoutBps":8000}}',STRIPE_CONNECT_PAYOUTS_ENABLED:'true',STRIPE_PLATFORM_COUNTRY:'CH',STRIPE_CONNECT_COUNTRIES:'CH,FR',STRIPE_CONNECT_CROSS_BORDER_COUNTRIES:'FR'};
const restaurant={_id:restaurantId,owner:ownerId,isActive:true,businessType:'restaurant',commercialActivatedAt:new Date(Date.now()-1000)};
const owner={_id:ownerId,role:'restaurant',accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true,countryCode:'FR',stripeConnectAccountId:'acct_fixture'};
const account={object:'account',type:'express',tos_acceptance:{service_agreement:'full',date:1800000000},id:'acct_fixture',country:'FR',details_submitted:true,payouts_enabled:true,capabilities:{transfers:'active'},metadata:{userId:ownerId,platform:'afroeat'},controller:{type:'application',is_controller:true,requirement_collection:'stripe',stripe_dashboard:{type:'express'},losses:{payments:'application'}},requirements:{currently_due:[],past_due:[],disabled_reason:null}};
function fixture(overrides={}) {
 const calls={restaurant:0,user:0,stripe:0};
 const deps={restaurantId,env:live,Restaurant:{findById:(id)=>{calls.restaurant++;assert.equal(id,restaurantId);return {select:()=>({lean:async()=>overrides.restaurant===null?null:{...restaurant,...overrides.restaurant}})};}},User:{findById:(id)=>{calls.user++;assert.equal(id,ownerId);return {select:()=>({lean:async()=>overrides.owner===null?null:{...owner,...overrides.owner}})};}},stripe:{accounts:{retrieve:async id=>{calls.stripe++;if(id===null)return {object:'account',id:'acct_Platform',country:'CH',details_submitted:true,charges_enabled:true,...overrides.platform};assert.equal(id,'acct_fixture');if(overrides.throwStripe)throw Error('fixture timeout');return {...account,...overrides.account};}}}};
 return {calls,deps:{...deps,...overrides.deps}};
}
test('LIVE gate requires legitimate current connected recipient, not stale flags',async()=>{
 const {calls,deps}=fixture();assert.equal(await validateLiveMerchantSettlement(deps),true);assert.deepEqual(calls,{restaurant:1,user:1,stripe:2});
});
test('actual platform country or own account destination mismatch blocks LIVE',async()=>{
 for(const platform of [{country:'FR'},{id:'acct_fixture'},{charges_enabled:false},{details_submitted:false}]){
  const f=fixture({platform});assert.equal(await validateLiveMerchantSettlement(f.deps),false);assert.equal(f.calls.stripe,2);
 }
});
test('staging test never makes Stripe or database checks',async()=>{
 const {calls,deps}=fixture({deps:{env:{NODE_ENV:'production',AFROEAT_ENV:'staging',STRIPE_SECRET_KEY:'sk_test_fixture'}}});
 assert.equal(await validateLiveMerchantSettlement(deps),true);assert.deepEqual(calls,{restaurant:0,user:0,stripe:0});
});
test('closed payout config and unlisted restaurant stop before database/Stripe',async()=>{
 for(const deps of [{env:{...live,STRIPE_CONNECT_PAYOUTS_ENABLED:'false'}},{restaurantId:'333333333333333333333333'},{env:{...live,AFROEAT_LIVE_RESTAURANT_IDS:''}},{stripe:null}]){
 const f=fixture({deps});assert.equal(await validateLiveMerchantSettlement(f.deps),false);assert.deepEqual(f.calls,{restaurant:0,user:0,stripe:0});
 }
});
test('inactive, no owner, unverified, no connected account and disallowed country fail before Stripe',async()=>{
 for(const x of [{restaurant:null},{restaurant:{isActive:false}},{restaurant:{commercialActivatedAt:undefined}},{restaurant:{commercialActivatedAt:'2026-01-01'}},{restaurant:{commercialActivatedAt:new Date(Date.now()+60000)}},{restaurant:{owner:null}},{restaurant:{businessType:'shop'}},{owner:null},{owner:{accountStatus:'suspended'}},{owner:{isIdentityVerified:false}},{owner:{isWorkAuthorized:false}},{owner:{stripeConnectAccountId:''}},{owner:{countryCode:'US'}},{deps:{env:{...live,STRIPE_CONNECT_CROSS_BORDER_COUNTRIES:''}}}]){
 const f=fixture(x);assert.equal(await validateLiveMerchantSettlement(f.deps),false,JSON.stringify(x));assert.equal(f.calls.stripe,0);
 }
});
test('fresh Stripe failure, transfer/payout disabled, mismatched identity or liability all block',async()=>{
 for(const x of [{throwStripe:true},{account:{id:'acct_other'}},{account:{details_submitted:false}},{account:{payouts_enabled:false}},{account:{capabilities:{transfers:'pending'}}},{account:{country:'CH'}},{account:{tos_acceptance:undefined}},{account:{tos_acceptance:{service_agreement:'recipient',date:1800000000}}},{account:{tos_acceptance:{service_agreement:'full'}}},{account:{object:'v2.core.account'}},{account:{metadata:{}}},{account:{metadata:{userId:'other',platform:'afroeat'}}},{account:{controller:{losses:{payments:'stripe'}}}},{account:{requirements:{currently_due:['x'],past_due:[],disabled_reason:null}}},{account:{requirements:{currently_due:[],past_due:['x'],disabled_reason:null}}},{account:{requirements:{currently_due:[],past_due:[],disabled_reason:'rejected'}}}]){
  const f=fixture(x);assert.equal(await validateLiveMerchantSettlement(f.deps),false,JSON.stringify(x));assert.equal(f.calls.stripe,1);
 }
});
test('new orders and both card channels invoke guard before Stripe customer/payment writes',()=>{
 const fs=require('node:fs'),path=require('node:path');
 const order=fs.readFileSync(path.join(__dirname,'../controllers/orderController.js'),'utf8');
 const payment=fs.readFileSync(path.join(__dirname,'../controllers/paymentController.js'),'utf8');
 assert.match(order,/await validateLiveMerchantSettlement\(\{restaurantId:restaurantExists\._id, Restaurant, User, stripe:stripeClient\}\)/);
 assert.equal([...payment.matchAll(/await validateLiveMerchantSettlement\([\s\S]*?const stripeCustomerId = await ensureStripeCustomer\(order\)/g)].length,2);
});
