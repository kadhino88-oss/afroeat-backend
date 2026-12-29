'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const mongoose=require('mongoose');
const {ObjectId}=mongoose.Types;
require('./test-network-guard.cjs');
// All services are local; no inherited application credentials are permitted.
for(const key of ['MONGO_URI','MONGODB_URI','STRIPE_SECRET_KEY','STRIPE_WEBHOOK_SECRET','DOCUMENT_ENCRYPTION_KEY','JWT_SECRET','AFROEAT_LIVE_COMMERCE','AFROEAT_LIVE_RESTAURANT_IDS']) {
  if(process.env[key]) throw Error('INHERITED_CONFIG_FORBIDDEN');
}
process.env.NODE_ENV='test';
process.env.JWT_SECRET=crypto.randomBytes(48).toString('hex');
process.env.DOCUMENT_ENCRYPTION_KEY=crypto.randomBytes(32).toString('hex');
process.env.MARKETPLACE_RATES_JSON=JSON.stringify({EUR:{commissionBps:1500,courierPayoutBps:8000}});
const Restaurant=require('../models/Restaurant');
const User=require('../models/User');
const Order=require('../models/Order');
const MenuItem=require('../models/MenuItem');
const PromoCode=require('../models/PromoCode');
const {recordFirstCommercialActivation,activateCommercialPartner}=require('../utils/commercialActivation');
const {readPartnerOfferClock,ratesForOfferClock,isInFirstMonth}=require('../utils/partnerOffer');
const {validateLiveMerchantSettlement}=require('../utils/liveMerchantSettlement');
const {isRestaurantOnlineOrderingEligible}=require('../utils/runtimeEnvironment');
const {toPublicRestaurant}=require('../utils/publicRestaurant');
const {createCommercialActivationHandler}=require('../controllers/commercialActivationController');
const {checkCode}=require('../controllers/twoFactorController');
const {generateSecret,hotp,currentStep}=require('../utils/totp');
const {encryptDocument}=require('../utils/documentCrypto');
const orderReadiness=require('../utils/orderIndexReadiness');
const originalReady=orderReadiness.isOrderIdempotencyReady;
orderReadiness.isOrderIdempotencyReady=async()=>true; // only for isolated order controller negative gate
const {getOrderQuote,createOrder}=require('../controllers/orderController');
const rate={commissionBps:1500,courierPayoutBps:8000};
const actor=new ObjectId(), owner=new ObjectId(), customer=new ObjectId();
const restaurantId=new ObjectId(), expiredId=new ObjectId(), invalidId=new ObjectId(), unactivatedId=new ObjectId();
const mk=({_id,commercialActivatedAt,...more})=>({_id,owner,name:'QA Synthetic restaurant',address:'Synthetic only',city:'Test city',country:'France',currency:'EUR',businessType:'restaurant',isActive:true,isOpen:true,pickupEnabled:true,latitude:46,longitude:6,createdAt:new Date('2020-01-01'),updatedAt:new Date(),...(commercialActivatedAt===undefined?{}:{commercialActivatedAt}),...more});
const live={NODE_ENV:'production',AFROEAT_LIVE_COMMERCE:'open',AFROEAT_LIVE_RESTAURANT_IDS:[restaurantId,expiredId,invalidId,unactivatedId].join(','),STRIPE_SECRET_KEY:'sk_live_fixture_not_a_secret',STRIPE_WEBHOOK_SECRET:'whsec_fixture_not_a_secret',MARKETPLACE_RATES_JSON:process.env.MARKETPLACE_RATES_JSON,STRIPE_CONNECT_PAYOUTS_ENABLED:'true',STRIPE_PLATFORM_COUNTRY:'CH',STRIPE_CONNECT_COUNTRIES:'CH',ADMIN_WEB_ORIGINS:'https://afroeat-admin.vercel.app'};
const stubStripe={accounts:{retrieve:async id=>id===null?{object:'account',id:'acct_platform',country:'CH',details_submitted:true,charges_enabled:true}:{object:'account',type:'express',id:'acct_merchant',country:'CH',details_submitted:true,payouts_enabled:true,capabilities:{transfers:'active'},metadata:{userId:String(owner),platform:'afroeat'},controller:{type:'application',is_controller:true,requirement_collection:'stripe',stripe_dashboard:{type:'express'},losses:{payments:'application'}},requirements:{currently_due:[],past_due:[],disabled_reason:null}}}};
const res=()=>({statusCode:0,body:null,set(){return this},status(v){this.statusCode=v;return this},json(v){this.body=v;return this}});
const day=86400000;
function pass(message){console.log('COMMERCIAL_QA_PASS '+message)}
async function main(){
 await mongoose.connect('mongodb://127.0.0.1:27017/afroeat_test?directConnection=true&replicaSet=rs0',{autoIndex:false,serverSelectionTimeoutMS:10000});
 assert.equal(mongoose.connection.name,'afroeat_test');assert.equal(mongoose.connection.host,'127.0.0.1');
 assert.equal((await mongoose.connection.db.listCollections().toArray()).length,0);
 pass('isolated empty loopback Mongo replica set');
 const secret=generateSecret();
 await User.collection.insertMany([
  {_id:actor,role:'admin',accountStatus:'active',email:'qa-admin@example.invalid',name:'QA admin',passwordChangedAt:null,twoFactor:{enabled:true,enabledAt:new Date(),lastStep:0,backupCodeHashes:[],secret:encryptDocument(Buffer.from(secret))}},
  {_id:owner,role:'restaurant',accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true,countryCode:'CH',stripeConnectAccountId:'acct_merchant',email:'qa-owner@example.invalid',name:'QA owner'},
  {_id:customer,role:'client',accountStatus:'active',email:'qa-client@example.invalid',name:'QA customer'},
 ]);
 const ts=Date.now();
 await Restaurant.collection.insertMany([mk({_id:restaurantId}),mk({_id:expiredId,commercialActivatedAt:new Date(ts-31*day)}),mk({_id:invalidId,commercialActivatedAt:new Date(ts-1).toISOString()}),mk({_id:unactivatedId})]);
 const menus=[restaurantId,expiredId,invalidId,unactivatedId].map(restaurant=>({_id:new ObjectId(),restaurant,name:'QA synthetic item',price:100,available:true,currency:'EUR'}));await MenuItem.collection.insertMany(menus);
 await PromoCode.create({code:'QA100',type:'percent',value:100,perUserLimit:10});
 const initial=await Restaurant.collection.findOne({_id:restaurantId});
 const parallel=await Promise.all([recordFirstCommercialActivation({Restaurant,restaurant:initial,actorId:actor}),recordFirstCommercialActivation({Restaurant,restaurant:initial,actorId:actor})]);
 assert.equal(parallel.filter(x=>x.created===true).length,1);assert.ok(parallel.every(x=>x.ok));assert.equal(+parallel[0].commercialActivatedAt,+parallel[1].commercialActivatedAt);
 const saved=await Restaurant.collection.findOne({_id:restaurantId});
 assert.ok(saved.commercialActivatedAt instanceof Date);assert.equal(String(saved.commercialActivatedBy),String(actor));
 const clock=await readPartnerOfferClock(Restaurant,restaurantId);assert.ok(clock.now>=+saved.commercialActivatedAt);assert.ok(clock.now-+saved.commercialActivatedAt<60000);
 await Restaurant.updateOne({_id:restaurantId},{$set:{commercialActivatedAt:new Date(0),isOpen:false}});
 assert.equal(+(await Restaurant.collection.findOne({_id:restaurantId})).commercialActivatedAt,+saved.commercialActivatedAt);
 await Restaurant.updateOne({_id:restaurantId},{$set:{isOpen:true}});
 const reopened=await recordFirstCommercialActivation({Restaurant,restaurant:await Restaurant.collection.findOne({_id:restaurantId}),actorId:actor});assert.equal(reopened.created,false);assert.equal(+reopened.commercialActivatedAt,+saved.commercialActivatedAt);
 pass('actual Mongo atomic first-write, DB UTC, immutable ordinary update and reopening');
 assert.equal(isInFirstMonth({commercialActivatedAt:new Date(clock.now-30*day+1)},clock.now),true);assert.equal(isInFirstMonth({commercialActivatedAt:new Date(clock.now-30*day)},clock.now),false);
 assert.equal(ratesForOfferClock(rate,await readPartnerOfferClock(Restaurant,invalidId),false).commissionBps,1500);
 assert.equal(ratesForOfferClock(rate,await readPartnerOfferClock(Restaurant,unactivatedId),false).commissionBps,1500);
 assert.equal(ratesForOfferClock(rate,await readPartnerOfferClock(Restaurant,expiredId),false).commissionBps,1500);
 const mongoEligibility=await Restaurant.collection.findOne({commercialActivatedAt:{$type:'date'},_id:unactivatedId,$expr:{$and:[{$gt:['$commercialActivatedAt',new Date(0)]},{$lte:['$commercialActivatedAt','$$NOW']}]}});assert.equal(mongoEligibility,null);
 pass('BSON Date strict and exact 30-day boundary with real Mongo clock');
 for(const rid of [restaurantId,expiredId,invalidId,unactivatedId]){
  const row=await Restaurant.findById(rid).lean();const expected=[String(restaurantId),String(expiredId)].includes(String(rid));
  assert.equal(isRestaurantOnlineOrderingEligible(row,live),expected);
  assert.equal(await validateLiveMerchantSettlement({Restaurant,User,restaurantId:rid,stripe:stubStripe,env:live}),expected);
  const publicRow=toPublicRestaurant(row);assert.equal('commercialActivatedAt' in publicRow,false);assert.equal('commercialActivatedBy' in publicRow,false);
 }
 const testEnv={...live,STRIPE_SECRET_KEY:'sk_test_fixture',AFROEAT_ENV:'staging'};
 assert.equal((await activateCommercialPartner({Restaurant,User,MenuItem,Order,stripe:stubStripe,orderSafetyReady:async()=>true,restaurantId:unactivatedId,actorId:actor,env:testEnv})).ok,false);
 assert.equal((await activateCommercialPartner({Restaurant,User,MenuItem,Order,stripe:stubStripe,orderSafetyReady:async()=>true,restaurantId:unactivatedId,actorId:actor,env:live})).code,'ACTIVATION_DATABASE_NOT_READY');
 pass('real Mongo catalogue and settlement gate fail closed on absent/invalid date; TEST DB never commercially activated');
 const adminReq={user:{_id:actor,role:'admin'},params:{id:String(unactivatedId)},headers:{origin:live.ADMIN_WEB_ORIGINS},body:{code:hotp(secret,currentStep()),confirm:'ACTIVATE_COMMERCIAL'}};
 let authorized=0;
 const handler=createCommercialActivationHandler({Restaurant,User,MenuItem,Order,checkCode,orderSafetyReady:async()=>true,stripeFactory:()=>stubStripe,env:live,
  activate:async()=>{authorized++;return {ok:false,code:'QA_NO_ACTIVATION'};}});
 const rs=[res(),res()];await Promise.all(rs.map(r=>handler(adminReq,r)));
 assert.equal(authorized,1);assert.deepEqual(rs.map(r=>r.statusCode).sort(),[403,409]);
 assert.equal((await Restaurant.collection.findOne({_id:unactivatedId})).commercialActivatedAt,undefined);
 pass('real User TOTP anti-replay: two concurrent calls only one authorization, zero actual activation');
 const fixtureOrder={_id:new ObjectId(),restaurant:expiredId,user:customer,commissionRateBps:777,platformCommissionAmount:7.77,paymentStatus:'Payé',status:'Livrée'};
 await Order.collection.insertOne(fixtureOrder);
 // Test actual quotes and checkout controller with no provider key in test mode.
 // No payment, no status transitions, no customer notification.
 for(const [rid,commission,discount] of [[restaurantId,250,2],[expiredId,800,6.4],[unactivatedId,800,6.4]]){
  const menu=menus.find(m=>String(m.restaurant)===String(rid));
  const req={user:{_id:customer,role:'client'},body:{restaurant:String(rid),items:[{menuItem:String(menu._id),quantity:1}],fulfillment:'pickup',promoCode:'QA100'},get:()=>undefined};
  const q=res();await getOrderQuote(req,q);assert.equal(q.statusCode,200,JSON.stringify(q.body));assert.equal(q.body.quote.discountAmount,discount);assert.equal(q.body.quote.totalPrice,100-discount);
  const o=res();await createOrder({...req,body:{...req.body,quotedTotal:q.body.quote.totalPrice,quotedCurrency:'EUR'}},o);assert.equal(o.statusCode,201,JSON.stringify(o.body));
  const record=await Order.collection.findOne({restaurant:rid,paymentStatus:'Non payé'});assert.equal(record.commissionRateBps,commission);assert.equal(record.discountAmount,discount);assert.equal(record.totalPrice,q.body.quote.totalPrice);
 }
 assert.deepEqual(await Order.collection.findOne({_id:fixtureOrder._id}),fixtureOrder);
 pass('actual quotes and created unpaid TEST orders use identical promo margin, exact amounts and preserved historical order');
 // Actual controller rejects unactivated listing before provider under synthetic LIVE configuration, no external calls.
 const prev={};for(const [k,v] of Object.entries(live)){prev[k]=process.env[k];process.env[k]=v;}
 try{
  const before=await Order.countDocuments();const menu=menus.find(m=>String(m.restaurant)===String(unactivatedId));
  const req={user:{_id:customer,role:'client'},body:{restaurant:String(unactivatedId),items:[{menuItem:String(menu._id),quantity:1}],fulfillment:'pickup'},get:k=>k==='Idempotency-Key'?'qa-activation-no-live-001':undefined};
  const q=res();await getOrderQuote(req,q);assert.equal(q.statusCode,409);assert.equal(q.body.code,'RESTAURANT_ONLINE_ORDERS_NOT_READY');
  const o=res();await createOrder(req,o);assert.equal(o.statusCode,409);assert.equal(o.body.code,'RESTAURANT_ONLINE_ORDERS_NOT_READY');assert.equal(await Order.countDocuments(),before);
 }finally{for(const [k,v] of Object.entries(prev)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
 pass('actual quote/checkout guard rejects absent activation before payment, zero new orders');
}
main().catch(e=>{console.error('COMMERCIAL_QA_FAIL',e.name,e.message);process.exitCode=1}).finally(async()=>{
 orderReadiness.isOrderIdempotencyReady=originalReady;
 if(mongoose.connection.readyState===1&&mongoose.connection.name==='afroeat_test'&&mongoose.connection.host==='127.0.0.1'){
  await mongoose.connection.dropDatabase();assert.equal((await mongoose.connection.db.listCollections().toArray()).length,0);pass('ephemeral DB cleanup verified');
 }
 await mongoose.disconnect();
});
