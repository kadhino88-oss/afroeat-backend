'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const { createCustomerBinding, stripeKeyMode, CustomerBindingError, verifyCheckoutSessionBinding }=require('../utils/stripeCustomerBinding');
const id='650000000000000000000001';
const make=(initial='cus_stale')=>{
 let reference=initial, creates=0, stripeCreates=0, writes=0, reads=0;
 const byKey=new Map(), customers=new Map();
 const customer=(cus, livemode=false)=>({id:cus,livemode,metadata:{userId:id,platform:'afroeat'}});
 const stripe={customers:{
  async retrieve(cus){reads++;if(!customers.has(cus))throw Object.assign(new Error('synthetic'),{type:'StripeInvalidRequestError',code:'resource_missing',param:'id'});return customers.get(cus);},
  async create(args,opts){creates++;if(!byKey.has(opts.idempotencyKey)){stripeCreates++;const obj=customer('cus_new'+stripeCreates);customers.set(obj.id,obj);byKey.set(opts.idempotencyKey,obj);}return byKey.get(opts.idempotencyKey);},
  async del(){assert.fail('must never delete')}
 }};
 const User={findById(){return{select:async()=>({_id:id,stripeCustomerId:reference})}},async findOneAndUpdate(filter,update,options){writes++;assert.deepEqual(options.writeConcern,{w:'majority'});if(filter.stripeCustomerId!==undefined? reference!==filter.stripeCustomerId:!!reference)return null;reference=update.stripeCustomerId;return{stripeCustomerId:reference};}};
 return {binding:createCustomerBinding({stripe,User,expectedLivemode:false}),stats:()=>({reference,creates,stripeCreates,writes,reads}),customers,customer};
};
test('mode comes from configured Stripe key prefix only',()=>{assert.equal(stripeKeyMode('sk_test_fixture'),false);assert.equal(stripeKeyMode('rk_live_fixture'),true);assert.equal(stripeKeyMode('unknown'),null);});
test('checkout cannot repair stale reference; no DB update and no Stripe create',async()=>{const f=make();await assert.rejects(f.binding.ensure(id,{allowCreate:true,allowRepair:false}), e=>e instanceof CustomerBindingError&&e.code==='CARD_CUSTOMER_RELINK_REQUIRED');assert.deepEqual(f.stats(),{reference:'cus_stale',creates:0,stripeCreates:0,writes:0,reads:1});});
test('concurrent setup resolves one durable binding with same idempotent key and no deletion',async()=>{const f=make();const results=await Promise.all([f.binding.ensure(id,{allowCreate:true,allowRepair:true}),f.binding.ensure(id,{allowCreate:true,allowRepair:true})]);assert.deepEqual(results,['cus_new1','cus_new1']);assert.equal(f.stats().stripeCreates,1);assert.equal(f.stats().reference,'cus_new1');assert.equal(await f.binding.ensure(id,{allowCreate:true,allowRepair:true}),'cus_new1');assert.equal(f.stats().stripeCreates,1);});
test('first checkout creates only in empty binding, verifies mode/metadata',async()=>{const f=make(null);assert.equal(await f.binding.ensure(id,{allowCreate:true}), 'cus_new1');const owner=f.customers.get('cus_new1');owner.metadata.userId='another';await assert.rejects(f.binding.ensure(id,{allowCreate:true}),e=>e.code==='CARD_CUSTOMER_UNVERIFIED');assert.equal(f.stats().stripeCreates,1);});

test('existing checkout session only reusable with exact Customer, mode, order and owner metadata',()=>{const opts={sessionId:'cs_1',customerId:'cus_mine',orderId:'order_1',userId:id,expectedLivemode:false};const good={id:'cs_1',customer:'cus_mine',livemode:false,metadata:{platform:'afroeat',orderId:'order_1',userId:id}};assert.equal(verifyCheckoutSessionBinding(good,opts),good);for(const bad of [{...good,customer:'cus_foreign'},{...good,livemode:true},{...good,metadata:{...good.metadata,userId:'other'}},{...good,metadata:{...good.metadata,orderId:'other'}},{...good,id:'cs_other'}]) assert.throws(()=>verifyCheckoutSessionBinding(bad,opts),e=>e.code==='CARD_CUSTOMER_UNVERIFIED');});
