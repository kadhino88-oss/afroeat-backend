'use strict';
// Read only, separate from the mutation. This script never imports the app or Mongo.
const crypto=require('node:crypto');
const fail=code=>{console.log('FAIL '+code);process.exitCode=1};
(async()=>{
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_NAME!=='qa/saved-card-stripe-test-20261229'||process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||process.env.QA_CARD_CONFIRMATION!=='QA-SAVED-CARD-STRIPE-PREFLIGHT-READ-ONLY')return fail('CI_SCOPE');
 const key=String(process.env.STRIPE_TEST_SECRET_KEY||'');
 if(!/^sk_test_[A-Za-z0-9]{10,}$/.test(key))return fail('TEST_KEY_UNAVAILABLE_OR_WRONG_MODE');
 if(process.env.TEST_MONGO_URI||process.env.MONGO_URI||process.env.STRIPE_SECRET_KEY||process.env.RESEND_API_KEY)return fail('UNEXPECTED_ENV');
 try{
  const Stripe=require('stripe'),stripe=new Stripe(key,{maxNetworkRetries:0,timeout:15000});
  const balance=await stripe.balance.retrieve();
  if(balance?.livemode!==false)return fail('STRIPE_TEST_MODE_UNCONFIRMED');
  const account=await stripe.accounts.retrieve();
  if(typeof account?.id!=='string'||!/^acct_[A-Za-z0-9]+$/.test(account.id))return fail('ACCOUNT_ID_INVALID');
  const accountHash=crypto.createHash('sha256').update(account.id).digest('hex');
  // Public CI output is deliberately hash-only. Name only if it exactly matches
  // a non-personal project/brand; never print arbitrary account profile data.
  const names=[account.business_profile?.name,account.settings?.dashboard?.display_name].filter(x=>typeof x==='string');
  const brand=names.find(n=>/^(afro[ -]?eat|bk entreprise|bk entreprises)$/i.test(n.trim()));
  console.log('PASS STRIPE_TEST_BALANCE_MODE_FALSE');
  console.log('TEST_ACCOUNT_SHA256='+accountHash);
  console.log('TEST_ACCOUNT_BRAND='+ (brand?brand.trim().toUpperCase():'UNVERIFIED_OR_NONPUBLIC'));
  console.log('PASS READ_ONLY_NO_CUSTOMER_NO_INTENT');
 }catch{return fail('TEST_ACCOUNT_READ_UNAVAILABLE')}
})().catch(()=>fail('UNEXPECTED'));
