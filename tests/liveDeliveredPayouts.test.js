'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const mongoose=require('mongoose');
const {performLiveDeliveredPayouts,readGroup}=require('../utils/liveDeliveredPayouts');
const {validLiveRecipient,idOf}=require('../utils/livePayoutEligibility');
const {toStripeAmount,validatePayoutPaymentIntent}=require('../utils/marketplacePayouts');
const RID='111111111111111111111111',MID='222222222222222222222222',DID='333333333333333333333333',OID='444444444444444444444444',CID='555555555555555555555555';
const env={NODE_ENV:'production',STRIPE_SECRET_KEY:'sk_live_fixture',STRIPE_PLATFORM_COUNTRY:'CH',STRIPE_CONNECT_COUNTRIES:'CH,FR',STRIPE_CONNECT_CROSS_BORDER_COUNTRIES:'FR',AFROEAT_LIVE_RESTAURANT_IDS:RID};
const account=(id,user,country)=>({object:'account',type:'express',id,country,metadata:{userId:user,platform:'afroeat'},details_submitted:true,payouts_enabled:true,capabilities:{transfers:'active'},
 controller:{type:'application',is_controller:true,requirement_collection:'stripe',stripe_dashboard:{type:'express'},losses:{payments:'application'}},
 requirements:{currently_due:[],past_due:[],disabled_reason:null},tos_acceptance:{service_agreement:'full',date:1800000000}});
