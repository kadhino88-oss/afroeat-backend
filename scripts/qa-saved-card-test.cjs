'use strict';
// Candidate only. Do not invoke without explicit approval and pinned TEST account hash.
// One ephemeral local Mongo, one synthetic user, one SetupIntent, no charges or orders.
const crypto=require('node:crypto');
const SAFE_DB='afroeat_test';
const LOCAL_URI='mongodb://127.0.0.1:27017/afroeat_test?replicaSet=rs0';
const must=(condition,code)=>{if(!condition)throw new Error(code)};
const step=(name)=>console.log('PASS '+name);
const fail=code=>{console.log('FAIL '+code);process.exitCode=1};
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const codes=new Set([
 'CI_SCOPE','TEST_KEY','ACCOUNT_PROOF','STRIPE_TEST_MODE','STRIPE_ACCOUNT_MISMATCH','MONGO_LOCAL_ONLY',
 'MONGO_PRIMARY','MONGO_VERSION','EMPTY_DB','FIXTURE_COLLISION','LOGIN','GUEST_REFUSED','EMPTY_CARDS',
 'CONSENT_REFUSED','CONSENT_NO_CUSTOMER','SETUP_INTENT','CUSTOMER_BINDING','SETUP_OWNER','SETUP_STATUS',
 'PAYMENT_METHOD_SCOPE','LIST_CARD','DEFAULT_CARD','DELETE_CARD','LIST_EMPTY','DETACHED','ZERO_DEBIT',
 'CLEANUP_OWNER','CLEANUP_INCOMPLETE','DB_CLEANUP','NO_LOCAL_ORDERS','UNEXPECTED'
]);
const known=e=>codes.has(e?.message)?e.message:'UNEXPECTED';
async function main(){
 let mongoose,server,stripe,User,uid,email,token,customerId,setupId,paymentMethodId,fixtureCreated=false,cleanupFailure=false;
 let stage='CI_SCOPE';const run=String(process.env.QA_CARD_RUN_ID||''),expectedAccountHash=String(process.env.QA_STRIPE_TEST_ACCOUNT_SHA256||'');
 const key=String(process.env.STRIPE_TEST_SECRET_KEY||'');
 const checkTestObject=(obj,code)=>must(obj?.livemode===false,code);
 const scalarId=x=>typeof x==='string'?x:x?.id||'';
 const exactCustomer=async id=>{
   must(/^cus_[A-Za-z0-9_]{1,120}$/.test(id||''),'CLEANUP_OWNER');
   const object=await stripe.customers.retrieve(id);
   checkTestObject(object,'CLEANUP_OWNER');
   must(object.id===id&&!object.deleted&&object.metadata?.platform==='afroeat'&&object.metadata?.userId===String(uid),'CLEANUP_OWNER');
   return object;
 };
 const verifyNoDebit=async id=>{
   const [pi,charges]=await Promise.all([stripe.paymentIntents.list({customer:id,limit:1}),stripe.charges.list({customer:id,limit:1})]);
   must(Array.isArray(pi.data)&&pi.data.length===0&&Array.isArray(charges.data)&&charges.data.length===0,'ZERO_DEBIT');
 };
 try {
   must(process.env.GITHUB_ACTIONS==='true'&&process.env.GITHUB_REF_NAME==='qa/saved-card-stripe-test-20261229'&&process.env.GITHUB_EVENT_NAME==='workflow_dispatch'&&process.env.QA_CARD_CONFIRMATION==='QA-SAVED-CARD-STRIPE-TEST-ZERO-DEBIT'&&/^[a-f0-9]{32}$/.test(run),'CI_SCOPE');
   must(/^sk_test_[A-Za-z0-9]{10,}$/.test(key),'TEST_KEY');
   must(/^[a-f0-9]{64}$/.test(expectedAccountHash),'ACCOUNT_PROOF');
   // Refuse any inherited URI, Stripe fallback, mail, provider or credential.
   must(!process.env.TEST_MONGO_URI&&!process.env.MONGO_URI&&!process.env.STRIPE_SECRET_KEY&&!process.env.RESEND_API_KEY,'MONGO_LOCAL_ONLY');
   process.env.NODE_ENV='test';process.env.AFROEAT_ENV='staging';process.env.STRIPE_SECRET_KEY=key;
   process.env.JWT_SECRET=crypto.randomBytes(48).toString('hex');process.env.MONGO_URI=LOCAL_URI;
   const Stripe=require('stripe');stripe=new Stripe(key,{maxNetworkRetries:0,timeout:15000});
   stage='STRIPE_TEST_MODE';const balance=await stripe.balance.retrieve();checkTestObject(balance,'STRIPE_TEST_MODE');
   stage='STRIPE_ACCOUNT_MISMATCH';const account=await stripe.accounts.retrieve();
   must(typeof account?.id==='string'&&/^acct_[A-Za-z0-9]+$/.test(account.id)&&sha(account.id)===expectedAccountHash,'STRIPE_ACCOUNT_MISMATCH');
   step('dedicated-account-hash-and-test-mode');
   stage='MONGO_LOCAL_ONLY';mongoose=require('mongoose');
   await mongoose.connect(LOCAL_URI,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});
   must(mongoose.connection.name===SAFE_DB&&mongoose.connection.host==='127.0.0.1','MONGO_LOCAL_ONLY');
   stage='MONGO_VERSION';const db=mongoose.connection.db,build=await db.admin().command({buildInfo:1});must(/^7\./.test(build.version),'MONGO_VERSION');
   stage='MONGO_PRIMARY';const hello=await db.admin().command({hello:1});
   must(hello.isWritablePrimary===true&&hello.setName==='rs0'&&Array.isArray(hello.hosts)&&hello.hosts.length===1&&hello.hosts[0]==='127.0.0.1:27017','MONGO_PRIMARY');
   stage='EMPTY_DB';must((await db.listCollections({}, {nameOnly:true}).toArray()).length===0,'EMPTY_DB');
   const {COLLECTION,TTL,exactIndexes}=require('../utils/sessionRevocations');
   await db.createCollection(COLLECTION);await db.collection(COLLECTION).createIndex({expiresAt:1},{name:TTL,expireAfterSeconds:0});
   must(exactIndexes(await db.collection(COLLECTION).listIndexes().toArray()),'MONGO_PRIMARY');
   step('empty-local-mongo-7-rs0-and-session-index');
   stage='FIXTURE_COLLISION';User=require('../models/User');await User.createCollection();await User.createIndexes();
   uid=new mongoose.Types.ObjectId(sha('afroeat-card-qa:'+run).slice(0,24));
   email='afroeat-card-'+run+'@example.invalid';
   must(!(await User.exists({_id:uid}))&&!(await User.exists({email})),'FIXTURE_COLLISION');
   const password='Qa-'+crypto.randomBytes(18).toString('hex')+'!aA7';
   await User.create({_id:uid,name:'QA carte fictive',email,password,role:'client',accountStatus:'active',phone:'00000000',address:'Fixture exclusivement locale',country:'Suisse',isWorkAuthorized:true});
   fixtureCreated=true;
   const express=require('express'),{protect}=require('../middleware/authMiddleware'),{allowRoles}=require('../middleware/roleMiddleware');
   const {loginUser}=require('../controllers/userController');
   const {createSavedCardController}=require('../controllers/savedCardController');
   const handlers=createSavedCardController({stripe,User,expectedLivemode:false,setupEnabled:true});
   const app=express();app.disable('x-powered-by');app.use(express.json({limit:'4kb'}));
   app.post('/api/users/login',loginUser);
   const auth=[protect,allowRoles('client')];
   app.get('/api/payments/cards',...auth,handlers.listSavedCards);
   app.post('/api/payments/cards/setup-intent',...auth,handlers.createCardSetupIntent);
   app.patch('/api/payments/cards/:paymentMethodId/default',...auth,handlers.setDefaultSavedCard);
   app.delete('/api/payments/cards/:paymentMethodId',...auth,handlers.removeSavedCard);
   server=await new Promise((resolve,reject)=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));s.on('error',reject)});
   const base='http://127.0.0.1:'+server.address().port;
   const call=async(method,path,body,authorized=true)=>{
      const response=await fetch(base+path,{method,redirect:'error',signal:AbortSignal.timeout(30000),
       headers:{'Content-Type':'application/json',...(authorized&&token?{Authorization:'Bearer '+token}:{})},
       body:body===undefined?undefined:JSON.stringify(body)});
      return {status:response.status,body:await response.json()};
   };
   stage='LOGIN';const login=await call('POST','/api/users/login',{email,password,role:'client'},false);
   must(login.status===200&&login.body.success&&typeof login.body.token==='string'&&String(login.body.user?._id||login.body.user?.id)===String(uid),'LOGIN');token=login.body.token;step('real-model-and-login');
   stage='GUEST_REFUSED';must((await call('GET','/api/payments/cards',undefined,false)).status===401,'GUEST_REFUSED');
   stage='EMPTY_CARDS';let list=await call('GET','/api/payments/cards');must(list.status===200&&Array.isArray(list.body.cards)&&list.body.cards.length===0,'EMPTY_CARDS');
   stage='CONSENT_REFUSED';must((await call('POST','/api/payments/cards/setup-intent',{consentAccepted:false})).status===400,'CONSENT_REFUSED');
   stage='CONSENT_NO_CUSTOMER';must(!(await User.findById(uid).select('stripeCustomerId')).stripeCustomerId,'CONSENT_NO_CUSTOMER');step('guest-denied-and-consent-no-customer');
   stage='SETUP_INTENT';const setup=await call('POST','/api/payments/cards/setup-intent',{consentAccepted:true});
   must(setup.status===200&&setup.body.success&&/^seti_[A-Za-z0-9]+$/.test(setup.body.setupIntentId||'')&&typeof setup.body.clientSecret==='string','SETUP_INTENT');
   setupId=setup.body.setupIntentId;
   stage='CUSTOMER_BINDING';const saved=await User.findById(uid).select('stripeCustomerId');customerId=saved?.stripeCustomerId;
   await exactCustomer(customerId);
   stage='SETUP_OWNER';const intent=await stripe.setupIntents.retrieve(setupId);checkTestObject(intent,'SETUP_OWNER');
   must(intent.id===setupId&&scalarId(intent.customer)===customerId&&intent.metadata?.userId===String(uid)&&intent.metadata?.platform==='afroeat'&&intent.usage==='off_session'&&intent.status==='requires_payment_method','SETUP_OWNER');
   await verifyNoDebit(customerId);step('actual-setup-intent-test-owned-no-debit');
   stage='SETUP_STATUS';
   // Official Stripe test PaymentMethod only; never a raw card number and never PaymentIntent.
   const done=await stripe.setupIntents.confirm(setupId,{payment_method:'pm_card_visa'},{idempotencyKey:'afroeat-qa-card-confirm-'+run});
   checkTestObject(done,'SETUP_STATUS');must(done.status==='succeeded'&&done.id===setupId&&scalarId(done.customer)===customerId&&done.metadata?.userId===String(uid),'SETUP_STATUS');
   paymentMethodId=scalarId(done.payment_method);
   stage='PAYMENT_METHOD_SCOPE';must(/^pm_[A-Za-z0-9_]{6,120}$/.test(paymentMethodId)&&paymentMethodId!=='pm_card_visa','PAYMENT_METHOD_SCOPE');
   const pm=await stripe.paymentMethods.retrieve(paymentMethodId);checkTestObject(pm,'PAYMENT_METHOD_SCOPE');must(pm.type==='card'&&scalarId(pm.customer)===customerId,'PAYMENT_METHOD_SCOPE');
   stage='LIST_CARD';list=await call('GET','/api/payments/cards');
   must(list.status===200&&list.body.cards?.length===1&&list.body.cards[0].id===paymentMethodId&&Object.keys(list.body.cards[0]).every(k=>['id','brand','last4','expMonth','expYear','isDefault'].includes(k)),'LIST_CARD');step('real-confirmation-and-authenticated-list');
   stage='DEFAULT_CARD';must((await call('PATCH','/api/payments/cards/'+paymentMethodId+'/default',{})).status===200,'DEFAULT_CARD');
   list=await call('GET','/api/payments/cards');must(list.body.defaultPaymentMethod===paymentMethodId&&list.body.cards[0]?.isDefault===true,'DEFAULT_CARD');
   stage='DELETE_CARD';must((await call('DELETE','/api/payments/cards/'+paymentMethodId)).status===200,'DELETE_CARD');
   stage='LIST_EMPTY';list=await call('GET','/api/payments/cards');must(list.status===200&&list.body.cards?.length===0&&list.body.defaultPaymentMethod===null,'LIST_EMPTY');
   stage='DETACHED';const detached=await stripe.paymentMethods.retrieve(paymentMethodId);checkTestObject(detached,'DETACHED');must(detached.customer===null,'DETACHED');
   stage='ZERO_DEBIT';await verifyNoDebit(customerId);
   stage='NO_LOCAL_ORDERS';must(await db.collection('orders').countDocuments({user:uid})===0,'NO_LOCAL_ORDERS');step('default-remove-detached-zero-paymentintents-zero-charges');
 }catch(e){fail(codes.has(e?.message)?known(e):stage)}
 finally {
   if(fixtureCreated&&stripe&&mongoose){
    try {
      const user=await User.findOne({_id:uid,email,role:'client'}).select('stripeCustomerId');
      if(user?.stripeCustomerId){must(!customerId||customerId===user.stripeCustomerId,'CLEANUP_OWNER');customerId=user.stripeCustomerId}
      if(customerId){
        await exactCustomer(customerId);await verifyNoDebit(customerId);
        // Enumerate only the exact fresh customer's test SetupIntents; no other account data.
        const intents=await stripe.setupIntents.list({customer:customerId,limit:2});must(!intents.has_more&&intents.data.length<=1,'CLEANUP_INCOMPLETE');
        for(const i of intents.data){checkTestObject(i,'CLEANUP_OWNER');must(scalarId(i.customer)===customerId&&i.metadata?.userId===String(uid)&&i.metadata?.platform==='afroeat'&&(!setupId||setupId===i.id),'CLEANUP_OWNER');if(['requires_payment_method','requires_confirmation','requires_action'].includes(i.status)){await stripe.setupIntents.cancel(i.id)}else must(['succeeded','canceled'].includes(i.status),'CLEANUP_INCOMPLETE')}
        const remaining=await stripe.paymentMethods.list({customer:customerId,type:'card',limit:2});must(!remaining.has_more&&remaining.data.length<=1,'CLEANUP_INCOMPLETE');
        for(const pm of remaining.data){checkTestObject(pm,'CLEANUP_OWNER');must(scalarId(pm.customer)===customerId&&(!paymentMethodId||paymentMethodId===pm.id),'CLEANUP_OWNER');await stripe.paymentMethods.detach(pm.id)}
        await verifyNoDebit(customerId);const deleted=await stripe.customers.del(customerId);must(deleted.deleted===true&&deleted.id===customerId,'CLEANUP_INCOMPLETE');
        step('exact-test-customer-cleanup');
      }else if(setupId){throw Error('CLEANUP_INCOMPLETE')}
      // No retry if ambiguous Stripe create failed before storing customerId.
      else if(stage==='SETUP_INTENT'){throw Error('CLEANUP_INCOMPLETE')}
    }catch(e){cleanupFailure=true;fail(codes.has(e?.message)?known(e):'CLEANUP_INCOMPLETE')}
    try {
      const removed=await User.deleteOne({_id:uid,email,role:'client'});
      must(removed.deletedCount===1&&!(await User.exists({_id:uid})),'DB_CLEANUP');step('exact-synthetic-db-fixture-removed');
    }catch{cleanupFailure=true;fail('DB_CLEANUP')}
   }
   if(server)await new Promise(resolve=>server.close(resolve));
   if(mongoose)await mongoose.disconnect();
   if(cleanupFailure)console.log('STOP cleanup ambiguous; no automatic retry. Recover only exact synthetic ID derived from approved run ID.');
 }
}
main().catch(()=>fail('UNEXPECTED'));
