'use strict';
const assert=require('node:assert/strict');
const mongoose=require('mongoose');
const {assertTestApiReady,assertTestMongoUri,assertTestDatabase}=require('../utils/testEnvironmentGuard');
const {COLLECTION,TTL,exactIndexes}=require('../utils/sessionRevocations');
const API='https://afroeat-api-test.vercel.app/api';
(async()=>{
 try{
  assert.equal(process.env.GITHUB_RUN_ATTEMPT,'1');
  await assertTestApiReady(API,process.env.TEST_HEALTH_DETAILS_TOKEN);
  const flags=await fetch(API+'/restaurants/commerce-status',{redirect:'error',signal:AbortSignal.timeout(10000)});assert.equal(flags.status,200);const f=await flags.json();
  assert.equal(f.marketplaceCommerceEnabled,false);assert.equal(f.marketplaceTestCommerceEnabled,true);
  const key=String(process.env.STRIPE_TEST_SECRET_KEY||'');assert.match(key,/^(sk|rk)_test_[A-Za-z0-9]{10,}$/);
  const b=await fetch('https://api.stripe.com/v1/balance',{headers:{Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(10000)});assert.equal(b.status,200);assert.equal((await b.json()).livemode,false);
  const uri=String(process.env.TEST_MONGO_URI||'');assertTestMongoUri(uri);await mongoose.connect(uri,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});assertTestDatabase(mongoose.connection.name);
  assert.equal(COLLECTION,'auth_session_revocations_v1');assert.equal(TTL,'auth_session_revocations_expiry');
  console.log('QA-INDEX PASS strict TEST Mongo and Stripe guards');
  const db=mongoose.connection.db;assertTestDatabase(db.databaseName);
  const coll=db.collection(COLLECTION);
  const read=async()=>{try{return await coll.listIndexes({readPreference:'primary',maxTimeMS:5000}).toArray()}catch(e){if(e?.code===26)return [];throw e}};
  const before=await read();
  if(exactIndexes(before)) console.log('QA-INDEX PASS exact TTL already present (no write)');
  else{
   assert.ok(!before.some(i=>i.name===TTL||Object.hasOwn(i.key||{},'expiresAt')),'conflicting index; stop');
   if(before.length) assert.ok(before.some(i=>i.name==='_id_'&&JSON.stringify(Object.entries(i.key||{}))==='[["_id",1]]'),'id index not exact');
   const index=await coll.createIndex({expiresAt:1},{name:TTL,expireAfterSeconds:0,writeConcern:{w:'majority',wtimeoutMS:10000},maxTimeMS:20000});
   assert.equal(index,TTL);console.log('QA-INDEX PASS isolated TTL created');
  }
  assert.equal(exactIndexes(await read()),true);console.log('QA-INDEX PASS exact unique _id and TTL expiry zero independently re-read');
 }catch{console.log('QA-INDEX STOP guard/index not confirmed, no retry');process.exitCode=1}
 finally{await mongoose.disconnect().catch(()=>{})}
})();
