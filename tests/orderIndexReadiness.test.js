'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { exactIndex, createIndexReadiness } = require('../utils/orderIndexReadiness');
const good = () => ({ name: 'unique_user_idempotency_key', key: {user:1,idempotencyKey:1}, unique:true,partialFilterExpression:{idempotencyKey:{$type:'string'}} });
test('accepts exactly the intended unique index', () => { assert.equal(exactIndex([good()]), true); });
for (const [name, alter] of [
  ['wrong name', i=>({...i,name:'other'})],['not unique', i=>({...i,unique:false})],
  ['sparse index',i=>({...i,sparse:true})],['building',i=>({...i,buildUUID:'pending'})],
  ['reverse keys',i=>({...i,key:{idempotencyKey:1,user:1}})],['extra key',i=>({...i,key:{user:1,idempotencyKey:1,status:1}})],
  ['wrong direction',i=>({...i,key:{user:-1,idempotencyKey:1}})],['missing partial',i=>({...i,partialFilterExpression:undefined})],
  ['wrong type',i=>({...i,partialFilterExpression:{idempotencyKey:{$type:'object'}}})],
  ['extra partial predicate',i=>({...i,partialFilterExpression:{idempotencyKey:{$type:'string'},user:{$exists:true}}})],
  ['non simple collation',i=>({...i,collation:{locale:'en'}})],
]) test(name+' fails closed',()=>assert.equal(exactIndex([alter(good())]),false));
test('no matching index and duplicate descriptors fail closed',()=>{assert.equal(exactIndex([]),false);assert.equal(exactIndex([good(),good()]),false);assert.equal(exactIndex(null),false)});
test('explicit simple collation accepted',()=>assert.equal(exactIndex([{...good(),collation:{locale:'simple'}}]),true));
test('cache is for public checks only; a fresh mutation reattests',async()=>{
 let count=0, data=[good()], time=0, db={};const ready=createIndexReadiness({getTarget:()=>({db,name:'orders'}),readIndexes:async()=>{count++;return data},now:()=>time});
 assert.equal(await ready(),true);data=[];assert.equal(await ready(),true);assert.equal(count,1);assert.equal(await ready({fresh:true}),false);assert.equal(count,2);assert.equal(await ready(),false);
});
test('cache expires',async()=>{let count=0,time=0;const db={};const ready=createIndexReadiness({getTarget:()=>({db,name:'orders'}),readIndexes:async()=>{count++;return [good()]},now:()=>time,cacheMs:10});await ready();time=11;await ready();assert.equal(count,2)});
test('metadata failure and timeout fail closed',async()=>{const db={};let reject=true;const ready=createIndexReadiness({getTarget:()=>({db,name:'orders'}),readIndexes:()=>reject?Promise.reject(new Error('mock')):new Promise(()=>{}),timeoutMs:10});assert.equal(await ready({fresh:true}),false);reject=false;assert.equal(await ready({fresh:true}),false)});
test('target identity changed during check fails closed',async()=>{let db={};let release;const ready=createIndexReadiness({getTarget:()=>({db,name:'orders'}),readIndexes:()=>new Promise(r=>{release=r})});const p=ready({fresh:true});await Promise.resolve();db={};release([good()]);assert.equal(await p,false)});
test('concurrent fresh requests coalesce without using prior cache',async()=>{let n=0;const db={};const ready=createIndexReadiness({getTarget:()=>({db,name:'orders'}),readIndexes:async()=>{n++;return [good()]}});assert.deepEqual(await Promise.all([ready({fresh:true}),ready({fresh:true})]),[true,true]);assert.equal(n,1)});
test('no connected target does not make a DB request',async()=>{let n=0;const ready=createIndexReadiness({getTarget:()=>null,readIndexes:async()=>{n++;return [good()]}});assert.equal(await ready({fresh:true}),false);assert.equal(n,0)});
test('real controller blocks missing key and unconfirmed index before any order lookup',async()=>{
 process.env.JWT_SECRET='x'.repeat(48);
 const readiness=require('../utils/orderIndexReadiness'), runtime=require('../utils/runtimeEnvironment');
 const originalReady=readiness.isOrderIdempotencyReady, originalReal=runtime.isRealProduction, originalLocked=runtime.isProductionLocked;let metadataChecks=0,lookups=0;
 readiness.isOrderIdempotencyReady=async({fresh}={})=>{assert.equal(fresh,true);metadataChecks++;return false};
 runtime.isRealProduction=()=>true;runtime.isProductionLocked=()=>false;
 const Order=require('../models/Order'), origFind=Order.findOne;Order.findOne=()=>{lookups++;throw new Error('no document read allowed')};
 const {createOrder}=require('../controllers/orderController');const base={user:{role:'client',_id:'650000000000000000000001'},body:{restaurant:'650000000000000000000002',items:[{menuItem:'650000000000000000000003',quantity:1}],fulfillment:'pickup'}};
 const result=async(req)=>{let r={statusCode:null,body:null,status(c){this.statusCode=c;return this},json(b){this.body=b;return this}};await createOrder(req,r);return r};
 try{
   const missing=await result({...base,get:()=>undefined});assert.equal(missing.statusCode,400);assert.equal(missing.body.code,'IDEMPOTENCY_KEY_REQUIRED');assert.equal(metadataChecks,0);
   const unsafe=await result({...base,get:()=> 'valid-fake-key'});assert.equal(unsafe.statusCode,503);assert.equal(unsafe.body.code,'ORDER_IDEMPOTENCY_NOT_READY');assert.equal(metadataChecks,1);assert.equal(lookups,0);
 }finally{readiness.isOrderIdempotencyReady=originalReady;runtime.isRealProduction=originalReal;runtime.isProductionLocked=originalLocked;Order.findOne=origFind}
});
test('real commerce-status HTTP route keeps live sales closed if index is missing',async()=>{
 process.env.JWT_SECRET='x'.repeat(48);
 const readiness=require('../utils/orderIndexReadiness'), runtime=require('../utils/runtimeEnvironment');
 const oldReady=readiness.isOrderIdempotencyReady,oldReal=runtime.isRealProduction,oldStatus=runtime.getMarketplaceCommerceStatus;
 const Restaurant=require('../models/Restaurant'), oldFind=Restaurant.collection.findOne;
 let activated=false,lookup=0;Restaurant.collection.findOne=async(filter)=>{lookup++;assert.equal(filter.commercialActivatedAt.$type,'date');return activated?{_id:'fixture'}:null};
 let ready=false,checks=0;readiness.isOrderIdempotencyReady=async()=>{checks++;return ready};runtime.isRealProduction=()=>true;runtime.getMarketplaceCommerceStatus=()=>({marketplaceCommerceEnabled:true,marketplaceTestCommerceEnabled:false});
 const express=require('express');const router=require('../routes/restaurantRoutes');const app=express();app.use('/api/restaurants',router);
 const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
 try{
 const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/restaurants/commerce-status');assert.equal(r.status,200);let data=await r.json();assert.deepEqual(data,{marketplaceCommerceEnabled:false,marketplaceTestCommerceEnabled:false,marketplaceOrderSafetyReady:false});
 ready=true;const r2=await fetch('http://127.0.0.1:'+server.address().port+'/api/restaurants/commerce-status');assert.equal(r2.status,200);data=await r2.json();assert.equal(data.marketplaceCommerceEnabled,false);assert.equal(data.marketplaceOrderSafetyReady,true);assert.equal(lookup,1);
 activated=true;const r3=await fetch('http://127.0.0.1:'+server.address().port+'/api/restaurants/commerce-status');data=await r3.json();assert.equal(data.marketplaceCommerceEnabled,true);assert.equal(checks,3);assert.equal(lookup,2);assert.equal(r.headers.get('cache-control'),'no-store');
 }finally{server.close();readiness.isOrderIdempotencyReady=oldReady;runtime.isRealProduction=oldReal;runtime.getMarketplaceCommerceStatus=oldStatus;Restaurant.collection.findOne=oldFind}
});