function fixture(overrides={}){
 const order={_id:OID,user:CID,restaurant:RID,deliveryPerson:DID,restaurantEarning:7,driverEarning:2,totalPrice:10,currency:'EUR',status:'Livrée',paymentStatus:'Payé',paymentMethod:'card',marketplaceSplitCalculated:true,payoutStatus:'pending',payoutUpdatedAt:null,stripePaymentIntentId:'pi_fixture',...overrides.order};
 const merchant={_id:MID,role:'restaurant',accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true,countryCode:'FR',stripeConnectAccountId:'acct_Merchant'};
 const courier={_id:DID,role:'livreur',accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true,countryCode:'CH',stripeConnectAccountId:'acct_Courier'};
 const users={[MID]:merchant,[DID]:courier};
 const accounts={acct_Merchant:account('acct_Merchant',MID,'FR'),acct_Courier:account('acct_Courier',DID,'CH')};
 const charge={object:'charge',id:'ch_fixture',payment_intent:'pi_fixture',livemode:true,paid:true,captured:true,refunded:false,disputed:false,amount_refunded:0,amount:1000,amount_captured:1000,currency:'eur',on_behalf_of:null,transfer_data:null,...overrides.charge};
 const intent={object:'payment_intent',id:'pi_fixture',status:'succeeded',metadata:{orderId:OID,userId:CID},amount:1000,amount_received:1000,currency:'eur',livemode:true,on_behalf_of:null,latest_charge:charge,...overrides.intent};
 const state={order,users,accounts,charge,intent,platform:{object:'account',id:'acct_Platform',country:'CH',details_submitted:true,charges_enabled:true},transfers:[],creates:[],reads:[],ledger:[],listError:false,hasMore:false,failCreate:null,failLedger:false,afterCreate:null};
 const Order={
  findById:()=>({select:async()=>({...order})}),
  findOneAndUpdate:async(filter,update)=>{
   assert.equal(filter._id,OID);
   if('restaurant' in filter){assert.equal(filter.restaurant,order.restaurant);assert.equal(filter.deliveryPerson,order.deliveryPerson);assert.equal(filter.stripePaymentIntentId,order.stripePaymentIntentId);assert.equal(filter.restaurantEarning,order.restaurantEarning);assert.equal(filter.driverEarning,order.driverEarning);}
   for(const key of ['livePayoutPlanHash','liveRestaurantTransferAttemptAt','liveCourierTransferAttemptAt','stripeRestaurantTransferId','stripeCourierTransferId']){
    if(!(key in filter))continue;
    const condition=filter[key],value=order[key]??null;
    if(condition?.$in){if(!condition.$in.includes(value))return null;}
    else if(condition!==value)return null;
   }
   Object.assign(order,update.$set);return {...order};
  }
 };
 const stripe={
  accounts:{retrieve:async id=>{state.reads.push(id);if(id===null)return structuredClone(state.platform);if(!accounts[id])throw Error('missing');return structuredClone(accounts[id]);}},
  paymentIntents:{retrieve:async()=>structuredClone(intent)},charges:{retrieve:async()=>structuredClone(charge)},
  transfers:{list:async opts=>{assert.deepEqual(opts,{transfer_group:'afroeat_order_'+OID,limit:100});if(state.listError)throw Error('fixture offline');return {object:'list',data:structuredClone(state.transfers),has_more:state.hasMore};},
    create:async (params,opts)=>{
      state.creates.push({params,opts});
      assert.equal(opts.idempotencyKey,'afroeat_'+params.metadata.payoutType+'_transfer_'+OID);
      const transfer={object:'transfer',id:params.metadata.payoutType==='restaurant'?'tr_Merchant':'tr_Courier',livemode:true,reversed:false,amount_reversed:0,created:1800000000,...params};
      if(state.failCreate==='before')throw Error('fixture uncertain');
      state.transfers.push(transfer);
      if(state.afterCreate)state.afterCreate(params.metadata.payoutType,state);
      if(state.failCreate==='after')throw Error('fixture response lost');
      return structuredClone(transfer);
    }}
 };
 const deps={Order,Restaurant:{findById:()=>({select:()=>({lean:async()=>({_id:RID,owner:MID,isActive:true,businessType:'restaurant'})})})},
 User:{findById:id=>({select:()=>({lean:async()=>structuredClone(users[id])})})},stripe,orderId:OID,toStripeAmount,validatePayoutPaymentIntent,env:overrides.env||env,
 recordTransfer:async (_o,kind,id)=>{state.ledger.push({kind,id});return {status:state.failLedger?'error':'recorded'};},unixToDate:()=>new Date()};
 return {state,deps};
}
test('v1 explicit full agreement required cross-border, domestic not inferred; ObjectId bindings normalized',()=>{
 const f=fixture(),u=f.state.users[MID],a=f.state.accounts.acct_Merchant;
 assert.equal(idOf(new mongoose.Types.ObjectId(MID)),MID);
 assert.equal(validLiveRecipient(u,'restaurant',a,env),true);
 for(const bad of [{...a,tos_acceptance:undefined},{...a,tos_acceptance:{service_agreement:'recipient',date:1800000000}},{...a,tos_acceptance:{service_agreement:'full'}},{...a,object:'v2.core.account'},{...a,controller:{...a.controller,losses:{payments:'stripe'}}},{...a,controller:{...a.controller,is_controller:false}}]){
  assert.equal(validLiveRecipient(u,'restaurant',bad,env),false);
 }
 assert.equal(validLiveRecipient(f.state.users[DID],'courier',{...f.state.accounts.acct_Courier,tos_acceptance:undefined},env),true);
});
test('LIVE two beneficiaries refreshed before each movement and both exact transfers stored',async()=>{
 const f=fixture();const result=await performLiveDeliveredPayouts(f.deps);assert.deepEqual(result,{success:true,payoutStatus:'transferred'});
 assert.equal(f.state.creates.length,2);assert.equal(f.state.order.stripeRestaurantTransferId,'tr_Merchant');assert.equal(f.state.order.stripeCourierTransferId,'tr_Courier');
 assert.ok(f.state.order.livePayoutPlanHash);assert.ok(f.state.order.liveRestaurantTransferAttemptAt);assert.ok(f.state.order.liveCourierTransferAttemptAt);
 assert.ok(f.state.reads.filter(id=>id==='acct_Merchant').length>=3);assert.ok(f.state.reads.filter(id=>id==='acct_Courier').length>=3);
});
test('cross-border contract unknown, on_behalf_of, payment mismatch and beneficiary failures cause zero transfers',async()=>{
 for(const mutate of [
  s=>delete s.accounts.acct_Merchant.tos_acceptance,
  s=>s.accounts.acct_Courier.metadata.userId='wrong',
  s=>s.accounts.acct_Merchant.requirements.currently_due=['x'],
  s=>s.users[DID].accountStatus='suspended',
  s=>s.intent.on_behalf_of='acct_Merchant',
  s=>delete s.charge.on_behalf_of,
  s=>s.charge.amount_refunded=10,
  s=>s.intent.transfer_data={destination:'acct_Merchant'},
  s=>s.intent.livemode=false,
  s=>s.platform.country='FR',
  s=>s.platform.id='acct_Merchant',
  s=>s.accounts.acct_Merchant.controller.losses.payments='stripe'
 ]){const f=fixture();mutate(f.state);await assert.rejects(performLiveDeliveredPayouts(f.deps));assert.equal(f.state.creates.length,0);}
});
test('between first and second, fresh account mismatch or changed owner stops second transfer',async()=>{
 for(const mutate of [s=>s.accounts.acct_Courier.metadata.userId='wrong',s=>s.accounts.acct_Merchant.payouts_enabled=false,s=>{s.users[DID].stripeConnectAccountId='acct_Replacement';s.accounts.acct_Replacement=account('acct_Replacement',DID,'CH');}]){
  const f=fixture();f.state.afterCreate=(kind,s)=>{if(kind==='restaurant')mutate(s);};
  await assert.rejects(performLiveDeliveredPayouts(f.deps));assert.equal(f.state.creates.length,1);assert.equal(f.state.order.stripeRestaurantTransferId,'tr_Merchant');assert.equal(f.state.order.stripeCourierTransferId,undefined);
 }
});
test('incomplete pagination, network error and mismatched existing group forbid all new movement',async()=>{
 for(const mutate of [s=>s.hasMore=true,s=>s.listError=true,s=>s.transfers.push({object:'transfer',id:'tr_foreign',metadata:{payoutType:'restaurant'}})]){
  const f=fixture();mutate(f.state);await assert.rejects(performLiveDeliveredPayouts(f.deps));assert.equal(f.state.creates.length,0);
 }
});
test('lost response with provider movement recovers exact reference and never repeats first transfer',async()=>{
 const f=fixture();f.state.failCreate='after';await assert.rejects(performLiveDeliveredPayouts(f.deps));assert.equal(f.state.creates.length,1);assert.equal(f.state.order.stripeRestaurantTransferId,undefined);
 f.state.failCreate=null;const result=await performLiveDeliveredPayouts(f.deps);assert.equal(result.payoutStatus,'transferred');assert.equal(f.state.creates.length,2);
 assert.equal(f.state.creates.filter(x=>x.params.metadata.payoutType==='restaurant').length,1);
});
test('unknown transport outcome without provider evidence never blindly replays; legacy uncertain also closed',async()=>{
 const f=fixture();f.state.failCreate='before';await assert.rejects(performLiveDeliveredPayouts(f.deps));assert.equal(f.state.creates.length,1);
 f.state.failCreate=null;await assert.rejects(performLiveDeliveredPayouts(f.deps),/TRANSFER_ATTEMPT_UNCERTAIN/);assert.equal(f.state.creates.length,1);
 const legacy=fixture({order:{payoutStatus:'reconciliation_required',payoutUpdatedAt:new Date()}});await assert.rejects(performLiveDeliveredPayouts(legacy.deps),/LEGACY_ATTEMPT_UNCERTAIN/);assert.equal(legacy.state.creates.length,0);
});
test('ledger error preserves provider reference and prevents second transfer until verified recovery',async()=>{
 const f=fixture();f.state.failLedger=true;await assert.rejects(performLiveDeliveredPayouts(f.deps),/TRANSFER_LEDGER_UNCONFIRMED/);assert.equal(f.state.creates.length,1);assert.equal(f.state.order.stripeRestaurantTransferId,'tr_Merchant');
 f.state.failLedger=false;assert.equal((await performLiveDeliveredPayouts(f.deps)).payoutStatus,'transferred');assert.equal(f.state.creates.length,2);
});

test('two competing workers never create more than one transfer per kind',async()=>{
 const f=fixture();
 await Promise.allSettled([performLiveDeliveredPayouts(f.deps),performLiveDeliveredPayouts(f.deps)]);
 for(const kind of ['restaurant','courier'])assert.ok(f.state.creates.filter(x=>x.params.metadata.payoutType===kind).length<=1);
});
