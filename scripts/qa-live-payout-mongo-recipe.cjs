'use strict';
// Explicit recipe for the throwaway GitHub Actions Mongo service only.
// No real database, secret, external HTTP or Stripe account is permitted.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const mongoose=require('mongoose');
const originalError=console.error.bind(console);
console.error=()=>{};console.warn=()=>{};
let step='GUARD',ok=false,cleanupFailed=false,createdMarker=false;
const random=crypto.randomBytes(16).toString('hex');
const dbName='afroeat_payout_qa_'+random;
const uri='mongodb://127.0.0.1:27017/'+dbName+'?directConnection=true';
const privateFields='+livePayoutPlanHash +liveRestaurantTransferAttemptAt +liveCourierTransferAttemptAt';
const connections=[];
const pass=label=>console.log('PASS '+label);
const delay=ms=>new Promise(resolve=>{const timer=setTimeout(resolve,ms);timer.unref();});
const guard=()=>{
 if(process.env.QA_EPHEMERAL_MONGO!=='1'||process.env.GITHUB_ACTIONS!=='true')throw new Error();
 for(const key of ['MONGO_URI','MONGODB_URI','TEST_MONGO_URI','PLACES_MONGO_URI','DATABASE_URL','STRIPE_SECRET_KEY','STRIPE_TEST_SECRET_KEY','STRIPE_WEBHOOK_SECRET'])if(process.env[key])throw new Error();
 const parsed=new URL(uri);
 if(parsed.protocol!=='mongodb:'||parsed.hostname!=='127.0.0.1'||parsed.port!=='27017'||parsed.pathname!=='/'+dbName||parsed.username||parsed.password||!/^afroeat_payout_qa_[a-f0-9]{32}$/.test(dbName))throw new Error();
};
const objectId=()=>new mongoose.Types.ObjectId();
const idOf=v=>String(v);
function fakeAccount(id,user,country){
 return {object:'account',type:'express',id,country,metadata:{userId:idOf(user),platform:'afroeat'},details_submitted:true,payouts_enabled:true,capabilities:{transfers:'active'},
  controller:{type:'application',is_controller:true,requirement_collection:'stripe',stripe_dashboard:{type:'express'},losses:{payments:'application'}},
  requirements:{currently_due:[],past_due:[],disabled_reason:null},tos_acceptance:{service_agreement:'full',date:Math.floor(Date.now()/1000)-100}};
}
// Deliberately NON-idempotent fake: every call creates a distinct fake transfer,
// even if the same key is repeated. Real Mongo fences must prevent extra calls.
function fakeStripe(order,merchant,courier){
 const orderId=idOf(order._id),userId=idOf(order.user),chargeId='ch_'+orderId,pi=idOf(order.stripePaymentIntentId);
 const group='afroeat_order_'+orderId;
 const accounts={acct_Merchant:fakeAccount('acct_Merchant',merchant,'FR'),acct_Courier:fakeAccount('acct_Courier',courier,'CH')};
 const charge={object:'charge',id:chargeId,payment_intent:pi,livemode:true,paid:true,captured:true,refunded:false,disputed:false,amount_refunded:0,amount:1000,amount_captured:1000,currency:'eur',on_behalf_of:null,transfer_data:null};
 const intent={object:'payment_intent',id:pi,status:'succeeded',metadata:{orderId,userId},amount:1000,amount_received:1000,currency:'eur',livemode:true,on_behalf_of:null,latest_charge:charge};
 const state={creates:[],transfers:[],reversals:[],accountReads:[],failBefore:null,failAfter:null,hasMore:false};
 const stripe={
  accounts:{retrieve:async id=>{state.accountReads.push(id);return id===null?{object:'account',id:'acct_Platform',country:'CH',details_submitted:true,charges_enabled:true}:structuredClone(accounts[id]);}},
  paymentIntents:{retrieve:async id=>{assert.equal(id,pi);return structuredClone(intent);}},
  charges:{retrieve:async id=>{assert.equal(id,chargeId);return structuredClone(charge);}},
  transfers:{
   list:async opts=>{assert.deepEqual(opts,{transfer_group:group,limit:100});return {object:'list',has_more:state.hasMore,data:structuredClone(state.transfers)};},
   create:async(params,opts)=>{
    const kind=params.metadata.payoutType;
    assert.equal(opts.idempotencyKey,'afroeat_'+kind+'_transfer_'+orderId);
    state.creates.push({kind,opts,params});
    if(state.failBefore===kind){state.failBefore=null;throw new Error('synthetic connection lost before evidence');}
    const transfer={object:'transfer',id:'tr_'+orderId+state.creates.length,livemode:true,reversed:false,amount_reversed:0,created:Math.floor(Date.now()/1000),...params};
    state.transfers.push(transfer);
    if(state.failAfter===kind){state.failAfter=null;throw new Error('synthetic response lost after fake provider write');}
    return structuredClone(transfer);
   },
   createReversal:async(id,_params,opts)=>{
    const transfer=state.transfers.find(t=>t.id===id);assert.ok(transfer);state.reversals.push({id,opts});
    return {id:'trr_'+orderId+state.reversals.length,amount:transfer.amount,created:Math.floor(Date.now()/1000)};
   }
  }
 };
 return {stripe,state};
}
function wrapBarrier(models,predicate){
 let arrivals=0,release;
 const gate=new Promise(r=>{release=r});
 const restores=models.map(Model=>{
  const original=Model.findOneAndUpdate;
  Model.findOneAndUpdate=async function(filter,...rest){
   if(predicate(filter)&&arrivals<2){
    arrivals+=1;if(arrivals===2)release();
    await Promise.race([gate,delay(15000).then(()=>{throw new Error('CAS barrier timeout')})]);
   }
   return original.call(this,filter,...rest); // REAL Mongo findOneAndUpdate
  };
  return ()=>{Model.findOneAndUpdate=original;};
 });
 return {count:()=>arrivals,restore:()=>restores.forEach(fn=>fn())};
}
async function main(){
 guard();
 const options={autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000,connectTimeoutMS:10000,socketTimeoutMS:15000};
 mongoose.set('autoIndex',false);mongoose.set('autoCreate',false);
 step='CONNECT_LOOPBACK';
 await mongoose.connect(uri,options);
 const db=mongoose.connection.db;
 assert.equal(mongoose.connection.name,dbName);
 assert.equal(mongoose.connection.host,'127.0.0.1');
 assert.equal(await db.listCollections({},{nameOnly:true}).hasNext(),false);
 await db.collection('qa_fixture_guard').insertOne({_id:random,purpose:'disposable-live-payout-cas'});
 createdMarker=true;
 const build=await db.command({buildInfo:1});
 assert.match(build.version,/^7\./);pass('actual MongoDB 7 service on loopback with unique empty disposable DB');
 // Setup synthetic LIVE mode AFTER guard; no real credential ever read.
 const env={NODE_ENV:'production',AFROEAT_ENV:'live',STRIPE_SECRET_KEY:'sk_live_SYNTHETIC_NEVER_NETWORK',STRIPE_CONNECT_PAYOUTS_ENABLED:'true',
  STRIPE_PLATFORM_COUNTRY:'CH',STRIPE_CONNECT_COUNTRIES:'CH,FR',STRIPE_CONNECT_CROSS_BORDER_COUNTRIES:'FR'};
 Object.assign(process.env,env);
 let activeFake=null;
 const stripePath=require.resolve('stripe');
 require.cache[stripePath]={id:stripePath,filename:stripePath,loaded:true,exports:()=>{assert.ok(activeFake);return activeFake;}};
 const Order=require('../models/Order'),Restaurant=require('../models/Restaurant'),User=require('../models/User'),Ledger=require('../models/LedgerEntry');
 const {performLiveDeliveredPayouts,readPlan}=require('../utils/liveDeliveredPayouts');
 const {toStripeAmount,validatePayoutPaymentIntent,reverseOrderTransfers}=require('../utils/marketplacePayouts');
 const {recordTransfer,unixToDate}=require('../utils/ledger');
 const {buildRetryQuery}=require('../utils/payoutRetry');
 await Ledger.createIndexes(); // empty throwaway DB only
 const merchant=objectId(),courier=objectId(),restaurant=objectId(),customer=objectId(),menuItem=objectId();
 env.AFROEAT_LIVE_RESTAURANT_IDS=idOf(restaurant);process.env.AFROEAT_LIVE_RESTAURANT_IDS=env.AFROEAT_LIVE_RESTAURANT_IDS;
 const professional=(id,role,country,account)=>({_id:id,role,accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true,countryCode:country,stripeConnectAccountId:account,pushToken:''});
 // Only synthetic minimal role documents, no login/account creation endpoints.
 await User.collection.insertMany([professional(merchant,'restaurant','FR','acct_Merchant'),professional(courier,'livreur','CH','acct_Courier')]);
 await Restaurant.collection.insertOne({_id:restaurant,owner:merchant,isActive:true,businessType:'restaurant'});
 step='INDEPENDENT_CLIENTS';
 const a=await mongoose.createConnection(uri,options).asPromise();connections.push(a);
 const b=await mongoose.createConnection(uri,options).asPromise();connections.push(b);
 assert.equal(a.name,dbName);assert.equal(b.name,dbName);assert.notEqual(a.getClient(),b.getClient());
 const bind=conn=>({Order:conn.model('Order',Order.schema,Order.collection.name),Restaurant:conn.model('Restaurant',Restaurant.schema,Restaurant.collection.name),User:conn.model('User',User.schema,User.collection.name)});
 const actorA=bind(a),actorB=bind(b);
 const loadOrder=id=>Order.findById(id).select(privateFields);
 const makeOrder=async()=>{
  const _id=objectId();
  return Order.create({_id,user:customer,restaurant,deliveryPerson:courier,items:[{menuItem,name:'Synthetic QA only',quantity:1,price:10}],
   totalPrice:10,currency:'EUR',deliveryFee:0,deliveryAddress:'Adresse fictive QA',status:'Livrée',paymentStatus:'Payé',paymentMethod:'card',
   marketplaceSplitCalculated:true,restaurantEarning:7,driverEarning:2,payoutStatus:'pending',stripePaymentIntentId:'pi_'+idOf(_id)});
 };
 const deps=(actor,order,fake)=>({...actor,stripe:fake.stripe,orderId:order._id,toStripeAmount,validatePayoutPaymentIntent,recordTransfer,unixToDate,env});
 const checkPaid=async(order,fake)=>{
  const real=await loadOrder(order._id);
  assert.equal(real.payoutStatus,'transferred');assert.match(real.livePayoutPlanHash,/^[a-f0-9]{64}$/);
  assert.ok(real.liveRestaurantTransferAttemptAt&&real.liveCourierTransferAttemptAt);
  for(const [kind,field] of [['restaurant','stripeRestaurantTransferId'],['courier','stripeCourierTransferId']]){
   assert.equal(fake.state.creates.filter(x=>x.kind===kind).length,1);
   assert.equal(real[field],fake.state.transfers.find(t=>t.metadata.payoutType===kind).id);
  }
  assert.equal(await Ledger.countDocuments({order:order._id,type:'transfer'}),2);
  const publicDoc=await Order.findById(order._id);
  assert.equal(publicDoc.livePayoutPlanHash,undefined);
  return real;
 };
 step='PLAN_CAS';
 let order=await makeOrder(),fake=fakeStripe(order,merchant,courier);
 let barrier=wrapBarrier([actorA.Order,actorB.Order],filter=>Object.hasOwn(filter,'livePayoutPlanHash')&&filter.livePayoutPlanHash===null);
 let results;
 try{results=await Promise.allSettled([performLiveDeliveredPayouts(deps(actorA,order,fake)),performLiveDeliveredPayouts(deps(actorB,order,fake))]);}finally{barrier.restore();}
 assert.equal(barrier.count(),2);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(results.filter(r=>r.status==='rejected'&&r.reason?.code==='PAYOUT_PLAN_CONFLICT').length,1);
 await checkPaid(order,fake);pass('actual two-client immutable plan CAS: both contenders reached Mongo, only one initialized and paid each recipient once');
 step='ATTEMPT_CAS';
 order=await makeOrder();fake=fakeStripe(order,merchant,courier);
 const initial=await readPlan(deps(actorA,order,fake));
 await Order.updateOne({_id:order._id},{$set:{livePayoutPlanHash:initial.hash,payoutStatus:'processing',payoutUpdatedAt:new Date()}});
 barrier=wrapBarrier([actorA.Order,actorB.Order],filter=>Object.hasOwn(filter,'liveRestaurantTransferAttemptAt')&&filter.liveRestaurantTransferAttemptAt===null);
 try{results=await Promise.allSettled([performLiveDeliveredPayouts(deps(actorA,order,fake)),performLiveDeliveredPayouts(deps(actorB,order,fake))]);}finally{barrier.restore();}
 assert.equal(barrier.count(),2);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(results.filter(r=>r.status==='rejected'&&r.reason?.code==='TRANSFER_ATTEMPT_UNCERTAIN').length,1);
 await checkPaid(order,fake);pass('actual two-client attempt CAS with non-idempotent fake Stripe: exactly one provider create per kind');
 step='ECONOMIC_CAS';
 order=await makeOrder();fake=fakeStripe(order,merchant,courier);
 const originalUpdate=actorA.Order.findOneAndUpdate;let changed=false;
 actorA.Order.findOneAndUpdate=async function(filter,...rest){
  if(!changed&&Object.hasOwn(filter,'liveRestaurantTransferAttemptAt')){
   changed=true;await Order.updateOne({_id:order._id},{$set:{driverEarning:1.5}});
  }
  return originalUpdate.call(this,filter,...rest);
 };
 try{await assert.rejects(performLiveDeliveredPayouts(deps(actorA,order,fake)),/TRANSFER_ATTEMPT_UNCERTAIN/);}finally{actorA.Order.findOneAndUpdate=originalUpdate;}
 assert.equal(changed,true);assert.equal(fake.state.creates.length,0);assert.equal((await loadOrder(order._id)).liveRestaurantTransferAttemptAt,null);
 pass('actual amount mutation between read and reservation failed CAS, zero transfer creates');
 step='LOST_RESPONSE_RECOVERY';
 order=await makeOrder();fake=fakeStripe(order,merchant,courier);fake.state.failAfter='restaurant';
 await assert.rejects(performLiveDeliveredPayouts(deps(actorA,order,fake)));
 let real=await loadOrder(order._id);assert.ok(real.liveRestaurantTransferAttemptAt);assert.equal(real.stripeRestaurantTransferId,null);assert.equal(fake.state.transfers.length,1);
 assert.equal((await performLiveDeliveredPayouts(deps(actorB,order,fake))).payoutStatus,'transferred');await checkPaid(order,fake);
 pass('actual durable attempt survived lost response; new client recovered exact provider evidence without repeating restaurant transfer');
 step='UNKNOWN_TRANSPORT_AND_REFUND';
 order=await makeOrder();fake=fakeStripe(order,merchant,courier);fake.state.failBefore='restaurant';
 await assert.rejects(performLiveDeliveredPayouts(deps(actorA,order,fake)));
 await assert.rejects(performLiveDeliveredPayouts(deps(actorB,order,fake)),/TRANSFER_ATTEMPT_UNCERTAIN/);
 assert.equal(fake.state.creates.length,1);assert.equal(fake.state.transfers.length,0);
 real=await loadOrder(order._id);assert.ok(real.liveRestaurantTransferAttemptAt);assert.equal(real.stripeRestaurantTransferId,null);
 await Order.updateOne({_id:order._id},{$set:{paymentStatus:'Remboursé',payoutStatus:'reconciliation_required'}});
 activeFake=fake.stripe;real=await Order.findById(order._id);
 const refused=await reverseOrderTransfers(real,{amount:1000,amount_refunded:1000});
 assert.equal(refused.reason,'transfer_attempt_unconfirmed');assert.equal((await loadOrder(order._id)).payoutStatus,'reconciliation_required');assert.equal(fake.state.reversals.length,0);
 pass('actual uncertain transport fence prevents retry and refund cannot falsely mark reversed');
 step='PARTIAL_REVIEW';
 order=await makeOrder();fake=fakeStripe(order,merchant,courier);fake.state.failBefore='courier';
 await assert.rejects(performLiveDeliveredPayouts(deps(actorA,order,fake)));
 real=await loadOrder(order._id);assert.ok(real.stripeRestaurantTransferId&&real.liveCourierTransferAttemptAt);assert.equal(real.stripeCourierTransferId,null);
 await Order.updateOne({_id:order._id},{$set:{paymentStatus:'Remboursé',payoutStatus:'reconciliation_required'}});
 activeFake=fake.stripe;real=await Order.findById(order._id);
 const partial=await reverseOrderTransfers(real,{amount:1000,amount_refunded:1000});
 assert.equal(partial.reason,'transfer_attempt_unconfirmed');real=await loadOrder(order._id);
 assert.ok(real.stripeRestaurantReversalId);assert.equal(real.payoutStatus,'reconciliation_required');assert.equal(fake.state.reversals.length,1);
 assert.equal(fake.state.reversals[0].opts.idempotencyKey,'afroeat_restaurant_reversal_'+idOf(order._id));
 pass('actual known reference reversed once while unknown second movement stays manual');
 step='STALE_PROCESSING_QUERY';
 const old=await makeOrder(),recent=await makeOrder(),legacy=await makeOrder();
 const now=Date.now();
 await Order.updateOne({_id:old._id},{$set:{payoutStatus:'processing',livePayoutPlanHash:'a'.repeat(64),payoutUpdatedAt:new Date(now-360000)}});
 await Order.updateOne({_id:recent._id},{$set:{payoutStatus:'processing',livePayoutPlanHash:'b'.repeat(64),payoutUpdatedAt:new Date(now-60000)}});
 await Order.updateOne({_id:legacy._id},{$set:{payoutStatus:'processing',payoutUpdatedAt:new Date(now-360000)}});
 const matched=await Order.find({...buildRetryQuery({env,now}),_id:{$in:[old._id,recent._id,legacy._id]}}).select('_id').lean();
 assert.deepEqual(matched.map(x=>idOf(x._id)),[idOf(old._id)]);
 pass('actual Mongo cron selector recovers only old processing with durable plan');
 ok=true;
}
main().catch(()=>originalError('FAIL LIVE_PAYOUT_EPHEMERAL_MONGO '+step))
.finally(async()=>{
 for(const conn of connections)await conn.close().catch(()=>{cleanupFailed=true});
 if(mongoose.connection.readyState===1){
  try{
   const db=mongoose.connection.db;
   if(createdMarker&&mongoose.connection.host==='127.0.0.1'&&mongoose.connection.name===dbName&&/^afroeat_payout_qa_[a-f0-9]{32}$/.test(dbName)&&
     await db.collection('qa_fixture_guard').findOne({_id:random,purpose:'disposable-live-payout-cas'})){
    await db.dropDatabase();assert.equal(await db.listCollections({},{nameOnly:true}).hasNext(),false);pass('unique disposable DB cleanup verified');
   }else if(createdMarker){throw new Error();}
  }catch{cleanupFailed=true;}
  await mongoose.disconnect().catch(()=>{cleanupFailed=true});
 }
 if(cleanupFailed)originalError('FAIL DISPOSABLE_CLEANUP');
 process.exitCode=ok&&!cleanupFailed?0:1;
});
