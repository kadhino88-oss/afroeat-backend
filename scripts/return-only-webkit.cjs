'use strict';
// No provider, no secrets, no setup endpoints. Actual WebKit + exact UI + real local auth/BFF.
const crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),https=require('node:https');
const check=(ok,code)=>{if(!ok)throw Error(code)},pass=x=>console.log('PASS '+x);
const ORIGIN='https://localhost:4443', MONGO='mongodb://127.0.0.1:27017/afroeat_test?replicaSet=rs0';
const fixed=new Set(['CI_SCOPE','UNEXPECTED_SECRET','MONGO_LOCAL','MONGO_FRESH','FIXTURE','TLS_LOCAL','GUEST_RETURN','BROWSER_LOGIN','CARD_LIST','ACCOUNT_ISOLATION','CANCEL_PERSIST','CANCEL_DISMISS','ROLE_ISOLATION','NO_SETUP','CLEANUP','UNEXPECTED']);
const report=(stage,e)=>{console.log('FAIL '+(fixed.has(e?.message)?e.message:stage));process.exitCode=1};
const safeOrigin=url=>{try{const x=new URL(url);return /^https?:$/.test(x.protocol)?x.origin:'non-http'}catch{return 'invalid'}};
async function main(){
 let stage='CI_SCOPE',mongoose,User,backend,front,browser,context;
 const users=[],reads=[],blocked=new Set();let setupCalls=0,externalProviderReads=0;
 const waitFor=async(fn,ms=15000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await fn())return true;await new Promise(r=>setTimeout(r,250))}return false};
 try{
  check(process.env.GITHUB_ACTIONS==='true'&&process.env.GITHUB_REF_NAME==='qa/card-return-webkit-local-20261229'&&process.env.GITHUB_EVENT_NAME==='workflow_dispatch'&&process.env.QA_RETURN_CONFIRMATION==='QA-CARD-RETURN-WEBKIT-NO-PROVIDER','CI_SCOPE');
  check(!process.env.STRIPE_TEST_SECRET_KEY&&!process.env.STRIPE_SECRET_KEY&&!process.env.TEST_MONGO_URI&&!process.env.MONGO_URI&&!process.env.RESEND_API_KEY,'UNEXPECTED_SECRET');
  process.env.NODE_ENV='test';process.env.JWT_SECRET=crypto.randomBytes(48).toString('hex');process.env.MONGO_URI=MONGO;
  stage='MONGO_LOCAL';mongoose=require('mongoose');await mongoose.connect(MONGO,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});
  const db=mongoose.connection.db,build=await db.admin().command({buildInfo:1}),hello=await db.admin().command({hello:1});
  check(mongoose.connection.name==='afroeat_test'&&mongoose.connection.host==='127.0.0.1'&&/^7\./.test(build.version)&&hello.setName==='rs0'&&hello.isWritablePrimary===true&&hello.hosts?.length===1&&hello.hosts[0]==='127.0.0.1:27017','MONGO_LOCAL');
  stage='MONGO_FRESH';check((await db.listCollections({}, {nameOnly:true}).toArray()).length===0,'MONGO_FRESH');
  const {COLLECTION,TTL,exactIndexes}=require('../utils/sessionRevocations');await db.createCollection(COLLECTION);await db.collection(COLLECTION).createIndex({expiresAt:1},{name:TTL,expireAfterSeconds:0});check(exactIndexes(await db.collection(COLLECTION).listIndexes().toArray()),'MONGO_FRESH');
  stage='FIXTURE';User=require('../models/User');await User.createCollection();await User.createIndexes();
  async function create(role,marker,last4){
   const uid=new mongoose.Types.ObjectId(),email='return-'+marker+'-'+crypto.randomBytes(8).toString('hex')+'@example.invalid',password='Qa-'+crypto.randomBytes(12).toString('hex')+'!aA7';
   const stripeCustomerId=role==='client'?'cus_fixture_'+marker:null;
   await User.create({_id:uid,name:'QA retour '+marker,email,password,role,accountStatus:'active',phone:'00000000',address:'Fixture locale',country:'Suisse',isWorkAuthorized:true,...(stripeCustomerId?{stripeCustomerId}:{})});
   const fixture={uid,email,password,role,stripeCustomerId,last4,marker};users.push(fixture);return fixture;
  }
  const a=await create('client','a','1234'),b=await create('client','b','9876'),partner=await create('restaurant','restaurant',null);
  const lookup=id=>users.find(u=>u.stripeCustomerId===id);
  // Strict local fake payment-method list; the exact backend's ownership and mode guards still run.
  const fakeStripe={customers:{retrieve:async id=>{const u=lookup(id);check(!!u,'ACCOUNT_ISOLATION');return{id,livemode:false,metadata:{platform:'afroeat',userId:String(u.uid)},invoice_settings:{default_payment_method:null}}}},paymentMethods:{list:async({customer,type})=>{const u=lookup(customer);check(!!u&&type==='card','ACCOUNT_ISOLATION');return{data:[{id:'pm_fixture_'+u.marker,type:'card',customer,livemode:false,card:{brand:'visa',last4:u.last4,exp_month:12,exp_year:2034}}]}}}};
  const express=require('express'),{protect,logoutSession}=require('../middleware/authMiddleware'),{allowRoles}=require('../middleware/roleMiddleware'),{loginUser,getMe}=require('../controllers/userController'),{createSavedCardController}=require('../controllers/savedCardController');
  const h=createSavedCardController({stripe:fakeStripe,User,expectedLivemode:false,setupEnabled:true});const app=express();app.disable('x-powered-by');app.use(express.json({limit:'4kb'}));
  app.post('/api/users/login',loginUser);app.get('/api/users/me',protect,getMe);app.post('/api/users/logout',logoutSession);
  app.get('/api/payments/cards',protect,allowRoles('client'),(q,r)=>{reads.push(String(q.user._id));return h.listSavedCards(q,r)});
  app.post('/api/payments/cards/setup-session',(_q,r)=>{setupCalls++;r.status(403).json({success:false})});
  app.post('/api/payments/cards/setup-intent',(_q,r)=>{setupCalls++;r.status(403).json({success:false})});
  app.get('/api/restaurants/commerce-status',(_q,r)=>r.json({success:true,marketplaceCommerceEnabled:false,marketplaceTestCommerceEnabled:false,marketplaceOrderSafetyReady:true}));
  app.use((_q,r)=>r.status(404).json({success:false}));
  backend=await new Promise((resolve,reject)=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));s.on('error',reject)});
  const base='http://127.0.0.1:'+backend.address().port+'/api',web=path.resolve('current-frontend'),dist=path.resolve(web,'dist');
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
    let wanted=decodeURIComponent(url.pathname),file=path.resolve(dist,'.'+(wanted==='/'?'/index.html':wanted));if(!file.startsWith(dist+path.sep))throw Error();
    if(!fs.existsSync(file)||!fs.statSync(file).isFile()){const html=file+'.html',index=path.join(file,'index.html');file=fs.existsSync(html)?html:fs.existsSync(index)?index:null}
    if(!file){res.writeHead(404);res.end();return}for(const x of headers)res.setHeader(x.key,x.value);
    res.setHeader('Content-Type',types[path.extname(file)]||'application/octet-stream');res.setHeader('Cache-Control','no-store');if(req.method==='HEAD')return res.end();fs.createReadStream(file).pipe(res);
   }catch{res.writeHead(400);res.end()}
  });
  await new Promise((resolve,reject)=>{front.listen(4443,'127.0.0.1',resolve);front.on('error',reject)});
  const {webkit,devices}=require('playwright');browser=await webkit.launch({headless:true});
  context=await browser.newContext({...devices['iPhone 13'],locale:'fr-FR',ignoreHTTPSErrors:false,acceptDownloads:false,serviceWorkers:'block'});
  await context.route('**/*',async route=>{const origin=safeOrigin(route.request().url());if(origin!==ORIGIN){blocked.add(origin);if(origin.includes('stripe'))externalProviderReads++;return route.abort('blockedbyclient')}return route.continue()});
  const page=await context.newPage();page.setDefaultTimeout(20000);
  const location=(p,status)=>safeOrigin(page.url())===ORIGIN&&new URL(page.url()).pathname===p&&(status===undefined||new URL(page.url()).searchParams.get('cardSetup')===status);
  const hint='Retour de Stripe. Vérifie la liste de tes cartes enregistrées.',cancel='Ajout de la carte annulé.';
  const login=async f=>{await page.getByLabel('Adresse email',{exact:true}).fill(f.email);await page.getByLabel('Mot de passe',{exact:true}).fill(f.password);await page.getByText('Se connecter',{exact:true}).last().click()};
  const card=f=>page.getByText(new RegExp('••••\\s*'+f.last4)); // Synthetic masked display only.
  const startGuest=async status=>{const before=reads.length;await context.clearCookies();await page.goto(ORIGIN+'/profile/payment?cardSetup='+status,{waitUntil:'domcontentloaded'});check(await waitFor(()=>location('/auth/login',status)&&new URL(page.url()).searchParams.get('intent')==='saved-card-return'),'GUEST_RETURN');check(reads.length===before,'GUEST_RETURN')};
  stage='GUEST_RETURN';await startGuest('success');pass('fresh cookie-loss guest preserved fixed card return intent');
  stage='BROWSER_LOGIN';await login(a);check(await waitFor(()=>location('/profile/payment','success'),25000),'BROWSER_LOGIN');const sid=(await context.cookies(ORIGIN)).find(c=>c.name==='__Host-afroeat_session');check(sid?.httpOnly&&sid.secure&&sid.sameSite==='Lax','BROWSER_LOGIN');
  stage='CARD_LIST';await page.getByText(hint,{exact:true}).waitFor({state:'visible'});await card(a).waitFor({state:'visible'});check(await card(b).count()===0&&reads.every(x=>x===String(a.uid)),'ACCOUNT_ISOLATION');pass('actual client reauth, neutral hint, own deterministic fixture card only');
  stage='ACCOUNT_ISOLATION';const n=reads.length;await startGuest('success');await login(b);check(await waitFor(()=>location('/profile/payment','success'),25000),'BROWSER_LOGIN');await card(b).waitFor({state:'visible'});check(await card(a).count()===0&&reads.slice(n).every(x=>x===String(b.uid))&&reads.length>n,'ACCOUNT_ISOLATION');await page.getByText(hint,{exact:true}).waitFor({state:'visible'});pass('different authenticated client sees only own fixture, no prior success assertion');
  stage='CANCEL_PERSIST';await page.goto(ORIGIN+'/profile/payment?cardSetup=cancel',{waitUntil:'domcontentloaded'});await page.getByText(cancel,{exact:true}).waitFor({state:'visible'});await card(b).waitFor({state:'visible'});const beforeRefresh=reads.length;await page.getByText('Actualiser les cartes',{exact:true}).click();check(await waitFor(()=>reads.length>beforeRefresh),'CANCEL_PERSIST');await card(b).waitFor({state:'visible'});await page.getByText(cancel,{exact:true}).waitFor({state:'visible'});pass('cancel feedback survives list load and refresh');
  stage='CANCEL_DISMISS';await page.getByText('OK',{exact:true}).click();check(await waitFor(async()=>await page.getByText(cancel,{exact:true}).count()===0&&!new URL(page.url()).searchParams.get('cardSetup')),'CANCEL_DISMISS');pass('explicit dismiss removes return hint and query');
  stage='ROLE_ISOLATION';const n2=reads.length;await context.clearCookies();await page.goto(ORIGIN+'/auth/login?role=restaurant',{waitUntil:'domcontentloaded'});await login(partner);check(await waitFor(()=>location('/restaurant/RestaurantDashboard')||location('/auth/pending-approval'),25000),'ROLE_ISOLATION');await page.goto(ORIGIN+'/profile/payment?cardSetup=success',{waitUntil:'domcontentloaded'});check(await waitFor(()=>location('/restaurant/RestaurantDashboard'),20000),'ROLE_ISOLATION');check(reads.length===n2,'ROLE_ISOLATION');pass('partner return redirected before any card reads');
  stage='NO_SETUP';check(setupCalls===0&&externalProviderReads===0,'NO_SETUP');pass('zero setup calls, zero provider-origin browser requests');
 }catch(e){report(stage,e)}
 finally{
  if(browser)await browser.close().catch(()=>{});
  let removed=0;if(User)for(const u of users)try{const d=await User.deleteOne({_id:u.uid,email:u.email,role:u.role});check(d.deletedCount===1&&!(await User.exists({_id:u.uid})),'CLEANUP');removed++}catch(e){report('CLEANUP',e)}
  if(users.length&&removed===users.length)pass('all exact local fixtures removed');
  if(front)await new Promise(r=>front.close(r));if(backend)await new Promise(r=>backend.close(r));if(mongoose)await mongoose.disconnect();
  for(const origin of blocked)console.log('BLOCKED_ORIGIN '+origin);console.log('SETUP_CALL_COUNT '+setupCalls);
 }
}
main().catch(()=>report('UNEXPECTED',{}));
