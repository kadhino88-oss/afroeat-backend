'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {publicApiOrigin}=require('../utils/publicApiOrigin');
const {getPublicApiUrl}=require('../controllers/connectController');
const hosted={NODE_ENV:'production'};
const canonical='https://afroeat-api-test.vercel.app';
for(const suffix of ['', '/', '/api','/api/']) test('canonical API suffix '+JSON.stringify(suffix),()=>{
  const env={...hosted,PUBLIC_API_URL:canonical+suffix};assert.equal(publicApiOrigin(env),canonical);
  const base=getPublicApiUrl(env);assert.equal(base+'/api/payments/connect/return',canonical+'/api/payments/connect/return');
});
for(const suffix of ['/api/api','/other','/?q=1','#x','/foo/../api','/./api','/api?x=1','/api//']) test('reject malformed suffix '+suffix,()=>{
  const env={...hosted,PUBLIC_API_URL:canonical+suffix};assert.equal(publicApiOrigin(env),null);assert.throws(()=>getPublicApiUrl(env));
});
test('reject credentials, insecure host and placeholder',()=>{
  assert.equal(publicApiOrigin({...hosted,PUBLIC_API_URL:'https://foo@afroeat-api-test.vercel.app/api'}),null);
  assert.equal(publicApiOrigin({...hosted,PUBLIC_API_URL:'http://afroeat-api-test.vercel.app/api'}),null);
  assert.throws(()=>getPublicApiUrl({...hosted,PUBLIC_API_URL:'https://localhost/api'}));
  assert.throws(()=>getPublicApiUrl({...hosted,PUBLIC_API_URL:'https://fake.example/api'}));
});
test('fallback to Vercel canonical host when no explicit origin',()=>{
 const env={...hosted,VERCEL:'1',VERCEL_ENV:'production',VERCEL_PROJECT_PRODUCTION_URL:'afroeat-api-staging.vercel.app',VERCEL_URL:'some-build.vercel.app'};
 assert.equal(getPublicApiUrl(env),'https://afroeat-api-staging.vercel.app');assert.equal(publicApiOrigin({...env,PUBLIC_API_URL:'https://invalid/path'}),null);
});
