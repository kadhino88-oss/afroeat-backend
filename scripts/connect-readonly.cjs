'use strict';
// Read-only verification. Never create an account, send a transfer, seed MongoDB, or print identities.
const { assertTestApiReady, assertTestMongoUri, assertTestDatabase } = require('../utils/testEnvironmentGuard');
const { TEST_OWNER_EMAIL, TEST_COURIER_EMAIL } = require('../utils/testRestaurantSeed');
const API='https://afroeat-api-test.vercel.app/api';
async function inspect({env=process.env, mongoose, User, Stripe, log=console.log, attest=assertTestApiReady}) {
  const key=String(env.STRIPE_TEST_SECRET_KEY||'');
  if(!/^(sk|rk)_test_\S+$/.test(key))throw new Error('TEST_KEY_REQUIRED');
  if(!env.TEST_MONGO_URI||env.TEST_MONGO_URI===env.PLACES_MONGO_URI)throw new Error('TEST_DB_REQUIRED');
  assertTestMongoUri(env.TEST_MONGO_URI);
  await attest(API,env.HEALTH_DETAILS_TOKEN);
  const stripe=new Stripe(key,{maxNetworkRetries:0,timeout:10000});
  const balance=await stripe.balance.retrieve();
  if(balance?.livemode!==false)throw new Error('STRIPE_TEST_UNATTESTED');
  log('PASS Stripe mode TEST attesté (aucun montant lu ou affiché).');
  await mongoose.connect(env.TEST_MONGO_URI,{autoIndex:false,autoCreate:false});
  try{
    assertTestDatabase(mongoose.connection.name);
    const rows=[];
    for(const [role,email] of [['restaurant',TEST_OWNER_EMAIL],['livreur',TEST_COURIER_EMAIL]]){
      const user=await User.findOne({email,role}).select('role countryCode stripeConnectAccountId stripeConnectTransfersEnabled stripeConnectPayoutsEnabled').lean();
      if(!user){ rows.push({role,found:false,linked:false});continue; }
      const linked=/^acct_[A-Za-z0-9]+$/.test(String(user.stripeConnectAccountId||''));
      const out={role,found:true,linked,dbCapabilityReady:user.stripeConnectTransfersEnabled===true&&user.stripeConnectPayoutsEnabled===true};
      if(linked){
        try{
          const acct=await stripe.v2.core.accounts.retrieve(user.stripeConnectAccountId,{include:['configuration.recipient']});
          out.providerReady=acct?.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status==='active';
        }catch(error){out.providerReady=false;out.providerRead='unavailable';}
      }
      rows.push(out);
    }
    log('Résultat vérifié (aucune donnée personnelle) : '+JSON.stringify(rows));
    log(rows.every(r=>r.linked&&r.dbCapabilityReady&&r.providerReady)?'READY_TEST_CONNECT':'BLOCKER_TEST_CONNECT_NOT_ATTESTED');
    return rows;
  }finally{await mongoose.disconnect();}
}
if(require.main===module)inspect({mongoose:require('mongoose'),User:require('../models/User'),Stripe:require('stripe')}).catch(()=>{console.error('CONNECT_READONLY_FAILED: contrôle interrompu sans modification.');process.exitCode=1;});
module.exports={inspect};
