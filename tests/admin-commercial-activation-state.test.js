'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const Restaurant=require('../models/Restaurant');
const {getAdminRestaurantById}=require('../controllers/adminController');
const id='1'.repeat(24);
const response=()=>({statusCode:0,body:null,headers:{},set(k,v){this.headers[k]=v;return this},status(v){this.statusCode=v;return this},json(v){this.body=v;return this}});
test('admin details computes activation state on lean raw BSON, never echoes actor or corrupt value',async()=>{
 const original=Restaurant.findById;
 let queried=0;
 try{
  const date=new Date(Date.now()-1000);
  for(const [record,state,expected] of [
    [{},'not_activated',null],
    [{commercialActivatedAt:date,commercialActivatedBy:'sensitive actor'},'activated',date],
    [{commercialActivatedAt:date.toISOString()},'invalid',null],
    [{commercialActivatedAt:true},'invalid',null],
    [{commercialActivatedAt:null},'invalid',null],
    [{commercialActivatedAt:new Date(Date.now()+60000)},'invalid',null],
    [{commercialActivatedBy:'orphan actor'},'invalid',null],
  ]){
   Restaurant.findById=value=>{queried++;assert.equal(value,id);return {select:projection=>{assert.equal(projection,'+commercialActivatedBy');return {populate:()=>({lean:async()=>({_id:id,name:'Synthetic',...record})})}}}};
   const r=response();await getAdminRestaurantById({user:{role:'admin'},params:{id}},r);
   assert.equal(r.statusCode,200);assert.equal(r.body.restaurant.commercialActivationState,state);assert.deepEqual(r.body.restaurant.commercialActivatedAt,expected);assert.equal(Object.hasOwn(r.body.restaurant,'commercialActivatedBy'),false);assert.equal(r.headers['Cache-Control'],'no-store');
   assert.equal(r.body.restaurant._id,id);
  }
  for(const user of [undefined,{role:'client'},{role:'restaurant'},{role:'livreur'}]){
   const r=response();await getAdminRestaurantById({user,params:{id}},r);assert.equal(r.statusCode,403);assert.equal(r.body.restaurant,undefined);
  }
  assert.equal(queried,7);
  Restaurant.findById=()=>{throw Error('sensitive internal location')};const r=response();await getAdminRestaurantById({user:{role:'admin'},params:{id}},r);assert.equal(r.statusCode,500);assert.ok(!JSON.stringify(r.body).includes('sensitive'));
 }finally{Restaurant.findById=original}
});
