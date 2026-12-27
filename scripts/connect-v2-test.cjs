'use strict';
// Single Accounts v2 recipient test for the *existing* separate-charges-and-transfers model.
// This sandbox uses the currently intended marketplace liability configuration, never real funds or a platform-profile change.
const {assertTestApiReady,assertTestDatabase,assertTestMongoUri}=require('../utils/testEnvironmentGuard');
const {TEST_OWNER_EMAIL}=require('../utils/testRestaurantSeed');const User=require('../models/User');const mongoose=require('mongoose');const Stripe=require('stripe');
const API='https://afroeat-api-test.vercel.app/api';
function must(ok,code){if(!ok)throw new Error(code)}
const accountParams=(id)=>({display_name:'AfroEat restaurant fictif – recette V2',contact_email:TEST_OWNER_EMAIL,identity:{country:'ch'},dashboard:'express',defaults:{responsibilities:{fees_collector:'application',losses_collector:'application'}},configuration:{recipient:{capabilities:{stripe_balance:{stripe_transfers:{requested:true}}}}},metadata:{userId:String(id),platform:'afroeat',testPurpose:'sandbox_marketplace_v2'}});
async function main(){
 const e=process.env;must(/^(sk|rk)_test_\S+$/.test(e.STRIPE_TEST_SECRET_KEY||''),'TEST_KEY_REQUIRED');must(e.TEST_MONGO_URI!==e.PLACES_MONGO_URI,'TEST_DB_REFUSED');assertTestMongoUri(e.TEST_MONGO_URI);await assertTestApiReady(API,e.HEALTH_DETAILS_TOKEN);
 const stripe=new Stripe(e.STRIPE_TEST_SECRET_KEY,{timeout:18000,maxNetworkRetries:0});must((await stripe.balance.retrieve()).livemode===false,'STRIPE_TEST_REFUSED');
 const status=await fetch(API+'/restaurants/commerce-status',{redirect:'error',signal:AbortSignal.timeout(10000)});const body=await status.json();must(status.ok&&body.marketplaceCommerceEnabled===false&&body.marketplaceTestCommerceEnabled===true,'LIVE_GATE_REFUSED');
 console.log('PASS API, Stripe et base TEST attestés');
 await mongoose.connect(e.TEST_MONGO_URI,{autoIndex:false,autoCreate:false});
 try{
  assertTestDatabase(mongoose.connection.name);const user=await User.findOne({email:TEST_OWNER_EMAIL,role:'restaurant'}).select('_id stripeConnectAccountId').lean();must(user&&!user.stripeConnectAccountId,'TEST_USER_ALREADY_LINKED_OR_MISSING');
  let account;try{account=await stripe.v2.core.accounts.create(accountParams(user._id),{idempotencyKey:'afroeat_qa_recipient_v2_20261227_'+user._id});}catch(err){const msg=String(err?.message||'');const type=/^Stripe[A-Za-z]+Error$/.test(String(err?.type||''))?err.type:'unknown';const reason=/losses.collector|loss liability|negative balance|losses collector/i.test(msg)?'PLATFORM_LOSS_LIABILITY_UNAVAILABLE':/accounts v2|not enabled|access/i.test(msg)?'ACCOUNTS_V2_UNAVAILABLE':/recipient|capabilit/i.test(msg)?'RECIPIENT_CAPABILITY_UNAVAILABLE':'PROVIDER_REJECTED';console.log('BLOCKER '+reason+' '+type);return;}
  must(account?.livemode===false&&/^acct_[A-Za-z0-9]+$/.test(account?.id||''),'V2_ACCOUNT_MODE_UNATTESTED');console.log('PASS compte destinataire marketplace V2 créé en TEST (non lié à la base, aucune donnée réelle)');
  const link=await stripe.v2.core.accountLinks.create({account:account.id,use_case:{type:'account_onboarding',account_onboarding:{refresh_url:API+'/payments/connect/refresh?test=1',return_url:API+'/payments/connect/return'}}});must(link?.livemode===false&&['accounts.stripe.com','connect.stripe.com'].includes(new URL(link.url).hostname),'V2_LINK_UNATTESTED');console.log('PASS lien onboarding Stripe V2 émis en TEST, non ouvert et non affiché');
  // No changes to user records or payout flags. No payment, transfer or KYC.
 }finally{await mongoose.disconnect();}
}
if(require.main===module)main().catch(e=>{console.error('QA_FAILED '+(/^[A-Z_0-9]+$/.test(e.message)?e.message:'GUARD_OR_NETWORK'));process.exitCode=1;});module.exports={accountParams};
