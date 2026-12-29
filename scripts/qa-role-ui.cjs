'use strict';
// Actual current frontend source, exported in CI and served in a local isolated browser only.
// No deployment, no protected Vercel bypass. Virtual TEST origin has no Vercel deployment and QA CORS allows it.
// Admin is checked on existing older canonical QA frontend only because current admin TEST origin is not allowed by CORS.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {chromium}=require('playwright'),{assertTestApiReady}=require('../utils/testEnvironmentGuard');
const API='https://afroeat-api-test.vercel.app/api', QA_WEB='https://afroeat-app-test.vercel.app';
const LOCAL_ORIGIN='https://afroeat-app-roleqa-bk-entreprise.vercel.app';
const root=path.resolve(process.argv[2]),dist=path.join(root,'dist');
const gatewayModule=require(path.join(root,'server/webSessionGateway.cjs'));
const gatewayConfig=gatewayModule.getConfig({AFROEAT_BFF_MODE:'TEST',AFROEAT_BFF_SITE_ORIGIN:LOCAL_ORIGIN},LOCAL_ORIGIN);
assert.equal(gatewayConfig.mode,'TEST');assert.equal(gatewayConfig.base,API);
const password=process.env.TEST_OWNER_PASSWORD,healthToken=process.env.TEST_HEALTH_DETAILS_TOKEN;
const state={},outcomes=[];
const log=s=>console.log('QA-UX '+s);
async function api(method,route,body,token){
 const r=await fetch(API+route,{method,redirect:'error',signal:AbortSignal.timeout(20000),headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})});
 return {status:r.status,json:await r.json().catch(()=>null)};
}
const allowedAuth=new Set(['/users/login','/users/logout','/users/login/2fa']);
const gateway=gatewayModule.createGateway({config:gatewayConfig,fetchUpstream:async(url,options)=>{
 const target=new URL(url);assert.equal(target.origin,new URL(API).origin);assert.ok(target.pathname.startsWith('/api/'));
 const method=options.method||'GET',route=target.pathname.slice(4);
 if(method!=='GET'&&!allowedAuth.has(route))return Response.json({success:false,code:'QA_NO_MUTATION'},{status:403});
 return fetch(url,options);
}});
const mime=p=>({'.html':'text/html; charset=utf-8','.js':'application/javascript','.json':'application/json','.css':'text/css','.png':'image/png','.jpeg':'image/jpeg','.jpg':'image/jpeg','.webp':'image/webp','.svg':'image/svg+xml','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.ico':'image/x-icon'}[path.extname(p)]||'application/octet-stream');
function fileFor(pathname){
 let clean=decodeURIComponent(pathname).replace(/^\/+|\/+$/g,'');
 if(clean.startsWith('assets/node_modules/'))clean=clean.replace(/^assets\/node_modules\//,'assets/vendor/');
 if(/^restaurant\/[a-f0-9]{24}$/i.test(clean))clean='restaurant/__id';
 if(/^restaurant\/restaurant-orders-details\/[a-f0-9]{24}$/i.test(clean))clean='restaurant/restaurant-orders-details/__id';
 if(/^livraison\/[a-f0-9]{24}$/i.test(clean))clean='livraison/__id';
 const candidates=clean?[clean,clean+'.html',clean+'/index.html']:['index.html'];
 for(const c of candidates){const p=path.resolve(dist,c);if(p.startsWith(dist+path.sep)&&fs.existsSync(p)&&fs.statSync(p).isFile())return p}
 return null;
}
const local=http.createServer(async(req,res)=>{
 try{
  const requestUrl=new URL(req.url,LOCAL_ORIGIN);
  if(requestUrl.pathname==='/api/web-session'){
   const route=requestUrl.searchParams.get('route');
   if(req.method!=='GET'&&!allowedAuth.has(route)){res.writeHead(403,{'Content-Type':'application/json'});res.end(JSON.stringify({success:false,code:'QA_NO_MUTATION'}));return;}
   const parts=[];for await(const part of req)parts.push(part);
   const body=Buffer.concat(parts),headers=new Headers(req.headers);
   const result=await gateway(new Request(requestUrl.href,{method:req.method,headers,...(body.length?{body}:{})}));
   for(const [k,v] of result.headers)if(k!=='set-cookie')res.setHeader(k,v);
   const cookies=result.headers.getSetCookie();if(cookies.length)res.setHeader('set-cookie',cookies);
   res.writeHead(result.status);res.end(Buffer.from(await result.arrayBuffer()));return;
  }
  if(req.method!=='GET'){res.writeHead(403);res.end();return;}
  const p=fileFor(requestUrl.pathname);if(!p){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':mime(p),'Cache-Control':'no-store'});fs.createReadStream(p).pipe(res);
 }catch{res.writeHead(500);res.end();}
});
const rolePath={client:/^\/(?:explore|\(tabs\)(?:\/explore)?)?\/?$/,restaurant:/^\/restaurant\/RestaurantDashboard\/?$/i,livreur:/^\/livraison\/?$/,admin:/^\/admin\/?$/};
async function browserContext(browser,role){
 const ctx=await browser.newContext({locale:'en-US',viewport:{width:1360,height:850},serviceWorkers:'block'});
 const isOld=role==='admin',origin=isOld?QA_WEB:LOCAL_ORIGIN;
 let liveBlocked=0;
 await ctx.route('**/*',async route=>{
  const req=route.request(),u=new URL(req.url());
  if(u.protocol==='data:'||u.protocol==='blob:')return route.continue();
  // Current exact source is served locally under an isolated test-only virtual origin. Never fetch that hostname.
  if(!isOld&&u.origin===origin){
   const target='http://127.0.0.1:'+local.address().port+u.pathname+u.search;
   const response=await route.fetch({url:target,headers:await req.allHeaders(),maxRedirects:0});
   return route.fulfill({response});
  }
  if(isOld&&(u.origin===QA_WEB||u.origin===new URL(API).origin)){
   const q=u.pathname.replace(/^\/api/,'');
   if(req.method()!=='GET'&&req.method()!=='HEAD'&&!allowedAuth.has(q))return route.abort();
   return route.continue();
  }
  if(['https://afroeat-app.vercel.app','https://afroeat-admin.vercel.app','https://afroeat-api-staging.vercel.app'].includes(u.origin))liveBlocked++;
  return route.abort();
 });
 return {ctx,origin,liveBlocked:()=>liveBlocked};
}
async function login(page,origin,role,email,password){
 await page.goto(origin+'/auth/login?role='+role,{waitUntil:'domcontentloaded'});
 await page.getByText('MODE TEST · Aucun paiement réel / No real payment').first().waitFor({timeout:30000});
 assert.equal(new URL(page.url()).origin,origin);
 await page.getByPlaceholder('nom@email.com').fill(email);
 await page.locator('input[type=password]').fill(password);
 await page.locator('input[type=password]').press('Enter');
 await page.waitForURL(url=>url.origin===origin&&rolePath[role].test(url.pathname),{timeout:40000});
}
async function inspectRole(browser,role,email,pw){
 const b=await browserContext(browser,role);const page=await b.ctx.newPage();let alertCount=0;
 page.on('dialog',async d=>{alertCount++;await d.dismiss()});
 let step='LOGIN';
 try{
  await login(page,b.origin,role,email,pw);
  assert.equal(b.liveBlocked(),0,'unexpected LIVE redirect blocked');
  if(role!=='admin'){
   const cookies=await b.ctx.cookies();const session=cookies.find(c=>c.name==='__Host-afroeat_session');
   assert.ok(session&&session.secure&&session.httpOnly,'current BFF cookie guard');
  }
  log('PASS '+role+' LOGIN '+(role==='admin'?'older canonical QA frontend':'exact current frontend local + real QA API'));
  step='DASHBOARD_ROLE';
  if(role==='client'){
   // Client can browse own profile and an actual QA restaurant catalogue, never see acquisition prompt.
   await page.goto(b.origin+'/profile',{waitUntil:'domcontentloaded'});
   await page.getByText(email,{exact:true}).first().waitFor({timeout:30000});
   assert.equal(await page.getByText('Is this your business?',{exact:true}).count(),0);
   await page.goto(b.origin+'/restaurant/'+state.restaurantId,{waitUntil:'domcontentloaded'});
   await page.getByText('Menu',{exact:true}).first().waitFor({timeout:30000});
   assert.equal(await page.getByText('Is this your business?',{exact:true}).count(),0);
   log('PASS client own profile and catalogue acquisition prompt absent');
   await page.goto(b.origin+'/restaurant/RestaurantDashboard',{waitUntil:'domcontentloaded'});
   await page.waitForURL(u=>u.origin===b.origin&&rolePath.client.test(u.pathname),{timeout:30000});
   await page.goto(b.origin+'/livraison',{waitUntil:'domcontentloaded'});
   await page.waitForURL(u=>u.origin===b.origin&&rolePath.client.test(u.pathname),{timeout:30000});
   log('PASS client direct restaurant/courier dashboards redirected');
  }else if(role==='restaurant'){
   await page.goto(b.origin+'/livraison',{waitUntil:'domcontentloaded'});
   await page.waitForURL(u=>u.origin===b.origin&&rolePath.restaurant.test(u.pathname),{timeout:30000});
   log('PASS restaurant direct courier dashboard redirected');
  }else if(role==='livreur'){
   await page.goto(b.origin+'/restaurant/RestaurantDashboard',{waitUntil:'domcontentloaded'});
   await page.waitForURL(u=>u.origin===b.origin&&rolePath.livreur.test(u.pathname),{timeout:30000});
   log('PASS courier direct restaurant dashboard redirected');
  }else{
   // Older actual QA source: only read previously proved synthetic order, never modify it.
   await page.goto(b.origin+'/admin/orders-details/6b316b227ad8e52a8c3835ed',{waitUntil:'domcontentloaded'});
   await page.getByText(/3835ED/i).first().waitFor({timeout:30000});
   log('PASS admin older QA source reads exact existing synthetic order');
  }
  step='LOGOUT';
  const logout=page.getByRole('button',{name:/^(Log out|Sign out|Déconnexion)$/i}).first();
  await logout.waitFor({timeout:30000});await logout.click();
  await page.waitForURL(u=>u.origin===b.origin&&(!rolePath[role].test(u.pathname)||role==='client'),{timeout:30000}).catch(()=>{});
  if(role!=='admin'){const session=(await b.ctx.cookies()).find(c=>c.name==='__Host-afroeat_session');assert.ok(!session,'session cookie did not clear');}
  await login(page,b.origin,role,email,pw);
  assert.equal(b.liveBlocked(),0,'unexpected LIVE redirect blocked');assert.equal(alertCount,0);
  log('PASS '+role+' logout/relogin');
  outcomes.push({role,ok:true});
 }catch(e){log('STOP '+role+' '+step+' ('+(e?.code==='ERR_ASSERTION'?'ASSERTION':'UI_TIMEOUT_OR_ERROR')+'); LIVE_BLOCKED='+b.liveBlocked());outcomes.push({role,ok:false});}
 finally{await b.ctx.close();}
}
async function main(){
 assert.ok(password&&healthToken);await assertTestApiReady(API,healthToken);
 const flags=await api('GET','/restaurants/commerce-status');assert.equal(flags.status,200);assert.equal(flags.json.marketplaceCommerceEnabled,false);assert.equal(flags.json.marketplaceTestCommerceEnabled,true);
 const cors=await fetch(API+'/restaurants/commerce-status',{headers:{Origin:LOCAL_ORIGIN},redirect:'error'});assert.equal(cors.status,200);assert.equal(cors.headers.get('access-control-allow-origin'),LOCAL_ORIGIN);
 const menu=await api('GET','/menu');assert.equal(menu.status,200);const y=menu.json.menuItems.filter(x=>x.name==='Poulet yassa (TEST)');assert.equal(y.length,1);
 state.restaurantId=String(y[0].restaurant?._id||y[0].restaurant);assert.match(state.restaurantId,/^[a-f0-9]{24}$/);
 assert.ok(fs.existsSync(path.join(dist,'index.html')));log('PASS exact source export, real QA API guard and allowed virtual test origin; no real Vercel host accessed by local browser');
 state.email='qa-ux-'+crypto.randomUUID()+'@example.invalid';state.password='Qa!A1'+crypto.randomBytes(16).toString('hex');
 const created=await api('POST','/users/register',{name:'Client fictif QA UX',email:state.email,password:state.password,role:'client',phone:'0000000000',address:'Adresse fictive QA',country:'Suisse'});
 assert.equal(created.status,201);assert.ok(created.json.token&&created.json.user?.role==='client'&&created.json.user.email===state.email);state.clientCreated=true;
 await new Promise((resolve,reject)=>local.listen(0,'127.0.0.1',resolve).once('error',reject));
 const browser=await chromium.launch({headless:true});
 try{
  await inspectRole(browser,'client',state.email,state.password);
  await inspectRole(browser,'restaurant','restaurant-test@afroeat.test',password);
  await inspectRole(browser,'livreur','livreur-test@afroeat.test',password);
  await inspectRole(browser,'admin','admin-test@afroeat.test',password);
 }finally{await browser.close();await new Promise(resolve=>local.close(resolve));}
}
(async()=>{
 try{await main()}catch(e){log('STOP preflight or setup ('+(e?.code==='ERR_ASSERTION'?'ASSERTION':'ERROR')+')');process.exitCode=1;}
 finally{
  if(state.clientCreated){
   try{await assertTestApiReady(API,healthToken);
    const login=await api('POST','/users/login',{email:state.email,password:state.password,role:'client'});
    assert.equal(login.status,200);assert.ok(login.json.token&&login.json.user.email===state.email&&login.json.user.role==='client');
    const deleted=await api('DELETE','/users/me/account',{password:state.password,confirmation:true},login.json.token);
    assert.equal(deleted.status,200);assert.equal(deleted.json.success,true);log('PASS exact new fixture client anonymized; no orders/payments created');
   }catch{log('STOP exact cleanup unconfirmed; no retry');process.exitCode=1;}
  }
  log('RESULT roles passed='+outcomes.filter(x=>x.ok).length+'/'+outcomes.length);
  if(outcomes.length!==4||outcomes.some(x=>!x.ok))process.exitCode=1;
 }
})();
