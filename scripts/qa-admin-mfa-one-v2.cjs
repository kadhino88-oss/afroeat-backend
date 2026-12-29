'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {chromium}=require('playwright'),mongoose=require('mongoose');
const {assertTestApiReady,assertTestMongoUri,assertTestDatabase}=require('../utils/testEnvironmentGuard');
const {hotp,currentStep}=require('../utils/totp');
const User=require('../models/User'),Order=require('../models/Order'),Restaurant=require('../models/Restaurant'),VerificationDocument=require('../models/VerificationDocument'),VerificationFile=require('../models/VerificationFile');
const API='https://afroeat-api-test.vercel.app/api',ORIGIN='https://afroeat-admin-test.vercel.app';
const RECEIPT_NAMESPACE='qa-integrated-5b133435-1800-4b9e-8135-cf15b30b9149';let ORDER;
const dist=path.resolve(process.argv[2],'dist'),gatewayModule=require(path.resolve(process.argv[2],'server/webSessionGateway.cjs'));
const config=gatewayModule.getConfig({AFROEAT_BFF_MODE:'TEST',AFROEAT_BFF_SITE_ORIGIN:ORIGIN},ORIGIN);
assert.equal(config.mode,'TEST');assert.equal(config.base,API);assert.equal(config.admin,true);
const log=s=>console.log('QA-ADMIN '+s);const state={tokens:new Set()};let stage='INIT',closing=false,liveBlocked=0,routeErrors=0;
const getAllowed=new Set(['/users/me','/restaurants/commerce-status','/admin/dashboard','/admin/ops']);
const postAllowed=new Set(['/users/login','/users/login/2fa','/users/logout']);
const bootstrapOnly=new Map([['/admin/2fa/status','GET'],['/admin/2fa/setup','POST'],['/admin/2fa/enable','POST']]);
const approved=(method,p)=>method==='GET'?getAllowed.has(p):method==='POST'&&postAllowed.has(p);
async function api(method,p,body,token){
 assert.ok(approved(method,p)||bootstrapOnly.get(p)===method,'blocked direct API route');
 const r=await fetch(API+p,{method,redirect:'error',signal:AbortSignal.timeout(20000),headers:{Origin:ORIGIN,'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})});
 return {status:r.status,json:await r.json().catch(()=>null)};
}
const gateway=gatewayModule.createGateway({config,fetchUpstream:async(url,opts)=>{
 const u=new URL(url);assert.equal(u.origin,new URL(API).origin);assert.ok(u.pathname.startsWith('/api/'));
 const p=u.pathname.slice(4),method=opts.method||'GET';
 if(!approved(method,p))return Response.json({success:false,code:'QA_BLOCKED_NON_RECIPE'},{status:403});
 const r=await fetch(url,opts);if(['/users/login','/users/login/2fa','/users/logout','/admin/dashboard','/admin/ops','/admin/orders/'+ORDER].includes(p))log('BFF upstream '+(p==='/admin/orders/'+ORDER?'exact-order':p)+' HTTP='+r.status);
 return r;
}});
const mime=p=>({'.html':'text/html; charset=utf-8','.js':'application/javascript','.json':'application/json','.css':'text/css','.png':'image/png','.jpeg':'image/jpeg','.jpg':'image/jpeg','.webp':'image/webp','.svg':'image/svg+xml','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.ico':'image/x-icon'}[path.extname(p)]||'application/octet-stream');
function fileFor(pathname){
 let clean=decodeURIComponent(pathname).replace(/^\/+|\/+$/g,'');
 if(clean.startsWith('assets/node_modules/'))clean=clean.replace(/^assets\/node_modules\//,'assets/vendor/');
 if(clean==='admin/orders-details/'+ORDER)clean='admin/orders-details/__id';
 const candidates=clean?[clean,clean+'.html',clean+'/index.html']:['index.html'];
 for(const c of candidates){const p=path.resolve(dist,c);if(p.startsWith(dist+path.sep)&&fs.existsSync(p)&&fs.statSync(p).isFile())return p;}
 return null;
}
const local=http.createServer(async(req,res)=>{
 try{
  const u=new URL(req.url,ORIGIN);if(u.pathname==='/api/web-session'){
   const route=u.searchParams.get('route');if(!approved(req.method,route)&&!(req.method==='GET'&&route==='/session/csrf')){res.writeHead(403,{'Content-Type':'application/json'});res.end(JSON.stringify({success:false,code:'QA_BLOCKED_NON_RECIPE'}));return;}
   const parts=[];for await(const part of req)parts.push(part);const body=Buffer.concat(parts);
   const result=await gateway(new Request(u.href,{method:req.method,headers:new Headers(req.headers),...(body.length?{body}:{})}));
   for(const [k,v] of result.headers)if(k!=='set-cookie')res.setHeader(k,v);const cookies=result.headers.getSetCookie();if(cookies.length)res.setHeader('set-cookie',cookies);
   res.writeHead(result.status);res.end(Buffer.from(await result.arrayBuffer()));return;
  }
  if(req.method!=='GET'){res.writeHead(403);res.end();return;}
  const p=fileFor(u.pathname);if(!p){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':mime(p),'Cache-Control':'no-store'});fs.createReadStream(p).pipe(res);
 }catch{if(!res.headersSent){res.writeHead(500);res.end()}else res.destroy()}
});
async function guard(){
 stage='PREFLIGHT_HEALTH';assert.equal(process.env.GITHUB_RUN_ATTEMPT,'1');await assertTestApiReady(API,process.env.TEST_HEALTH_DETAILS_TOKEN);log('PASS guard health');stage='PREFLIGHT_FLAGS';
 const ff=await api('GET','/restaurants/commerce-status');assert.equal(ff.status,200);assert.equal(ff.json.marketplaceCommerceEnabled,false);assert.equal(ff.json.marketplaceTestCommerceEnabled,true);
 log('PASS guard commerce flags');stage='PREFLIGHT_CORS';const cors=await fetch(API+'/restaurants/commerce-status',{headers:{Origin:ORIGIN},redirect:'error',signal:AbortSignal.timeout(10000)});assert.equal(cors.status,200);assert.equal(cors.headers.get('access-control-allow-origin'),ORIGIN);
 log('PASS guard exact CORS');stage='PREFLIGHT_SSO';const sso=await fetch(ORIGIN+'/admin',{redirect:'manual',signal:AbortSignal.timeout(10000)});assert.equal(sso.status,302);const u=new URL(sso.headers.get('location'));assert.equal(u.hostname,'vercel.com');assert.equal(u.pathname,'/sso-api');
 log('PASS guard remote SSO');stage='PREFLIGHT_STRIPE';const key=String(process.env.STRIPE_TEST_SECRET_KEY||'');assert.match(key,/^(sk|rk)_test_[A-Za-z0-9]{10,}$/);
 const b=await fetch('https://api.stripe.com/v1/balance',{headers:{Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(10000)});assert.equal(b.status,200);assert.equal((await b.json()).livemode,false);
 log('PASS guard Stripe TEST');stage='PREFLIGHT_MONGO';const uri=String(process.env.TEST_MONGO_URI||'');assertTestMongoUri(uri);await mongoose.connect(uri,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});assertTestDatabase(mongoose.connection.name);assertTestDatabase(mongoose.connection.db.databaseName);
 log('PASS guard Mongo TEST');stage='PREFLIGHT_COUNT_FILES';assert.equal(await VerificationFile.countDocuments({}),0);log('PASS guard encrypted file count zero');stage='PREFLIGHT_COUNT_METADATA';assert.equal(await VerificationDocument.countDocuments({}),0);log('PASS guard verification metadata count zero');stage='PREFLIGHT_COUNT_MFA_ENABLED';assert.equal(await User.countDocuments({'twoFactor.enabled':true}),0);log('PASS guard MFA enabled count zero');stage='PREFLIGHT_COUNT_MFA_SECRET';assert.equal(await User.countDocuments({'twoFactor.secret':{$exists:true,$ne:null}}),0);log('PASS guard MFA secret count zero');stage='PREFLIGHT_COUNT_MFA_PENDING';assert.equal(await User.countDocuments({'twoFactor.pendingSecret':{$exists:true,$ne:null}}),0);log('PASS guard pending MFA count zero');
 log('PASS guard encrypted counts zero');stage='PREFLIGHT_ORDER_NAMESPACE';const orders=await Order.find({notes:RECEIPT_NAMESPACE,status:'Livrée',paymentStatus:'Remboursé'}).select('_id user').limit(2).lean();assert.equal(orders.length,1);log('PASS guard exact unique terminal/refunded order namespace');const order=orders[0];stage='PREFLIGHT_ORDER_ANON';assert.equal(await User.countDocuments({_id:order.user,email:'deleted-'+String(order.user)+'@deleted.afroeat.invalid',accountStatus:'deleted'}),1);ORDER=String(order._id);assert.match(ORDER,/^[a-f0-9]{24}$/);getAllowed.add('/admin/orders/'+ORDER);log('PASS exact previously reconciled namespace, terminal order, anonymized fixture');stage='PREFLIGHT_EXPORT';
 assert.ok(fs.existsSync(path.join(dist,'index.html')));
 log('PASS strict TEST Mongo/Stripe/commerce, owned admin CORS, remote SSO protected, no encrypted existing records, exact synthetic refunded order');
}
async function revoke(token){
 const r=await api('POST','/users/logout',{},token);assert.equal(r.status,204);
 assert.equal((await api('GET','/users/me',null,token)).status,401);
 state.tokens.delete(token);
}
function wait(ms){return new Promise(r=>setTimeout(r,ms))}
async function enroll(){
 assert.match(String(process.env.GITHUB_RUN_ID||''),/^\d+$/);state.email='qa-admin-'+process.env.GITHUB_RUN_ID+'@example.invalid';state.name='Admin temporaire QA MFA '+process.env.GITHUB_RUN_ID;
 assert.equal(await User.countDocuments({email:state.email}),0);state.password='Qa!A1'+crypto.randomBytes(24).toString('hex');
 const created=await User.create({email:state.email,name:state.name,password:state.password,role:'admin',accountStatus:'active',phone:'',address:'',isIdentityVerified:false,isWorkAuthorized:false});
 state.id=created._id;state.createdAt=created.createdAt;assert.ok(state.id&&state.createdAt);log('PASS single new synthetic admin fixture');
 const bootstrap=await api('POST','/users/login',{email:state.email,password:state.password,role:'admin'});
 assert.equal(bootstrap.status,200);assert.equal(bootstrap.json.user?._id,String(state.id));assert.ok(bootstrap.json.token);state.tokens.add(bootstrap.json.token);assert.equal(bootstrap.json.mustEnableTwoFactor,true);
 const token=bootstrap.json.token;const preDashboard=await api('GET','/admin/dashboard',null,token);assert.equal(preDashboard.status,403);assert.equal(preDashboard.json.code,'ADMIN_2FA_REQUIRED');
 const status=await api('GET','/admin/2fa/status',null,token);assert.equal(status.status,200);assert.equal(status.json.available,true);assert.equal(status.json.enabled,false);
 const setup=await api('POST','/admin/2fa/setup',{},token);assert.equal(setup.status,200);assert.ok(typeof setup.json.secret==='string'&&setup.json.secret.length>=20);state.totp=setup.json.secret;
 if(Date.now()%30000>26000)await wait(4500);const step=currentStep();
 const enable=await api('POST','/admin/2fa/enable',{code:hotp(state.totp,step)},token);assert.equal(enable.status,200);assert.equal(enable.json.success,true);
 assert.equal((await api('GET','/admin/2fa/status',null,token)).json.enabled,true);
 await revoke(token);state.enrollStep=step;log('PASS official MFA enrollment, dashboard denied before MFA, bootstrap token revoked with HTTP204 and HTTP401 replay');
}
async function browserUI(){
 await new Promise((ok,fail)=>local.listen(0,'127.0.0.1',ok).once('error',fail));const browser=await chromium.launch({headless:true});const ctx=await browser.newContext({locale:'en-US',viewport:{width:1360,height:850},serviceWorkers:'block'});const page=await ctx.newPage();
 const outcomes=new Map();let dialog=false;
 page.on('dialog',async d=>{dialog=true;await d.dismiss().catch(()=>{})});
 page.on('response',r=>{try{const u=new URL(r.url());if(u.origin===ORIGIN&&u.pathname==='/api/web-session'){const p=u.searchParams.get('route');if(p)outcomes.set(p,r.status())}}catch{}});
 await ctx.route('**/*',async route=>{try{
  const req=route.request(),u=new URL(req.url());
  if(u.protocol==='data:'||u.protocol==='blob:')return await route.continue();
  if(u.origin===ORIGIN){const url='http://127.0.0.1:'+local.address().port+u.pathname+u.search;const response=await route.fetch({url,headers:await req.allHeaders(),maxRedirects:0});return await route.fulfill({response})}
  if(['https://afroeat-app.vercel.app','https://afroeat-admin.vercel.app','https://afroeat-api-staging.vercel.app'].includes(u.origin))liveBlocked++;
  await route.abort();
 }catch(e){if(!closing&&!/aborted|aborterror|disposed|target closed|navigation interrupted|context closed/i.test(String(e?.message||'')))routeErrors++;await route.abort().catch(()=>{})}});
 try{
  stage='UI_PASSWORD';await page.goto(ORIGIN+'/admin',{waitUntil:'domcontentloaded'});await page.waitForURL(u=>u.origin===ORIGIN&&u.pathname==='/auth/login',{timeout:30000});
  await page.getByText('MODE TEST · Aucun paiement réel / No real payment').first().waitFor({timeout:30000});
  await page.getByPlaceholder('nom@email.com').fill(state.email);await page.locator('input[type=password]').fill(state.password);await page.locator('input[type=password]').press('Enter');
  await page.waitForURL(u=>u.origin===ORIGIN&&u.pathname==='/auth/two-factor',{timeout:30000});
  const pre=await ctx.cookies();assert.ok(!pre.some(c=>c.name==='__Host-afroeat_session'));assert.ok(pre.some(c=>c.name==='__Host-afroeat_challenge'&&c.secure&&c.httpOnly));assert.equal(outcomes.get('/users/login'),200);
  log('PASS UI password only -> MFA challenge HTTP200, secure HttpOnly challenge cookie, no admin session');
  stage='UI_TOTP';while(currentStep()<=state.enrollStep)await wait(500);if(Date.now()%30000>25000)await wait(6000);
  await page.getByPlaceholder('123456').fill(hotp(state.totp,currentStep()));await page.getByPlaceholder('123456').press('Enter');
  await page.waitForURL(u=>u.origin===ORIGIN&&u.pathname.replace(/\/$/,'')==='/admin',{timeout:40000});
  const cookies=await ctx.cookies(),session=cookies.find(c=>c.name==='__Host-afroeat_session');assert.ok(session&&session.secure&&session.httpOnly);state.tokens.add(session.value);assert.ok(!cookies.some(c=>c.name==='__Host-afroeat_challenge'));assert.equal(outcomes.get('/users/login/2fa'),200);assert.equal(dialog,false);
  log('PASS actual MFA code accepted via UI, admin session after challenge only');
  stage='UI_DASHBOARD';await page.goto(ORIGIN+'/admin/AdminDashboard',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.body&&document.body.innerText.length>200,{timeout:30000});
  let deadline=Date.now()+30000;while((outcomes.get('/admin/dashboard')!==200||outcomes.get('/admin/ops')!==200)&&Date.now()<deadline)await wait(200);
  assert.equal(outcomes.get('/admin/dashboard'),200);assert.equal(outcomes.get('/admin/ops'),200);assert.equal(new URL(page.url()).origin,ORIGIN);log('PASS exact current admin dashboard aggregate API HTTP200');
  stage='UI_ORDER';await page.goto(ORIGIN+'/admin/orders-details/'+ORDER,{waitUntil:'domcontentloaded'});
  await page.getByText(new RegExp(ORDER.slice(-6),'i')).first().waitFor({timeout:30000});assert.equal(outcomes.get('/admin/orders/'+ORDER),200);log('PASS actual read-only synthetic delivered/refunded order displayed');
  stage='UI_LOGOUT';const logout=page.getByRole('button',{name:/^(Log out|Sign out|Déconnexion)$/i}).first();await logout.waitFor({timeout:30000});await logout.click();
  deadline=Date.now()+30000;while((outcomes.get('/users/logout')!==204||(await ctx.cookies()).some(c=>c.name==='__Host-afroeat_session'))&&Date.now()<deadline)await wait(200);
  assert.equal(outcomes.get('/users/logout'),204);assert.ok(!(await ctx.cookies()).some(c=>c.name==='__Host-afroeat_session'));assert.equal((await api('GET','/users/me',null,session.value)).status,401);state.tokens.delete(session.value);assert.equal(dialog,false);assert.equal(liveBlocked,0);assert.equal(routeErrors,0);
  log('PASS browser logout HTTP204, cookie cleared, exact token replay HTTP401, zero LIVE and no unexpected route error');
 }finally{for(const c of await ctx.cookies().catch(()=>[]))if(c.name==='__Host-afroeat_session')state.tokens.add(c.value);closing=true;await page.close().catch(()=>{});await ctx.unrouteAll({behavior:'ignoreErrors'}).catch(()=>{});await ctx.close().catch(()=>{});await browser.close().catch(()=>{});await new Promise(ok=>local.close(ok))}
}
async function cleanup(){
 if(!state.id)return;
 await assertTestApiReady(API,process.env.TEST_HEALTH_DETAILS_TOKEN);assertTestDatabase(mongoose.connection.name);assertTestDatabase(mongoose.connection.db.databaseName);
 const filter={_id:state.id,email:state.email,name:state.name,role:'admin',createdAt:state.createdAt};const owned=await User.findOne(filter).select('_id stripeCustomerId stripeConnectAccountId').lean();assert.ok(owned);
 for(const token of [...state.tokens]){try{await revoke(token)}catch{log('CLEANUP exact token revoke unconfirmed; fixture will be removed')}}
 const deps=await Promise.all([Order.countDocuments({$or:[{user:state.id},{deliveryPerson:state.id}]}),Restaurant.countDocuments({owner:state.id}),VerificationDocument.countDocuments({user:state.id})]);
 if(owned.stripeCustomerId||owned.stripeConnectAccountId||deps.some(n=>n!==0)){await User.updateOne(filter,{$set:{accountStatus:'suspended'}});throw Error('DEPENDENCY_STOP')}
 const deleted=await User.deleteOne(filter);assert.equal(deleted.deletedCount,1);assert.equal(await User.countDocuments({_id:state.id}),0);
 assert.equal(await VerificationFile.countDocuments({}),0);assert.equal(await VerificationDocument.countDocuments({}),0);assert.equal(await User.countDocuments({'twoFactor.enabled':true}),0);assert.equal(await User.countDocuments({'twoFactor.secret':{$exists:true,$ne:null}}),0);assert.equal(await User.countDocuments({'twoFactor.pendingSecret':{$exists:true,$ne:null}}),0);
 log('PASS own exact fixture removed atomically; no residual MFA state, no verification file or dependency');
}
(async()=>{try{stage='PREFLIGHT';await guard();stage='ENROLL';await enroll();await browserUI();log('PASS ADMIN_CURRENT_SOURCE_MFA_UI_COMPLETE')}catch{log('STOP '+stage+' (sanitized; no retry)');process.exitCode=1}
 finally{try{await cleanup()}catch{log('STOP CLEANUP_NOT_CONFIRMED; keep encryption key and investigate');process.exitCode=1}state.password='';state.totp='';state.tokens.clear();await mongoose.disconnect().catch(()=>{})}})();
