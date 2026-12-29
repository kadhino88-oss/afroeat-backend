'use strict';
// One explicitly authorized, zero-debit Stripe TEST Hosted Setup, genuine WebKit UI.
const crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),https=require('node:https');
const check=(ok,code)=>{if(!ok)throw Error(code)},pass=x=>console.log('PASS '+x);
const ORIGIN='https://localhost:4443', MONGO='mongodb://127.0.0.1:27017/afroeat_test?replicaSet=rs0';
const PIN='03f84cfc66a48ff77e0bc1b7c6eae1ff3331a0282d5ec5346262e0e1452fa6ac';
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const id=x=>typeof x==='string'?x:x?.id;
const allowed=new Set([ORIGIN,'https://checkout.stripe.com','https://js.stripe.com','https://api.stripe.com']);
const fixed=new Set(['CI_SCOPE','TEST_KEY','TEST_ACCOUNT','NO_REMOTE_ENV','MONGO_LOCAL','MONGO_FRESH','FIXTURE','TLS_LOCAL','BROWSER_LOGIN','GUEST_SETUP_REFUSED','CARD_BUTTON','HOSTED_NAVIGATION','SESSION_SCOPE','HOSTED_FORM','HOSTED_SAVE','HOSTED_RETURN','SETUP_COMPLETE','LIST_CARD','REAUTH_RETURN','REMOVE_UI','ZERO_DEBIT','CLEANUP_SCOPE','CLEANUP_FAILED','UNEXPECTED']);
const report=(stage,e)=>{console.log('FAIL '+(fixed.has(e?.message)?e.message:stage));process.exitCode=1};
const safeOrigin=url=>{try{const x=new URL(url);return /^https?:$/.test(x.protocol)?x.origin:'non-http'}catch{return 'invalid'}};
async function main(){
 let stage='CI_SCOPE',stripe,mongoose,User,uid,email,customerId,sessionId,pmId,backend,front,browser,context,created=false,setupAttempted=false,setupCalls=0;
 const blocked=new Set(),run=String(process.env.QA_HOSTED_RUN_ID||'');
 const exactCustomer=async idv=>{
  check(/^cus_[A-Za-z0-9_]{1,120}$/.test(idv||''),'CLEANUP_SCOPE');const c=await stripe.customers.retrieve(idv);
  check(c.id===idv&&c.livemode===false&&!c.deleted&&c.metadata?.platform==='afroeat'&&c.metadata?.userId===String(uid),'CLEANUP_SCOPE');return c;
 };
 const noDebit=async c=>{
  const [pi,ch]=await Promise.all([stripe.paymentIntents.list({customer:c,limit:1}),stripe.charges.list({customer:c,limit:1})]);
  check(pi.data?.length===0&&ch.data?.length===0,'ZERO_DEBIT');
 };
 const exactSession=async c=>{
  const list=await stripe.checkout.sessions.list({customer:c,limit:2});
  check(!list.has_more&&list.data?.length===1,'SESSION_SCOPE');const s=list.data[0];
  check(s.livemode===false&&s.mode==='setup'&&id(s.customer)===c&&s.metadata?.userId===String(uid)&&s.metadata?.platform==='afroeat'&&!s.payment_intent&&(!sessionId||s.id===sessionId),'SESSION_SCOPE');
  sessionId=s.id;return s;
 };
 const waitFor=async(fn,ms=12000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await fn())return true;await new Promise(r=>setTimeout(r,250))}return false};
 try{
  check(process.env.GITHUB_ACTIONS==='true'&&process.env.GITHUB_REF_NAME==='qa/saved-card-hosted-webkit-20261229'&&process.env.GITHUB_EVENT_NAME==='workflow_dispatch'&&process.env.QA_HOSTED_CONFIRMATION==='QA-HOSTED-SAVED-CARD-TEST-ZERO-DEBIT'&&/^[a-f0-9]{32}$/.test(run),'CI_SCOPE');
  const key=String(process.env.STRIPE_TEST_SECRET_KEY||'');check(/^sk_test_[A-Za-z0-9]{10,}$/.test(key),'TEST_KEY');
  check(!process.env.TEST_MONGO_URI&&!process.env.MONGO_URI&&!process.env.STRIPE_SECRET_KEY&&!process.env.RESEND_API_KEY,'NO_REMOTE_ENV');
  stage='TEST_ACCOUNT'; const Stripe=require('stripe');stripe=new Stripe(key,{maxNetworkRetries:0,timeout:15000});
  const [balance,account]=await Promise.all([stripe.balance.retrieve(),stripe.accounts.retrieve()]);
  check(balance.livemode===false&&typeof account.id==='string'&&sha(account.id)===PIN,'TEST_ACCOUNT');pass('same pinned AfroEat account, mode TEST false');
  process.env.NODE_ENV='test';process.env.AFROEAT_ENV='staging';process.env.STRIPE_SECRET_KEY=key;process.env.JWT_SECRET=crypto.randomBytes(48).toString('hex');process.env.MONGO_URI=MONGO;
  process.env.PUBLIC_WEB_URL=ORIGIN;process.env.CORS_ORIGINS=ORIGIN;process.env.CORS_EXTRA_ORIGINS='';process.env.STRIPE_SETUP_CURRENCY='chf';
  stage='MONGO_LOCAL';mongoose=require('mongoose');await mongoose.connect(MONGO,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});
  const db=mongoose.connection.db,build=await db.admin().command({buildInfo:1}),hello=await db.admin().command({hello:1});
  check(mongoose.connection.name==='afroeat_test'&&mongoose.connection.host==='127.0.0.1'&&/^7\./.test(build.version)&&hello.setName==='rs0'&&hello.isWritablePrimary===true&&hello.hosts?.length===1&&hello.hosts[0]==='127.0.0.1:27017','MONGO_LOCAL');
  stage='MONGO_FRESH';check((await db.listCollections({}, {nameOnly:true}).toArray()).length===0,'MONGO_FRESH');
  const {COLLECTION,TTL,exactIndexes}=require('../utils/sessionRevocations');await db.createCollection(COLLECTION);await db.collection(COLLECTION).createIndex({expiresAt:1},{name:TTL,expireAfterSeconds:0});check(exactIndexes(await db.collection(COLLECTION).listIndexes().toArray()),'MONGO_FRESH');pass('empty local Mongo7 and revocation TTL');
  stage='FIXTURE';User=require('../models/User');await User.createCollection();await User.createIndexes();uid=new mongoose.Types.ObjectId(sha('afroeat-card-hosted:'+run).slice(0,24));email='afroeat-hosted-'+run+'@example.invalid';
  const password='Qa-'+crypto.randomBytes(18).toString('hex')+'!aA7';
  await User.create({_id:uid,name:'QA hosted fictif',email,password,role:'client',accountStatus:'active',phone:'00000000',address:'Fixture exclusivement locale',country:'Suisse',isWorkAuthorized:true});created=true;
  const express=require('express'),{protect,logoutSession}=require('../middleware/authMiddleware'),{allowRoles}=require('../middleware/roleMiddleware'),{loginUser,getMe}=require('../controllers/userController');
  const {createSavedCardController}=require('../controllers/savedCardController');const h=createSavedCardController({stripe,User,expectedLivemode:false,setupEnabled:true});
  const app=express();app.disable('x-powered-by');app.use(express.json({limit:'4kb'}));const auth=[protect,allowRoles('client')];
  app.post('/api/users/login',loginUser);app.get('/api/users/me',...auth,getMe);app.post('/api/users/logout',logoutSession);
  app.get('/api/payments/cards',...auth,h.listSavedCards);
  app.post('/api/payments/cards/setup-session',...auth,(req,res,next)=>{
    if(req.body?.consentAccepted!==true||req.body?.returnUrl!==ORIGIN||setupCalls!==0)return res.status(400).json({success:false});
    setupCalls++;setupAttempted=true;return h.createCardSetupSession(req,res,next);
  });
  app.delete('/api/payments/cards/:paymentMethodId',...auth,h.removeSavedCard);
  // Public catalogue traffic during app boot is not a target; closed commerce only.
  app.get('/api/restaurants/commerce-status',(_q,r)=>r.json({success:true,marketplaceCommerceEnabled:false,marketplaceTestCommerceEnabled:false,marketplaceOrderSafetyReady:true}));
  app.use((_q,r)=>r.status(404).json({success:false}));
  backend=await new Promise((resolve,reject)=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));s.on('error',reject)});
  const base='http://127.0.0.1:'+backend.address().port+'/api';
  const web=path.resolve('current-frontend'),dist=path.resolve(web,'dist');
  const {createGateway}=require(path.join(web,'server/webSessionGateway.cjs'));
  const gateway=createGateway({config:{mode:'TEST',origin:ORIGIN,base,admin:false},fetchUpstream:async(u,o)=>{check(u.startsWith(base+'/'),'TLS_LOCAL');return fetch(u,{...o,redirect:'error'})}});
  const headers=(require(path.join(web,'vercel.json')).headers||[]).find(x=>x.source==='/(.*)')?.headers||[];
  const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.jpeg':'image/jpeg','.jpg':'image/jpeg','.webp':'image/webp','.svg':'image/svg+xml','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.ico':'image/x-icon'};
  stage='TLS_LOCAL';front=https.createServer({key:fs.readFileSync('/tmp/afroeat-hosted-tls.key'),cert:fs.readFileSync('/tmp/afroeat-hosted-tls.crt')},async(req,res)=>{
   try{
    const url=new URL(req.url,ORIGIN);if(url.origin!==ORIGIN)throw Error();
    if(url.pathname==='/api/web-session'){
     const chunks=[];let n=0;for await(const b of req){n+=b.length;if(n>8192)throw Error();chunks.push(b)}
     const r=await gateway(new Request(url,{method:req.method,headers:req.headers,body:['GET','HEAD'].includes(req.method)?undefined:Buffer.concat(chunks)}));
     res.statusCode=r.status;for(const [k,v] of r.headers)if(k!=='set-cookie')res.setHeader(k,v);const cookies=r.headers.getSetCookie();if(cookies.length)res.setHeader('set-cookie',cookies);res.end(Buffer.from(await r.arrayBuffer()));return;
    }
    if(req.method!=='GET'&&req.method!=='HEAD')throw Error();
    let wanted=decodeURIComponent(url.pathname);let file=path.resolve(dist,'.'+(wanted==='/'?'/index.html':wanted));if(!file.startsWith(dist+path.sep))throw Error();
    if(!fs.existsSync(file)||!fs.statSync(file).isFile()){const html=file+'.html';const index=path.join(file,'index.html');file=fs.existsSync(html)?html:fs.existsSync(index)?index:null}
    if(!file){res.writeHead(404);res.end();return}for(const x of headers)res.setHeader(x.key,x.value);
    res.setHeader('Content-Type',types[path.extname(file)]||'application/octet-stream');res.setHeader('Cache-Control','no-store');if(req.method==='HEAD')return res.end();fs.createReadStream(file).pipe(res);
   }catch{res.writeHead(400);res.end()}
  });
  await new Promise((resolve,reject)=>{front.listen(4443,'127.0.0.1',resolve);front.on('error',reject)});
  // On Ubuntu localhost may prefer ::1; WebKit should resolve 127.0.0.1 as fallback.
  const {webkit,devices}=require('playwright');browser=await webkit.launch({headless:true});
  context=await browser.newContext({...devices['iPhone 13'],locale:'fr-FR',ignoreHTTPSErrors:false,acceptDownloads:false,serviceWorkers:'block'});
  await context.route('**/*',async route=>{
   const r=route.request(),origin=safeOrigin(r.url());
   if(!allowed.has(origin)){blocked.add(origin);return route.abort('blockedbyclient')}
   // No browser PaymentIntent/Charge endpoints, even TEST.
   if(origin==='https://api.stripe.com'&&/(?:^|\/)(payment_intents|charges)(?:\/|$)/.test(new URL(r.url()).pathname)){blocked.add('prohibited-payment-endpoint');return route.abort('blockedbyclient')}
   return route.continue();
  });
  const page=await context.newPage();page.setDefaultTimeout(20000);
  const isLocal=()=>safeOrigin(page.url())===ORIGIN;
  const login=async()=>{
    stage='BROWSER_LOGIN';await page.getByLabel('Adresse email',{exact:true}).fill(email);await page.getByLabel('Mot de passe',{exact:true}).fill(password);
    await page.getByText('Se connecter',{exact:true}).last().click();
  };
  await page.goto(ORIGIN+'/auth/login?role=client',{waitUntil:'domcontentloaded'});await login();
  check(await waitFor(()=>isLocal()&&new URL(page.url()).pathname==='/explore',25000),'BROWSER_LOGIN');
  const sid=(await context.cookies(ORIGIN)).find(c=>c.name==='__Host-afroeat_session');check(sid?.httpOnly&&sid.secure&&sid.sameSite==='Lax','BROWSER_LOGIN');pass('real WebKit login, secure HttpOnly session');
  stage='CARD_BUTTON';await page.goto(ORIGIN+'/profile/payment',{waitUntil:'domcontentloaded'});
  const add=page.getByRole('button',{name:'Ajouter une carte',exact:true}),consent=page.getByRole('checkbox');
  await add.waitFor({state:'visible'});check(await add.isDisabled(),'CARD_BUTTON');await consent.click();check(await waitFor(async()=>!(await add.isDisabled()),15000),'CARD_BUTTON');
  stage='HOSTED_NAVIGATION';await add.click();check(await waitFor(()=>safeOrigin(page.url())==='https://checkout.stripe.com',30000),'HOSTED_NAVIGATION');
  check(setupCalls===1,'SESSION_SCOPE');customerId=(await User.findById(uid).select('stripeCustomerId'))?.stripeCustomerId;await exactCustomer(customerId);let session=await exactSession(customerId);check(session.status==='open','SESSION_SCOPE');await noDebit(customerId);pass('one real hosted setup session from browser consent, mode TEST');
  stage='HOSTED_FORM';
  const visibleField=async selectors=>{
    for(const f of page.frames())if(['https://checkout.stripe.com','https://js.stripe.com'].includes(safeOrigin(f.url()))){
      const loc=f.locator(selectors).filter({visible:true});if(await loc.count()===1)return loc;
    }return null;
  };
  const numberSel='input[name="cardNumber"],input[autocomplete="cc-number"]',expSel='input[name="cardExpiry"],input[autocomplete="cc-exp"]',cvcSel='input[name="cardCvc"],input[autocomplete="cc-csc"]';
  check(await waitFor(async()=>!!await visibleField(numberSel),20000),'HOSTED_FORM');
  const emailField=await visibleField('input[name="email"],input[autocomplete="email"]');if(emailField)await emailField.fill(email);
  const fields=[await visibleField(numberSel),await visibleField(expSel),await visibleField(cvcSel)];check(fields.every(Boolean),'HOSTED_FORM');
  // Official Stripe interactive TEST data, only visible hosted fields. No card data on our API.
  await fields[0].fill('4242424242424242');await fields[1].fill('1234');await fields[2].fill('123');
  const name=await visibleField('input[name="billingName"],input[autocomplete="cc-name"]');if(name)await name.fill('QA hosted fictif');
  const country=await visibleField('select[name="billingCountry"],select[autocomplete="country"]');if(country){const values=await country.locator('option').evaluateAll(xs=>xs.map(x=>x.value));if(values.includes('CH'))await country.selectOption('CH');}
  const postcode=await visibleField('input[name="billingPostalCode"],input[autocomplete="postal-code"]');if(postcode)await postcode.fill('1200');
  stage='HOSTED_SAVE';const save=page.getByRole('button',{name:/^(Save|Save card|Save payment method|Enregistrer|Enregistrer la carte|Enregistrer le moyen de paiement)$/i}).filter({visible:true});check(await waitFor(async()=>await save.count()===1&&await save.isEnabled(),15000),'HOSTED_SAVE');await save.click();
  stage='HOSTED_RETURN';check(await waitFor(()=>isLocal()&&new URL(page.url()).pathname==='/profile/payment'&&new URL(page.url()).searchParams.get('cardSetup')==='success',45000),'HOSTED_RETURN');
  stage='SETUP_COMPLETE';session=await exactSession(customerId);check(session.status==='complete'&&session.payment_status==='no_payment_required'&&!session.payment_intent&&!!session.setup_intent,'SETUP_COMPLETE');
  const intent=await stripe.setupIntents.retrieve(id(session.setup_intent));check(intent.livemode===false&&intent.status==='succeeded'&&id(intent.customer)===customerId,'SETUP_COMPLETE');pmId=id(intent.payment_method);check(/^pm_[A-Za-z0-9_]{6,120}$/.test(pmId||''),'SETUP_COMPLETE');
  const pm=await stripe.paymentMethods.retrieve(pmId);check(pm.livemode===false&&pm.type==='card'&&id(pm.customer)===customerId,'SETUP_COMPLETE');await noDebit(customerId);pass('real Hosted test setup complete, no debit');
  stage='LIST_CARD';await page.getByText('Retour de Stripe. Vérifie la liste de tes cartes enregistrées.',{exact:true}).waitFor({state:'visible'});await page.getByText(/••••\s*4242/).waitFor({state:'visible'});pass('same browser return, neutral hint and saved card visible');
  // One Hosted session only. Now simulate cookie separation on local return route,
  // not another Stripe visit and not another setup. Real re-auth and list.
  stage='REAUTH_RETURN';await context.clearCookies();await page.goto(ORIGIN+'/profile/payment?cardSetup=success',{waitUntil:'domcontentloaded'});
  check(await waitFor(()=>isLocal()&&new URL(page.url()).pathname==='/auth/login'&&new URL(page.url()).searchParams.get('intent')==='saved-card-return',20000),'REAUTH_RETURN');
  await login();check(await waitFor(()=>isLocal()&&new URL(page.url()).pathname==='/profile/payment'&&new URL(page.url()).searchParams.get('cardSetup')==='success',25000),'REAUTH_RETURN');
  await page.getByText('Retour de Stripe. Vérifie la liste de tes cartes enregistrées.',{exact:true}).waitFor({state:'visible'});await page.getByText(/••••\s*4242/).waitFor({state:'visible'});check(setupCalls===1,'REAUTH_RETURN');pass('cookie-loss return resumes client after genuine login, no new setup');
  stage='REMOVE_UI';page.once('dialog',d=>d.accept());const remove=page.getByRole('button',{name:'Supprimer cette carte',exact:true});await remove.click();
  check(await waitFor(async()=>await page.getByText(/••••\s*4242/).count()===0,20000),'REMOVE_UI');
  const detached=await stripe.paymentMethods.retrieve(pmId);check(detached.livemode===false&&detached.customer===null,'REMOVE_UI');await noDebit(customerId);
  check(await db.collection('orders').countDocuments({user:uid})===0&&setupCalls===1,'ZERO_DEBIT');pass('browser remove confirmed detached and zero PaymentIntent/Charge/order');
 }catch(e){report(stage,e)}
 finally{
  if(browser)await browser.close().catch(()=>{});
  if(created&&stripe&&mongoose){
   try{
    const u=await User.findOne({_id:uid,email,role:'client'}).select('stripeCustomerId');
    if(u?.stripeCustomerId){check(!customerId||customerId===u.stripeCustomerId,'CLEANUP_SCOPE');customerId=u.stripeCustomerId}
    if(customerId){
     await exactCustomer(customerId);await noDebit(customerId);
     const sessions=await stripe.checkout.sessions.list({customer:customerId,limit:2});check(!sessions.has_more&&sessions.data.length<=1,'CLEANUP_SCOPE');
     for(const s of sessions.data){check(s.mode==='setup'&&s.livemode===false&&id(s.customer)===customerId&&s.metadata?.userId===String(uid)&&s.metadata?.platform==='afroeat'&&!s.payment_intent&&(!sessionId||s.id===sessionId),'CLEANUP_SCOPE');if(s.status==='open')await stripe.checkout.sessions.expire(s.id);else check(['complete','expired'].includes(s.status),'CLEANUP_SCOPE')}
     const methods=await stripe.paymentMethods.list({customer:customerId,type:'card',limit:2});check(!methods.has_more&&methods.data.length<=1,'CLEANUP_SCOPE');
     for(const method of methods.data){check(method.livemode===false&&id(method.customer)===customerId&&(!pmId||method.id===pmId),'CLEANUP_SCOPE');await stripe.paymentMethods.detach(method.id)}
     await noDebit(customerId);const d=await stripe.customers.del(customerId);check(d.deleted===true&&d.id===customerId,'CLEANUP_FAILED');pass('exact TEST customer/checkout cleanup');
    }else check(!setupAttempted,'CLEANUP_FAILED');
   }catch(e){report('CLEANUP_FAILED',e)}
   try{const d=await User.deleteOne({_id:uid,email,role:'client'});check(d.deletedCount===1&&!(await User.exists({_id:uid})),'CLEANUP_FAILED');pass('exact synthetic user removed')}catch(e){report('CLEANUP_FAILED',e)}
  }
  if(front)await new Promise(r=>front.close(r));if(backend)await new Promise(r=>backend.close(r));if(mongoose)await mongoose.disconnect();
  // No URLs, traces, screenshots or request bodies; only blocked HTTPS origins.
  for(const origin of blocked)console.log('BLOCKED_ORIGIN '+origin);console.log('SETUP_CALL_COUNT '+setupCalls);
 }
}
main().catch(()=>report('UNEXPECTED',{}));
