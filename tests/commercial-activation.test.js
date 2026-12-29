'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const mongoose=require('mongoose');
const {isCommercialActivated,isInFirstMonth,resolveCommissionBps,readPartnerOfferClock,ratesForOfferClock}=require('../utils/partnerOffer');
const {calculateMarketplaceSplit}=require('../utils/marketplaceAccounting');
const {activateCommercialPartner,recordFirstCommercialActivation}=require('../utils/commercialActivation');
const {createCommercialActivationHandler}=require('../controllers/commercialActivationController');
const {buildUpdatePayload}=require('../controllers/restaurantController');
const RestaurantModel=require('../models/Restaurant');
const id=new mongoose.Types.ObjectId('111111111111111111111111');
const owner=new mongoose.Types.ObjectId('222222222222222222222222');
const actor=new mongoose.Types.ObjectId('333333333333333333333333');
const now=Date.parse('2026-12-29T20:00:00.000Z'), day=86400000;
const rates={commissionBps:1500,courierPayoutBps:8000};
test('30 days is UTC elapsed time, strict Date; no catalogue-based or invalid discount',()=>{
  for(const date of [undefined,null,'2026-12-29T20:00:00Z',true,0,new Date(NaN),new Date(0),new Date(now+1)]) {
    const rest={createdAt:new Date(now-1),commercialActivatedAt:date};
    assert.equal(isCommercialActivated(rest,now),false);
    assert.equal(resolveCommissionBps(1500,rest,now),1500);
    assert.equal(resolveCommissionBps(1500,{...rest,selfDelivery:true},now),800);
  }
  for(const [elapsed,expected] of [[0,250],[1,250],[30*day-1,250],[30*day,1500],[30*day+1,1500]]){
    const rest={createdAt:new Date(now-900*day),commercialActivatedAt:new Date(now-elapsed)};
    assert.equal(isInFirstMonth(rest,now),elapsed<30*day);
    assert.equal(resolveCommissionBps(1500,rest,now),expected);
    assert.equal(resolveCommissionBps(1500,{...rest,selfDelivery:true},now),elapsed<30*day?250:800);
  }
  assert.equal(resolveCommissionBps(200,{commercialActivatedAt:new Date(now)},now),200);
});
test('quote and checkout use the same raw DB clock and identical split; historic rate snapshots not recalculated',async()=>{
  for(const elapsed of [0,30*day-1,30*day]){
    const db={aggregate:async p=>{assert.deepEqual(p,[{$match:{_id:id}},{$project:{_id:0,commercialActivatedAt:1,offerNow:'$$NOW'}}]);return [{commercialActivatedAt:new Date(now-elapsed),offerNow:new Date(now)}]}};
    const clock=await readPartnerOfferClock(db,id);
    for(const selfDelivery of [true,false]){
      const args={itemsSubtotal:100,deliveryFee:6,selfDelivery,courierMinimum:4};
      const quote=calculateMarketplaceSplit({...args,rates:ratesForOfferClock(rates,clock,selfDelivery)});
      const order=calculateMarketplaceSplit({...args,rates:ratesForOfferClock(rates,await readPartnerOfferClock(db,id),selfDelivery)});
      assert.deepEqual(quote,order);assert.equal(order.platformCommissionAmount, elapsed<30*day?2.5:selfDelivery?8:15);
      assert.equal(order.courierPayoutRateBps,8000);assert.equal(order.driverEarning,selfDelivery?0:4.8);
    }
  }
  assert.rejects(()=>readPartnerOfferClock({aggregate:async()=>[]},id),/CLOCK_UNAVAILABLE/);
});
function fixture(overrides={}){
 const db={readyState:1,name:'afroeatDB'}, calls={record:0,provider:0,history:0};
 const row={_id:id,owner,isActive:true,isOpen:true,businessType:'restaurant',currency:'EUR',latitude:46,longitude:6,updatedAt:new Date(now),...overrides.row};
 const candidate={_id:owner,role:'restaurant',accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true,countryCode:'CH',stripeConnectAccountId:'acct_merchant'};
 const env={NODE_ENV:'production',STRIPE_SECRET_KEY:'sk_live_fixture',STRIPE_WEBHOOK_SECRET:'whsec_fixture',AFROEAT_LIVE_COMMERCE:'open',AFROEAT_LIVE_RESTAURANT_IDS:String(id),MARKETPLACE_RATES_JSON:JSON.stringify({EUR:rates}),STRIPE_CONNECT_PAYOUTS_ENABLED:'true',STRIPE_PLATFORM_COUNTRY:'CH',STRIPE_CONNECT_COUNTRIES:'CH',...overrides.env};
 const Restaurant={db,findById:()=>({select:()=>({lean:async()=>row})}),collection:{
  findOne:async()=>row,
  findOneAndUpdate:async(filter,update,options)=>{
   assert.deepEqual(filter.commercialActivatedAt,{$exists:false});assert.deepEqual(filter.commercialActivatedBy,{$exists:false});assert.deepEqual(update.$currentDate,{commercialActivatedAt:true,updatedAt:true});assert.equal(update.$set.commercialActivatedBy,actor);assert.equal(options.writeConcern.w,'majority');
   if(Object.hasOwn(row,'commercialActivatedAt'))return null;
   row.commercialActivatedAt=new Date(now);row.commercialActivatedBy=actor;calls.record++;return row;
  },
 }};
 const User={db,findById:()=>({select:()=>({lean:async()=>({...candidate,...overrides.owner})})})};
 const MenuItem={db,exists:async()=>overrides.noMenu?null:{_id:id}};
 const Order={db,exists:async()=>{calls.history++;return overrides.history?{_id:id}:null}};
 const stripe={accounts:{retrieve:async a=>{calls.provider++;assert.ok(a===null||a==='acct_merchant');return a===null?{object:'account',id:'acct_platform',country:'CH',details_submitted:true,charges_enabled:true}:{object:'account',type:'express',id:a,country:'CH',details_submitted:true,payouts_enabled:!overrides.providerRejected,capabilities:{transfers:'active'},metadata:{userId:String(owner),platform:'afroeat'},controller:{type:'application',is_controller:true,requirement_collection:'stripe',stripe_dashboard:{type:'express'},losses:{payments:'application'}},requirements:{currently_due:[],past_due:[],disabled_reason:null}}}}};
 return {row,calls,deps:{Restaurant,User,MenuItem,Order,stripe,env,restaurantId:id,actorId:actor,orderSafetyReady:async()=>!overrides.noIndex,...overrides.deps}};
}
test('explicit eligible first activation records DB time exactly once; later closure/reopening does not reset',async()=>{
 const f=fixture();const a=await activateCommercialPartner(f.deps);assert.equal(a.ok,true);assert.equal(a.created,true);assert.equal(+a.commercialActivatedAt,now);
 const b=await activateCommercialPartner(f.deps);assert.equal(b.created,false);assert.equal(+b.commercialActivatedAt,now);
 f.row.isOpen=false;assert.equal((await activateCommercialPartner(f.deps)).ok,false);f.row.isOpen=true;
 const c=await activateCommercialPartner(f.deps);assert.equal(c.created,false);assert.equal(+c.commercialActivatedAt,now);assert.equal(f.calls.record,1);
});
test('closed/no pilot/test mode, disabled listing, missing menu, provider/owner, invalid date, history and unsafe DB/index never stamp',async()=>{
 for(const opts of [{env:{AFROEAT_LIVE_COMMERCE:'closed'}},{env:{AFROEAT_LIVE_RESTAURANT_IDS:''}},{env:{AFROEAT_ENV:'staging',STRIPE_SECRET_KEY:'sk_test_fixture'}},{env:{MARKETPLACE_RATES_JSON:'{"CHF":{"commissionBps":1500,"courierPayoutBps":8000}}'}},{row:{isActive:false}},{row:{isOpen:false}},{row:{latitude:null}},{row:{commercialActivatedAt:null}},{row:{commercialActivatedAt:'2026-01-01'}},{row:{commercialActivatedAt:new Date(Date.now()+100000)}},{row:{commercialActivatedBy:actor}},{owner:{isIdentityVerified:false}},{providerRejected:true},{noMenu:true},{noIndex:true},{history:true}]){
  const f=fixture(opts);const r=await activateCommercialPartner(f.deps);assert.equal(r.ok,false,JSON.stringify(opts));assert.equal(f.calls.record,0);
 }
 const f=fixture();f.deps.Restaurant.db.name='afroeat_test';assert.equal((await activateCommercialPartner(f.deps)).code,'ACTIVATION_DATABASE_NOT_READY');assert.equal(f.calls.record,0);
});
test('simultaneous activation calls preserve a single stamp (stubbed CAS; actual Mongo harness separate)',async()=>{
 const f=fixture();const two=await Promise.all([activateCommercialPartner(f.deps),activateCommercialPartner(f.deps)]);
 assert.equal(two.filter(x=>x.created===true).length,1);assert.ok(two.every(x=>x.ok));assert.equal(+two[0].commercialActivatedAt,+two[1].commercialActivatedAt);assert.equal(f.calls.record,1);
});
test('generic owner/admin updates cannot inject or reset activation; schema marks both immutable',async()=>{
 for(const role of ['restaurant','admin']){
 const payload=await buildUpdatePayload({commercialActivatedAt:new Date(now),commercialActivatedBy:String(actor),isOpen:true},{role,_id:actor});
 assert.deepEqual(payload,{isOpen:true});
 }
 for(const field of ['commercialActivatedAt','commercialActivatedBy'])assert.equal(RestaurantModel.schema.path(field).options.immutable,true);
});
test('admin handler requires exact dedicated origin, fresh MFA, confirmation, no date input; never runs if closed',async()=>{
 const f=fixture({env:{ADMIN_WEB_ORIGINS:'https://afroeat-admin.vercel.app'}});let calls=0,checks=0;
 const req={user:{_id:actor,role:'admin'},params:{id:String(id)},headers:{origin:'https://afroeat-admin.vercel.app'},body:{code:'123456',confirm:'ACTIVATE_COMMERCIAL'}};
 const res=()=>({statusCode:0,body:null,set(){return this},status(n){this.statusCode=n;return this},json(j){this.body=j;return this}});
 const handler=createCommercialActivationHandler({...f.deps,User:{findById:()=>({select:async()=>({_id:actor,role:'admin',accountStatus:'active',twoFactor:{enabled:true}})})},checkCode:async(_,c)=>{checks++;return c==='123456'},stripeFactory:()=>({}),activate:async()=>{calls++;return {ok:true,created:true,commercialActivatedAt:new Date(now)}}});
 for(const [patch,status] of [[{user:null},401],[{user:{role:'restaurant'}},403],[{headers:{origin:'https://afroeat-app.vercel.app'}},403],[{body:{...req.body,commercialActivatedAt:new Date(now)}},400],[{body:{...req.body,code:'000000'}},403]]){
  const r=res();await handler({...req,...patch},r);assert.equal(r.statusCode,status);assert.equal(calls,0);
 }
 const r=res();await handler(req,r);assert.equal(r.statusCode,200);assert.equal(calls,1);assert.equal(checks,2);
 const closed=createCommercialActivationHandler({...f.deps,env:{...f.deps.env,AFROEAT_LIVE_COMMERCE:'closed'},checkCode:async()=>{throw Error('must not call')},stripeFactory:()=>{throw Error('must not call')}});
 const r2=res();await closed(req,r2);assert.equal(r2.statusCode,409);
});
