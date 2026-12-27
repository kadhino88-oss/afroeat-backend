'use strict';
// Actual application route: strictly synthetic test restaurant, existing TEST sandbox only.
// Does not open Stripe onboarding page, submit identity, create transfer, or change live env.
const {assertTestApiReady,assertTestDatabase,assertTestMongoUri}=require('../utils/testEnvironmentGuard');
const {TEST_OWNER_EMAIL}=require('../utils/testRestaurantSeed');
const mongoose=require('mongoose');const User=require('../models/User');const Stripe=require('stripe');
const API='https://afroeat-api-test.vercel.app/api';
const check=(b,m)=>{if(!b)throw new Error(m)};
async function call(method,path,body,token){const r=await fetch(API+path,{method,redirect:'error',signal:AbortSignal.timeout(25000),headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,body:await r.json().catch(()=>({}))}}
async function main(){
 const e=process.env;check(/^(sk|rk)_test_\S+$/.test(e.STRIPE_TEST_SECRET_KEY||''),'TEST_KEY_REQUIRED');check(e.TEST_MONGO_URI!==e.PLACES_MONGO_URI,'TEST_DB_REFUSED');check(e.TEST_OWNER_PASSWORD,'TEST_PASSWORD_REQUIRED');assertTestMongoUri(e.TEST_MONGO_URI);await assertTestApiReady(API,e.HEALTH_DETAILS_TOKEN);
 const stripe=new Stripe(e.STRIPE_TEST_SECRET_KEY,{timeout:15000,maxNetworkRetries:0});const bal=await stripe.balance.retrieve();check(bal.livemode===false,'STRIPE_MODE_REFUSED');console.log('PASS API, base et Stripe TEST attestés');
 const commerce=await call('GET','/restaurants/commerce-status');check(commerce.status===200&&commerce.body.marketplaceCommerceEnabled===false&&commerce.body.marketplaceTestCommerceEnabled===true,'LIVE_COMMERCE_REFUSED');
 await mongoose.connect(e.TEST_MONGO_URI,{autoIndex:false,autoCreate:false});
 try{
  assertTestDatabase(mongoose.connection.name);const before=await User.findOne({email:TEST_OWNER_EMAIL,role:'restaurant'}).select('_id stripeConnectAccountId').lean();check(before,'TEST_OWNER_MISSING');
  const login=await call('POST','/users/login',{email:TEST_OWNER_EMAIL,password:e.TEST_OWNER_PASSWORD,role:'restaurant'});const token=login.body.token||login.body.data?.token;check(login.status===200&&token,'TEST_LOGIN_FAILED');
  const initial=await call('GET','/payments/connect/status',undefined,token);check(initial.status===200&&initial.body.payoutsFeatureEnabled===false,'PAYOUTS_FLAG_REFUSED');console.log('PASS profil fictif et versements désactivés');
  const result=await call('POST','/payments/connect/onboarding-link',{countryCode:'CH'},token);
  const permittedCodes=['CONNECT_COUNTRIES_NOT_CONFIGURED'];
  if(result.status!==200){console.log('BLOCKER_ONBOARDING_TEST_HTTP_'+result.status+' code='+(permittedCodes.includes(result.body?.code)?result.body.code:'UNSPECIFIED'));return;}
  const url=new URL(result.body.url||'');check(url.protocol==='https:'&&url.hostname==='connect.stripe.com'&&!url.username&&!url.password,'BAD_ONBOARDING_URL');console.log('PASS Stripe a émis un lien d’onboarding TEST, lien non affiché');
  const after=await User.findById(before._id).select('stripeConnectAccountId countryCode').lean();check(/^acct_[A-Za-z0-9]+$/.test(after?.stripeConnectAccountId||'')&&after.countryCode==='CH','TEST_ACCOUNT_NOT_LINKED');
  const account=await stripe.accounts.retrieve(after.stripeConnectAccountId);check(account?.country==='CH'&&account.metadata?.platform==='afroeat'&&account.metadata?.userId===String(before._id),'PROVIDER_ACCOUNT_IDENTITY_MISMATCH');console.log('PASS compte restaurant de recette rattaché au fournisseur TEST');
  const status=await call('GET','/payments/connect/status',undefined,token);check(status.status===200&&status.body.payoutsFeatureEnabled===false,'PAYOUTS_FLAG_REFUSED');console.log('TEST_ACCOUNT_READY='+String(status.body.accountReady===true)+' ; aucun versement activé');
 } finally{await mongoose.disconnect()}
}
main().catch(e=>{console.error('QA_FAILED '+(/^[A-Z_0-9]+$/.test(e.message)?e.message:'GUARD_OR_NETWORK'));process.exitCode=1;});
