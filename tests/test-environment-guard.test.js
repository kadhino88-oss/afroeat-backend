'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { assertTestDatabase, assertTestMongoUri, testApiHealthUrl, assertTestApiReady } = require('../utils/testEnvironmentGuard');
const API='https://afroeat-api-test.vercel.app/api';
const TOKEN='fictive-health-token-long-enough';
const good={success:true,database:{connected:true,name:'afroeat_test',testSandbox:true}};
const mock=(body,status=200)=>async(url,options)=>{
  assert.equal(url,'https://afroeat-api-test.vercel.app/health');
  assert.equal(options.headers['x-health-token'], TOKEN);assert.equal(options.redirect,'error');
  return {status,json:async()=>body};
};
test('base et URI TEST exactes, pas de base ambiguë ou production',()=>{
  assert.doesNotThrow(()=>assertTestDatabase('afroeat_test'));
  assert.doesNotThrow(()=>assertTestMongoUri('mongodb+srv://fictif.invalid/afroeat_test?retryWrites=true'));
  for(const uri of ['mongodb://fictif.invalid/afroeatDB','mongodb://fictif.invalid','mongodb://fictif.invalid/afroeat_test?dbName=autre','https://fictif.invalid/afroeat_test']) assert.throws(()=>assertTestMongoUri(uri),/Refus/);
  for(const name of ['afroeatDB','afroeat_staging','',null]) assert.throws(()=>assertTestDatabase(name),/Refus/);
});
test('jeton limité à origine exacte, jamais transmis à un alias ou une redirection',async()=>{
  assert.equal(testApiHealthUrl(API),API.replace('/api','/health'));
  let calls=0;const fake=async()=>{calls++;};
  for (const bad of ['https://afroeat-api-staging.vercel.app/api','https://afroeat-api-test-autre.vercel.app/api',API+'?secret=x','https://other.invalid/api','http://afroeat-api-test.vercel.app/api']) await assert.rejects(assertTestApiReady(bad,TOKEN,{fetchImpl:fake}),/Refus/);
  await assert.rejects(assertTestApiReady(API,'court',{fetchImpl:fake}),/TOKEN requis/);
  assert.equal(calls,0);
});
test('preuve complète, clé mode TEST et nom de base autorisé nécessaires',async()=>{
  assert.equal(await assertTestApiReady(API,TOKEN,{fetchImpl:mock(good)}),true);
  for (const b of [{success:true,database:{connected:true}}, {success:true,database:{...good.database,name:'afroeatDB'}}, {success:true,database:{...good.database,testSandbox:false}}, {success:false,database:good.database}]) await assert.rejects(assertTestApiReady(API,TOKEN,{fetchImpl:mock(b)}));
  await assert.rejects(assertTestApiReady(API,TOKEN,{fetchImpl:mock(good,401)}),/non confirmée/);
});
test('503 transitoire récupéré avec limite de trois appels',async()=>{
  let n=0;
  assert.equal(await assertTestApiReady(API,TOKEN,{sleep:async()=>{},fetchImpl:async()=>({status:++n===1?503:200,json:async()=>good})}),true);
  assert.equal(n,2); n=0;
  await assert.rejects(assertTestApiReady(API,TOKEN,{sleep:async()=>{},fetchImpl:async()=>{n++;return {status:503};}}));assert.equal(n,3);
});

test('les deux scripts de données synthétiques vérifient l’URI puis le nom réel avant toute opération',()=>{
  const fs=require('node:fs');const path=require('node:path');
  for(const name of ['seed-test-restaurant','create-ui-admin']){
    const src=fs.readFileSync(path.join(__dirname,'..','scripts',name+'.js'),'utf8');
    const uri=src.indexOf('assertTestMongoUri(process.env.MONGO_URI)');
    const connect=src.indexOf('await mongoose.connect');
    const db=src.indexOf('assertTestDatabase(mongoose.connection.name)');
    const data=src.indexOf('await User.findOne');
    assert.ok(uri>=0 && uri<connect && connect<db && db<data);
    assert.match(src,/autoIndex: false, autoCreate: false/);
  }
});
