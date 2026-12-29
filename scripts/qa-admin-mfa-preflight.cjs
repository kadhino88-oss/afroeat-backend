'use strict';
const assert=require('node:assert/strict'),mongoose=require('mongoose');
const {assertTestApiReady,assertTestMongoUri,assertTestDatabase}=require('../utils/testEnvironmentGuard');
const User=require('../models/User'),VerificationDocument=require('../models/VerificationDocument'),VerificationFile=require('../models/VerificationFile');
const API='https://afroeat-api-test.vercel.app/api';
(async()=>{try{
 assert.equal(process.env.GITHUB_RUN_ATTEMPT,'1');
 await assertTestApiReady(API,process.env.TEST_HEALTH_DETAILS_TOKEN);
 const flags=await fetch(API+'/restaurants/commerce-status',{redirect:'error',signal:AbortSignal.timeout(10000)});assert.equal(flags.status,200);
 const f=await flags.json();assert.equal(f.marketplaceCommerceEnabled,false);assert.equal(f.marketplaceTestCommerceEnabled,true);
 const key=String(process.env.STRIPE_TEST_SECRET_KEY||'');assert.match(key,/^(sk|rk)_test_[A-Za-z0-9]{10,}$/);
 const b=await fetch('https://api.stripe.com/v1/balance',{headers:{Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(10000)});assert.equal(b.status,200);assert.equal((await b.json()).livemode,false);
 const uri=String(process.env.TEST_MONGO_URI||'');assertTestMongoUri(uri);
 await mongoose.connect(uri,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});assertTestDatabase(mongoose.connection.name);assertTestDatabase(mongoose.connection.db.databaseName);
 console.log('QA-ADMIN-PREFLIGHT PASS strict TEST API/Mongo/Stripe guard');
 const opts={readPreference:'primary',maxTimeMS:10000};
 const results={fileCount:await VerificationFile.countDocuments({},opts),metadataCount:await VerificationDocument.countDocuments({},opts),mfaEnabled:await User.countDocuments({'twoFactor.enabled':true},opts),mfaSecret:await User.countDocuments({'twoFactor.secret':{$exists:true,$ne:null}},opts),mfaPending:await User.countDocuments({'twoFactor.pendingSecret':{$exists:true,$ne:null}},opts)};
 for(const [k,v] of Object.entries(results)){assert.ok(Number.isSafeInteger(v)&&v>=0);console.log('QA-ADMIN-PREFLIGHT '+k+'='+v);}
 assert.equal(results.fileCount,0);assert.equal(results.mfaEnabled,0);assert.equal(results.mfaSecret,0);assert.equal(results.mfaPending,0);
 console.log('QA-ADMIN-PREFLIGHT PASS no encrypted files or MFA state in isolated QA; metadata count reported only');
 }catch{console.log('QA-ADMIN-PREFLIGHT STOP guards or encrypted state not zero; no changes');process.exitCode=1}
 finally{await mongoose.disconnect().catch(()=>{})}})();
