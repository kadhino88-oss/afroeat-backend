'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const User=require('../models/User'),Order=require('../models/Order');
const {updateMyAvailability,updateMyLocation,updateDeliveryMissionStatus}=require('../controllers/deliveryController');
const id='b'.repeat(24),oid='a'.repeat(24);
const res=()=>({statusCode:200,status(n){this.statusCode=n;return this},json(b){this.body=b;return this}});
const miss=()=>Object.assign(Error('synthetic race'),{name:'DocumentNotFoundError'});
const driverFixture=()=>({_id:id,role:'livreur',accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true,isAvailable:true,deliveryProfile:{},save:async()=>{}});
test('availability invalid input does not toggle, activation checks verified flags and write predicate',async t=>{
 let driver=driverFixture(),writes=0;driver.save=async()=>{writes++};
 t.mock.method(User,'findById',()=>({select:async()=>driver}));
 for(const available of [undefined,null,{},2,'bogus','']){let r=res();await updateMyAvailability({user:{_id:id},body:{available}},r);assert.equal(r.statusCode,400);}
 assert.equal(writes,0);assert.equal(driver.isAvailable,true);
 driver.isIdentityVerified=false;let denied=res();await updateMyAvailability({user:{_id:id},body:{available:true}},denied);assert.equal(denied.statusCode,403);assert.equal(writes,0);
 let off=res();await updateMyAvailability({user:{_id:id},body:{available:false}},off);assert.equal(off.statusCode,200);assert.equal(driver.isAvailable,false);assert.deepEqual(driver.$where,{role:'livreur',accountStatus:'active'});
 driver.isIdentityVerified=true;driver.save=async()=>{throw miss()};let race=res();await updateMyAvailability({user:{_id:id},body:{available:true}},race);assert.equal(race.statusCode,409);assert.deepEqual(driver.$where,{role:'livreur',accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true});
});
test('location rejects booleans/empty and foreign order before any write, guarded order and driver updates',async t=>{
 let driver=driverFixture(),driverWrites=0,orderWrites=0;driver.save=async()=>{driverWrites++};
 t.mock.method(User,'findById',async()=>driver);
 let order=null,filters=[];
 t.mock.method(Order,'findOne',f=>{filters.push(f);return {sort(){return this},populate(){return this},then(resolve){resolve(order)}}});
 for(const body of [{lat:true,lng:6},{lat:'',lng:'6'},{lat:46,lng:{}},{lat:91,lng:6},{lat:46,lng:6,orderId:'bad'},{lat:46,lng:6,orderId:''}]){
  let r=res();await updateMyLocation({user:{_id:id},body},r);assert.equal(r.statusCode,400);
 }
 assert.equal(driverWrites,0);assert.equal(filters.length,0);
 let foreign=res();await updateMyLocation({user:{_id:id},body:{lat:46,lng:6,orderId:oid}},foreign);assert.equal(foreign.statusCode,404);assert.equal(driverWrites,0);
 assert.deepEqual(filters.at(-1),{_id:oid,deliveryPerson:id,status:{$in:['En préparation','En livraison']}});
 order={_id:oid,status:'En livraison',save:async()=>{orderWrites++;throw miss()}};
 let race=res();await updateMyLocation({user:{_id:id},body:{lat:46,lng:6,orderId:oid}},race);assert.equal(race.statusCode,409);assert.equal(driverWrites,1);assert.equal(orderWrites,1);assert.deepEqual(order.$where,{deliveryPerson:id,status:{$in:['En préparation','En livraison']}});
 order=null;let own=res();await updateMyLocation({user:{_id:id},body:{lat:'46.2',lng:'6.1'}},own);assert.equal(own.statusCode,200);assert.equal(own.body.location.lat,46.2);assert.equal(own.body.order,null);assert.deepEqual(driver.$where,{role:'livreur',accountStatus:'active'});
});
test('mission transition verifies owner + previous status/payment at write; stale assignment prevents completion side effects',async t=>{
 const driver=driverFixture();t.mock.method(User,'findById',()=>({select:async()=>driver}));
 let writes=0;const order={_id:oid,user:'c'.repeat(24),status:'En livraison',deliveryPerson:id,paymentStatus:'Payé',paymentMethod:'card',save:async()=>{writes++;throw miss()}};
 t.mock.method(Order,'findOne',async()=>order);
 const r=res();await updateDeliveryMissionStatus({user:{_id:id},params:{id:oid},body:{status:'Livrée'}},r);assert.equal(r.statusCode,409);assert.equal(writes,1);assert.deepEqual(order.$where,{deliveryPerson:id,status:'En livraison',paymentStatus:'Payé',paymentMethod:'card'});
});
