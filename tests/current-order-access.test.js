'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Order=require('../models/Order'),Restaurant=require('../models/Restaurant'),OrderMessage=require('../models/OrderMessage');
const {getOrderById,getOrderTracking,updateOrderStatus,updateDriverLocation,assignDriverToOrder}=require('../controllers/orderController');
const {listOrderMessages,postOrderMessage}=require('../controllers/orderChatController');
const oid='a'.repeat(24),owner='b'.repeat(24),other='c'.repeat(24),rid='d'.repeat(24);
const req=(role,body={})=>({user:{_id:owner,role,name:'Fixture'},order:{_id:oid,user:owner,deliveryPerson:owner,restaurant:{_id:rid,owner},status:'En livraison',selfDelivery:false,fulfillment:'delivery'},body});
const res=()=>({statusCode:200,status(n){this.statusCode=n;return this},json(b){this.body=b;return this}});
const query=data=>({populate(){return this},sort(){return this},limit(){return this},select(){return this},lean(){return this},then(resolve){resolve(data)}});
test('fresh detail/tracking deny stale driver/customer and restaurant ownership, admin explicit',async t=>{
 let result={_id:oid,user:other,deliveryPerson:other,restaurant:{_id:rid,owner:other},status:'En livraison'};
 const filters=[];t.mock.method(Order,'findOne',f=>{filters.push(f);return query(result)});
 let ownerOk=false;t.mock.method(Restaurant,'exists',async()=>ownerOk?{_id:rid}:null);
 for(const fn of [getOrderById,getOrderTracking])for(const role of ['client','livreur','restaurant']){
  let r=res();await fn(req(role),r);assert.equal(r.statusCode,403);assert.equal(r.body.order,undefined);
 }
 assert.ok(filters.some(f=>f.user===owner));assert.ok(filters.some(f=>f.deliveryPerson===owner));
 ownerOk=true;result={...result,restaurant:{_id:rid,owner}};
 let good=res();await getOrderById(req('restaurant'),good);assert.equal(good.statusCode,200);assert.equal(filters.at(-1).restaurant,rid);
 let admin=res();await getOrderTracking(req('admin'),admin);assert.equal(admin.statusCode,200);assert.deepEqual(filters.at(-1),{_id:oid});
});
test('chat rechecks after message read; foreign/invalid message denied before creation',async t=>{
 let n=0;const current={_id:oid,user:owner,deliveryPerson:other,restaurant:{_id:rid,owner:other},status:'En livraison'};
 t.mock.method(Order,'findOne',()=>query(++n===1?current:{...current,user:other}));
 t.mock.method(OrderMessage,'find',()=>query([{text:'Private fixture'}]));
 const create=t.mock.method(OrderMessage,'create',async()=>{throw Error('unexpected chat write')});
 const r=res();await listOrderMessages(req('client'),r);assert.equal(r.statusCode,403);assert.equal(r.body.messages,undefined);
 const p=res();await postOrderMessage(req('client',{text:'hello'}),p);assert.equal(p.statusCode,403);assert.equal(create.mock.callCount(),0);
 n=0;const malformed=res();await postOrderMessage(req('client',{text:{nested:true}}),malformed);assert.equal(malformed.statusCode,400);assert.equal(create.mock.callCount(),0);
});
test('status and GPS fresh ownership/invalid coordinate, race no side effects',async t=>{
 let row=null;const filters=[];
 t.mock.method(Order,'findOne',f=>{filters.push(f);return query(row)});
 let r=res();await updateOrderStatus(req('livreur',{status:'Livrée'}),r);assert.equal(r.statusCode,404);
 r=res();await updateDriverLocation(req('livreur',{lat:true,lng:6}),r);assert.equal(r.statusCode,400);
 r=res();await updateDriverLocation(req('livreur',{lat:46,lng:6}),r);assert.equal(r.statusCode,404);
 row={_id:oid,user:other,deliveryPerson:owner,restaurant:rid,status:'En livraison',paymentStatus:'Payé',paymentMethod:'card',selfDelivery:false,fulfillment:'delivery',statusHistory:[],save:async()=>{throw Object.assign(Error('synthetic race'),{name:'DocumentNotFoundError'})}};
 r=res();await updateOrderStatus(req('livreur',{status:'Livrée'}),r);assert.equal(r.statusCode,409);assert.equal(row.$where.deliveryPerson,owner);assert.equal(row.$where.status,'En livraison');assert.equal(row.$where.paymentStatus,'Payé');
 row.status='En livraison';r=res();await updateDriverLocation(req('livreur',{lat:46,lng:6}),r);assert.equal(r.statusCode,409);assert.equal(row.$where.deliveryPerson,owner);
});

test('manual assignment checks current restaurant owner and duplicate response is current',async t=>{
 const User=require('../models/User');
 let owned=false,calls=0;
 t.mock.method(Restaurant,'exists',async()=>owned?{_id:rid}:null);
 const current={_id:oid,user:other,restaurant:rid,deliveryPerson:other,status:'En préparation',selfDelivery:false};
 t.mock.method(Order,'findOne',()=>query(++calls===1?current:{...current,deliveryPerson:'e'.repeat(24)}));
 const userRead=t.mock.method(User,'findById',()=>({select:async()=>({_id:other,name:'Fixture',role:'livreur',accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true,isAvailable:true})}));
 let r=res();await assignDriverToOrder(req('restaurant',{deliveryPerson:other}),r);assert.equal(r.statusCode,403);assert.equal(userRead.mock.callCount(),0);
 owned=true;r=res();await assignDriverToOrder(req('restaurant',{deliveryPerson:other}),r);assert.equal(r.statusCode,409);assert.equal(r.body.order,undefined);
});
