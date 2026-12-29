'use strict';
// Actual current frontend source, exported in CI and served in a local isolated browser only.
// No deployment, no protected Vercel bypass. Virtual TEST origin has no Vercel deployment and QA CORS allows it.
// Admin is checked on existing older canonical QA frontend only because current admin TEST origin is not allowed by CORS.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {chromium}=require('playwright');
const {assertTestApiReady,assertTestMongoUri,assertTestDatabase}=require('../utils/testEnvironmentGuard');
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
 const result=await fetch(url,options); if(route==='/users/logout')log('LOGOUT_UPSTREAM_HTTP='+result.status);return result;
}});
const mime=p=>({'.html':'text/html; charset=utf-8','.js':'application/javascript','.json':'application/json','.css':'text/css','.png':'image/png','.jpeg':'image/jpeg','.jpg':'image/jpeg','.webp':'image/webp','.svg':'image/svg+xml','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.ico':'image/x-icon'}[path.extname(p)]||'application/octet-stream');
function fileFor(pathname){
 let clean=decodeURIComponent(pathname).replace(/^\/+|\/+$/g,'');
 if(clean.startsWith('assets/node_modules/'))clean=clean.replace(/^assets\/node_modules\//,'assets/vendor/');
 if(/^restaurant\/[a-f0-9]{24}$/i.test(clean))clean='restaurant/__id';
 if(/^restaurant\/restaurant-orders-details\/[a-f0-9]{24}$/i.test(clean))clean='restaurant/restaurant-orders-details/__id';
 if(/^livraison\/[a-f0-9]{24}$/i.test(clean))clean='livraison/__id';
 if(/^place\/[A-Za-z0-9_-]+$/.test(clean))clean='place/__id';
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
   const result=await gateway(new Request(requestUrl.href,{method:req.method,headers,...(body.length?{body}:{})})); if(route==='/users/logout')log('LOGOUT_BFF_HTTP='+result.status);
   for(const [k,v] of result.headers)if(k!=='set-cookie')res.setHeader(k,v);
   const cookies=result.headers.getSetCookie();if(cookies.length)res.setHeader('set-cookie',cookies);
   res.writeHead(result.status);res.end(Buffer.from(await result.arrayBuffer()));return;
  }
  if(req.method!=='GET'){res.writeHead(403);res.end();return;}
  const p=fileFor(requestUrl.pathname);if(!p){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':mime(p),'Cache-Control':'no-store'});fs.createReadStream(p).pipe(res);
 }catch{if(!res.headersSent){res.writeHead(500);res.end();}else res.destroy();}
});
const joinText=/^(Is this your business\?|C’est votre commerce \?|Ist das dein Geschäft\?|¿Es tu comercio\?|È la tua attività\?|这是你的商家吗？)$/i;
const rolePath={client:/^\/(?:explore|\(tabs\)(?:\/explore)?)?\/?$/,restaurant:/^\/restaurant\/RestaurantDashboard\/?$/i,livreur:/^\/livraison\/?$/,admin:/^\/admin\/?$/};
async function browserContext(browser,role){
 const ctx=await browser.newContext({locale:'en-US',viewport:{width:1360,height:850},serviceWorkers:'block'});
 const isOld=role==='admin',origin=isOld?QA_WEB:LOCAL_ORIGIN;
 let liveBlocked=0,routeErrors=0,routeAbort=0,closing=false;
 await ctx.route('**/*',async route=>{try{
  const req=route.request(),u=new URL(req.url());
  if(u.protocol==='data:'||u.protocol==='blob:')return await route.continue();
  // Current exact source is served locally under an isolated test-only virtual origin. Never fetch that hostname.
  if(!isOld&&u.origin===origin){
   const target='http://127.0.0.1:'+local.address().port+u.pathname+u.search;
   const response=await route.fetch({url:target,headers:await req.allHeaders(),maxRedirects:0});
   return await route.fulfill({response});
  }
  if(isOld&&(u.origin===QA_WEB||u.origin===new URL(API).origin)){
   const q=u.pathname.replace(/^\/api/,'');
   if(req.method()!=='GET'&&req.method()!=='HEAD'&&!allowedAuth.has(q))return await route.abort();
   return await route.continue();
  }
  if(['https://afroeat-app.vercel.app','https://afroeat-admin.vercel.app','https://afroeat-api-staging.vercel.app'].includes(u.origin))liveBlocked++;
  return await route.abort();
 }catch(e){if(!closing){ const abort=/aborted|aborterror|disposed|target closed|navigation interrupted|context closed/i.test(String(e?.message||'')); if(abort)routeAbort++;else routeErrors++; }await route.abort().catch(()=>{});}});
 return {ctx,origin,liveBlocked:()=>liveBlocked,routeErrors:()=>routeErrors,routeAbort:()=>routeAbort,markClosing:()=>{closing=true}};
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
 const b=await browserContext(browser,role), page=await b.ctx.newPage();let warning=false,otherAlert=false;const logoutResponses=[]; const network={abort:0,other:0};
 page.on('dialog',async d=>{if(/révocation serveur|revocation/i.test(d.message()))warning=true;else otherAlert=true;await d.dismiss().catch(()=>{});});
 page.on('response',response=>{try{const u=new URL(response.url());if(u.origin===b.origin&&u.pathname==='/api/web-session'&&u.searchParams.get('route')==='/users/logout')logoutResponses.push(response.status());}catch{}});
 page.on('requestfailed',request=>{const reason=String(request.failure()?.errorText||'');if(/ABORTED|ERR_ABORT|CANCELLED/i.test(reason))network.abort++;else network.other++;});
 const check=(name,ok)=>{log(role+' '+name+' '+(ok?'PASS':'FAIL'));return ok;};let success=true;
 try{
  await login(page,b.origin,role,email,pw);success=check('LOGIN_INITIAL_ROLE',rolePath[role].test(new URL(page.url()).pathname))&&success;
  success=check('COOKIE_INITIAL_HTTPONLY', (await b.ctx.cookies()).some(c=>c.name==='__Host-afroeat_session'&&c.secure&&c.httpOnly))&&success;
  const control=page.getByRole('button',{name:/^(Log out|Sign out|Déconnexion)$/i}).first();
  await control.waitFor({timeout:30000});await control.click();
  let deadline=Date.now()+30000;
  while(!logoutResponses.length&&Date.now()<deadline)await new Promise(r=>setTimeout(r,100));
  log(role+' LOGOUT_BROWSER_HTTP='+ (logoutResponses.length?logoutResponses.join(','):'NONE'));
  const httpOK=logoutResponses.length===1&&logoutResponses[0]===204;
  success=check('LOGOUT_HTTP_204',httpOK)&&success;
  let cookiePresent=true;deadline=Date.now()+30000;
  while(cookiePresent&&Date.now()<deadline){cookiePresent=(await b.ctx.cookies()).some(c=>c.name==='__Host-afroeat_session');if(cookiePresent)await new Promise(r=>setTimeout(r,100));}
  success=check('LOGOUT_COOKIE_REMOVED',!cookiePresent)&&success;
  success=check('LOGOUT_NO_REVOCATION_WARNING',!warning)&&success;
  success=check('LOGOUT_NO_OTHER_DIALOG',!otherAlert)&&success;
  if(!cookiePresent){await login(page,b.origin,role,email,pw);success=check('RELOGIN_ORIGIN_AND_ROLE',new URL(page.url()).origin===b.origin&&rolePath[role].test(new URL(page.url()).pathname))&&success;success=check('RELOGIN_COOKIE_HTTPONLY',(await b.ctx.cookies()).some(c=>c.name==='__Host-afroeat_session'&&c.secure&&c.httpOnly))&&success;}
  else success=check('RELOGIN_BLOCKED_UNCLEARED_SESSION',false)&&success;
  log(role+' ROUTE_NAV_ABORT='+b.routeAbort()+' ROUTE_OTHER='+b.routeErrors()+' REQUEST_NAV_ABORT='+network.abort+' REQUEST_OTHER='+network.other+' LIVE_BLOCKED='+b.liveBlocked());
  success=check('NO_LIVE_REQUESTS',b.liveBlocked()===0)&&success;
  success=check('NO_ROUTE_UNEXPECTED_ERRORS',b.routeErrors()===0)&&success;
 }catch(e){log(role+' STOP '+(e?.code==='ERR_ASSERTION'?'ASSERTION':'UI_TIMEOUT_OR_ERROR'));success=false;}
 finally{b.markClosing();await page.close().catch(()=>{});await b.ctx.unrouteAll({behavior:'ignoreErrors'}).catch(()=>{});await b.ctx.close().catch(()=>{});}
 outcomes.push({role,ok:success});
}
async function main(){
 assert.ok(password&&healthToken);await assertTestApiReady(API,healthToken);
 const flags=await api('GET','/restaurants/commerce-status');assert.equal(flags.status,200);assert.equal(flags.json.marketplaceCommerceEnabled,false);assert.equal(flags.json.marketplaceTestCommerceEnabled,true);
 const cors=await fetch(API+'/restaurants/commerce-status',{headers:{Origin:LOCAL_ORIGIN},redirect:'error'});assert.equal(cors.status,200);assert.equal(cors.headers.get('access-control-allow-origin'),LOCAL_ORIGIN);
 assert.ok(fs.existsSync(path.join(dist,'index.html')));log('PASS exact source export and isolated QA guard');
 await new Promise((resolve,reject)=>local.listen(0,'127.0.0.1',resolve).once('error',reject));
 const browser=await chromium.launch({headless:true});
 try{await inspectRole(browser,'restaurant','restaurant-test@afroeat.test',password);await inspectRole(browser,'livreur','livreur-test@afroeat.test',password);}
 finally{await browser.close();await new Promise(resolve=>local.close(resolve));}
}
(async()=>{try{await main()}catch(e){log('STOP preflight '+(e?.code==='ERR_ASSERTION'?'ASSERTION':'ERROR'));process.exitCode=1;}
 finally{log('RESULT roles passed='+outcomes.filter(x=>x.ok).length+'/'+outcomes.length);if(outcomes.length!==2||outcomes.some(x=>!x.ok))process.exitCode=1;}})();
