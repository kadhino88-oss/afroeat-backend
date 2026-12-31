'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const mongoose=require('mongoose');
const Order=require('../models/Order');
const Restaurant=require('../models/Restaurant');
const stale=require('../utils/staleOrders');
let maintenance=0;
stale.maybeExpireStaleOrders=async()=>{maintenance++;};
const {getOrders,getOrdersByUser,getOrdersByRestaurant,canAccessOrder}=require('../controllers/orderController');
const id=()=>new mongoose.Types.ObjectId();
const owner=id(),other=id(),courier=id(),client=id(),merchant=id(),orderId=id();
const ctx=(role,_id=owner,params={})=>({user:{role,_id},query:{},params});
function response(){
 return {code:200,body:null,status(n){this.code=n;return this},json(v){this.body=v;return this}};
}
function fakeQuery(value){
 return {sort(){return this},populate(){return this},then(ok,fail){return Promise.resolve(value).then(ok,fail)}};
}
async function withModels(t,fn){
 const originals={find:Order.find,findById:Order.findById,restaurantFind:Restaurant.find,restaurantFindById:Restaurant.findById};
 const filters=[];let restaurantDoc={_id:merchant,owner};
 let orderDoc={_id:orderId,user:client,deliveryPerson:courier,restaurant:{owner}};
 maintenance=0;
 Order.find=(filter)=>{filters.push(filter);return fakeQuery([])};
 Order.findById=()=>fakeQuery(orderDoc);
 Restaurant.find=(filter)=>({select:async()=>{assert.deepEqual(filter,{owner});return [{_id:merchant}]}});
 Restaurant.findById=()=>({select:async()=>restaurantDoc});
 try{await fn({filters,setRestaurant(v){restaurantDoc=v},setOrder(v){orderDoc=v},getMaintenance:()=>maintenance})}
 finally{Order.find=originals.find;Order.findById=originals.findById;Restaurant.find=originals.restaurantFind;Restaurant.findById=originals.restaurantFindById;}
}
test('ownerless restaurant listing cannot expose orders to an unrelated restaurant account',async t=>withModels(t,async m=>{
 m.setRestaurant({_id:merchant,owner:null});
 const r=response();await getOrdersByRestaurant(ctx('restaurant',other,{restaurantId:String(merchant)}),r);
 assert.equal(r.code,403);assert.equal(m.filters.length,0);assert.equal(m.getMaintenance(),0);
}));
test('another restaurant is denied before global stale-order maintenance',async t=>withModels(t,async m=>{
 const r=response();await getOrdersByRestaurant(ctx('restaurant',other,{restaurantId:String(merchant)}),r);
 assert.equal(r.code,403);assert.equal(m.filters.length,0);assert.equal(m.getMaintenance(),0);
}));
test('unknown role cannot fall through to an unscoped order list',async t=>withModels(t,async m=>{
 const r=response();await getOrders(ctx('legacy-unknown'),r);
 assert.equal(r.code,403);assert.equal(m.filters.length,0);
}));
test('controller denies non-admin direct user listing before any maintenance',async t=>withModels(t,async m=>{
 const r=response();await getOrdersByUser(ctx('client',client,{userId:String(other)}),r);
 assert.equal(r.code,403);assert.equal(m.filters.length,0);assert.equal(m.getMaintenance(),0);
}));
test('invalid or missing restaurant ownership fails without business side effects',async t=>withModels(t,async m=>{
 let r=response();await getOrdersByRestaurant(ctx('restaurant',owner,{restaurantId:'not-id'}),r);
 assert.equal(r.code,400);assert.equal(m.getMaintenance(),0);
 m.setRestaurant(null);r=response();await getOrdersByRestaurant(ctx('restaurant',owner,{restaurantId:String(merchant)}),r);
 assert.equal(r.code,404);assert.equal(m.getMaintenance(),0);assert.equal(m.filters.length,0);
}));
test('authorized restaurant owner and admin retain correct merchant scope',async t=>withModels(t,async m=>{
 let r=response();await getOrdersByRestaurant(ctx('restaurant',owner,{restaurantId:String(merchant)}),r);
 assert.equal(r.code,200);assert.deepEqual(m.filters[0],{restaurant:String(merchant)});
 m.setRestaurant({_id:merchant,owner:null});r=response();
 await getOrdersByRestaurant(ctx('admin',other,{restaurantId:String(merchant)}),r);
 assert.equal(r.code,200);assert.deepEqual(m.filters[1],{restaurant:String(merchant)});
}));
test('client, courier, restaurant and admin order lists retain exact role filters',async t=>withModels(t,async m=>{
 for(const req of [ctx('client',client),ctx('livreur',courier),ctx('restaurant',owner),ctx('admin',other)]){
   const r=response();await getOrders(req,r);assert.equal(r.code,200);
 }
 assert.deepEqual(m.filters,[{user:client},{deliveryPerson:courier},{restaurant:{$in:[merchant]}},{}]);
}));
test('an unrelated account and mismatched role cannot access an order by ID',async t=>withModels(t,async m=>{
 for(const req of [ctx('restaurant',client,{id:String(orderId)}),ctx('client',courier,{id:String(orderId)}),ctx('legacy-unknown',client,{id:String(orderId)}),ctx('client',other,{id:String(orderId)})]){
  const r=response();let next=0;await canAccessOrder(req,r,()=>next++);
  assert.equal(r.code,403);assert.equal(next,0);
 }
}));
test('authorized order participants and admin preserve access',async t=>withModels(t,async m=>{
 for(const req of [ctx('client',client,{id:String(orderId)}),ctx('livreur',courier,{id:String(orderId)}),ctx('restaurant',owner,{id:String(orderId)}),ctx('admin',other,{id:String(orderId)})]){
  const r=response();let next=0;await canAccessOrder(req,r,()=>next++);assert.equal(next,1);assert.ok(req.order);
 }
}));
