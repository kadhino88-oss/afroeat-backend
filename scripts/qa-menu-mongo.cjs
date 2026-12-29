'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
const express=require('express'),mongoose=require('mongoose'),jwt=require('jsonwebtoken'),hpp=require('hpp'),mongoSanitize=require('express-mongo-sanitize');
const User=require('../models/User'),Restaurant=require('../models/Restaurant'),MenuItem=require('../models/MenuItem');
const {sessionRevocations,COLLECTION,TTL,exactIndexes}=require('../utils/sessionRevocations');
const APP='https://afroeat-app-menu-ci.vercel.app',ADMIN='https://afroeat-admin-menu-ci.vercel.app';
const TEST_API='https://afroeat-api-test.vercel.app/api';
const log=(label,detail)=>console.log('QA-MENU '+label+' '+detail);
const servers=[];let dbName,stage='GUARD';
const ids={},tokens={};
const set=new Set(['fixture','before','stage1','final','bff-before','bff-final','order-deploy']);
const sort=v=>[...v].sort();
async function seed(){
 stage='fixture-users';const secret=crypto.randomBytes(48).toString('hex');process.env.JWT_SECRET=secret;
 process.env.ADMIN_WEB_ORIGINS=ADMIN;process.env.ADMIN_2FA_ENFORCE_AFTER='2000-01-01T00:00:00.000Z';
 process.env.AFROEAT_ENV='staging';process.env.MARKETPLACE_COMMERCE_ENABLED='false';process.env.MARKETPLACE_TEST_COMMERCE_ENABLED='false';
 for(const [k,role,mfa] of [['owner','restaurant',false],['inactiveOwner','restaurant',false],['foreign','restaurant',false],['client','client',false],['courier','livreur',false],['admin','admin',true],['noMfaAdmin','admin',false]]){
  const user=await User.create({name:'QA synthetic '+k,email:'menu-ci-'+k.toLowerCase()+'@example.invalid',password:'Qa!A1'+crypto.randomBytes(16).toString('hex'),role,accountStatus:'active',phone:'',address:'QA synthetic address',twoFactor:{enabled:mfa}});
  ids[k]=user._id;tokens[k]=jwt.sign({id:String(user._id),role,pwdv:0},secret,{expiresIn:300,jwtid:crypto.randomUUID(),algorithm:'HS256'});
 }
 tokens.bad=jwt.sign({id:String(ids.owner),role:'restaurant',pwdv:0},crypto.randomBytes(48).toString('hex'),{expiresIn:300,jwtid:crypto.randomUUID()});
 tokens.challenge=jwt.sign({id:String(ids.admin),purpose:'2fa'},secret,{expiresIn:300});
 tokens.legacy=jwt.sign({id:String(ids.owner),role:'restaurant'},secret,{expiresIn:300});
 tokens.revoked=jwt.sign({id:String(ids.owner),role:'restaurant',pwdv:0},secret,{expiresIn:300,jwtid:crypto.randomUUID()});
 log('fixture','PASS seven real Mongoose synthetic users');stage='fixture-revocation';const rev=mongoose.connection.db.collection(COLLECTION);await rev.createIndex({expiresAt:1},{name:TTL,expireAfterSeconds:0});
 assert.ok(exactIndexes(await rev.listIndexes().toArray()));await sessionRevocations.revoke(tokens.revoked,jwt.verify(tokens.revoked,secret));assert.equal(await sessionRevocations.isRevoked(tokens.revoked,jwt.verify(tokens.revoked,secret)),true);
 log('fixture','PASS actual revocation write/read on local Mongo');stage='fixture-merchants';const owner=await User.findById(ids.owner).select('stripeConnectAccountId stripePayoutsEnabled').lean();assert.ok(!owner.stripeConnectAccountId&&!owner.stripePayoutsEnabled);
 for(const [k,ownerKey,active] of [['active','owner',true],['inactive','inactiveOwner',false],['missingActive','owner',true],['resurrect','owner',true],['filterGap','owner',true],['legacy','owner',true],['legacyMenus','owner',true],['legacyInactive','inactiveOwner',false]]){
  const rest=await Restaurant.create({name:'QA '+k,owner:ids[ownerKey],address:'QA synthetic address',cuisine:'QA',isActive:active,isOpen:false});
  ids[k]=rest._id;
 }
 await Restaurant.collection.updateOne({_id:ids.missingActive},{$unset:{isActive:''}});
 log('fixture','PASS merchant models and raw missing active');stage='fixture-menu-items';async function dish(k,restaurant,name,opts={}){const d=await MenuItem.create({restaurant:ids[restaurant],name,price:10,category:'Normal',...opts});ids[k]=d._id;return d;}
 const normal=await dish('normal','active','Normal default available');
 assert.equal(normal.available,true);
 await dish('hidden','active','Hidden normalized',{available:false});
 await dish('inactiveDish','inactive','Disabled merchant dish',{available:true});
 await dish('missingActiveDish','missingActive','Missing active flag dish',{available:true});
 await dish('missingAvailable','active','Missing availability flag dish',{available:true});await MenuItem.collection.updateOne({_id:ids.missingAvailable},{$unset:{available:''}});
 await dish('resurrectDish','resurrect','Stale normalized item',{available:false});
 await dish('filterGapDish','filterGap','Modern normalized',{available:true,category:'Modern'});
 const embedded=(name,available,category,_id=new mongoose.Types.ObjectId())=>({_id,name,available,category,price:10});
 await Restaurant.collection.updateOne({_id:ids.resurrect},{$set:{menu:[embedded('Stale normalized item',true,'Normal',ids.resurrectDish)]}});
 await Restaurant.collection.updateOne({_id:ids.filterGap},{$set:{menu:[embedded('Old embedded only',true,'Old')]}});
 await Restaurant.collection.updateOne({_id:ids.legacy},{$set:{menu:[embedded('Legacy available',true,'Old'),embedded('Legacy unavailable',false,'Old')]}});
 await Restaurant.collection.updateOne({_id:ids.legacyMenus},{$set:{menus:[embedded('Legacy menus available',true,'Old')]}});
 await Restaurant.collection.updateOne({_id:ids.legacyInactive},{$set:{menu:[embedded('Disabled legacy dish',true,'Old')]}});
 const rawR=await Restaurant.collection.findOne({_id:ids.missingActive},{projection:{isActive:1}}),rawM=await MenuItem.collection.findOne({_id:ids.missingAvailable},{projection:{available:1}});
 assert.equal(Object.hasOwn(rawR,'isActive'),false);assert.equal(Object.hasOwn(rawM,'available'),false);
 const hydR=await Restaurant.findById(ids.missingActive).select('isActive'),hydM=await MenuItem.findById(ids.missingAvailable).select('available');
 log('fixture','Mongo raw missing flags=true; hydrated defaults isActive='+String(hydR.isActive)+' available='+String(hydM.available)+'; created normal default available=true; no Connect');
 assert.equal(await User.countDocuments({}),7);assert.equal(await Restaurant.countDocuments({}),8);assert.equal(await MenuItem.countDocuments({}),7);
 log('fixture','PASS actual models: 7 users, 8 merchants, 7 normalized items, legacy raw embedded, real revocation TTL and revoked token');
}
function appFor(routeFile){
 const app=express();app.use(express.json());app.use(express.urlencoded({extended:true}));
 const server=fs.readFileSync(path.resolve(__dirname,'../server.js'),'utf8');
 const middleware=server.slice(server.indexOf("app.use((req, res, next) => {\n  Object.defineProperty"),server.indexOf('const globalLimiter'));
 assert.ok(middleware.includes("mongoSanitize.sanitize(req.body"));
 Function('app','mongoSanitize','hpp',middleware)(app,mongoSanitize,hpp);
 app.use('/api/menu',require(routeFile));
 return app;
}
async function listen(app){const s=app.listen(0,'127.0.0.1');servers.push(s);await new Promise((resolve,reject)=>{s.once('listening',resolve);s.once('error',reject)});return 'http://127.0.0.1:'+s.address().port}
function arr(body){return Array.isArray(body.items)?body.items:body.item?[body.item]:[]}
async function req(base,name,pathname,identity,originOverride){
 const token=identity?tokens[identity]:undefined;const headers={Origin:originOverride||(identity==='admin'||identity==='noMfaAdmin'?ADMIN:APP),...(token?{Authorization:'Bearer '+token}:{})};
 const response=await fetch(base+'/api/menu'+pathname,{headers,redirect:'error',signal:AbortSignal.timeout(10000)});const body=await response.json();
 const names=sort(arr(body).map(x=>x.name));assert.ok(!token||!JSON.stringify(body).includes(token));
 log(stage,name+' HTTP='+response.status+' count='+names.length+(names.length?' items='+names.join('|'):''));
 return {status:response.status,names,body};
}
function check(out,status,names){assert.equal(out.status,status);if(names!==undefined)assert.deepEqual(out.names,sort(names));}
const r=k=>'/restaurant/'+ids[k],id=k=>'/'+ids[k],q=(k,extra='')=>'?restaurant='+ids[k]+extra;
async function baseline(base){
 stage='before';
 check(await req(base,'inactive-public-restaurant',r('inactive')),200,['Disabled merchant dish']);
 check(await req(base,'inactive-public-item',id('inactiveDish')),200,['Disabled merchant dish']);
 check(await req(base,'guest-management',r('active')+'?includeUnavailable=true'),200,['Hidden normalized','Missing availability flag dish','Normal default available']);
 check(await req(base,'hidden-public-item',id('hidden')),200,['Hidden normalized']);
 const global=await req(base,'global-public','');assert.ok(global.names.includes('Disabled merchant dish'));
}
async function firstPatch(base){
 stage='stage1';
 check(await req(base,'inactive-hidden',r('inactive')),404,[]);
 check(await req(base,'hidden-direct',id('hidden')),404,[]);
 check(await req(base,'guest-management-denied',r('active')+'?includeUnavailable=true'),401,[]);
 check(await req(base,'owner-management-works',r('active')+'?includeUnavailable=true','owner'),200,['Hidden normalized','Missing availability flag dish','Normal default available']);
 const resurrect=await req(base,'resurrection-public-restaurant',r('resurrect'));check(resurrect,200,['Stale normalized item']);
 check(await req(base,'resurrection-root-query',q('resurrect')),200,['Stale normalized item']);
 check(await req(base,'resurrection-filter-empty',r('filterGap')+'?category=Old'),200,['Old embedded only']);
 check(await req(base,'legacy-only',r('legacy')),200,['Legacy available']);
 const missingParent=await req(base,'missing-active-restaurant',r('missingActive')),missingItem=await req(base,'missing-available-item',id('missingAvailable'));
 log(stage,'observed explicit-flag divergence parent='+missingParent.status+' item='+missingItem.status+' (raw absent; recorded, no assumption)');
}
async function finalPatch(base){
 stage='final';
 check(await req(base,'active-non-affiliate-public',r('active')),200,['Normal default available']);
 check(await req(base,'active-direct',id('normal')),200,['Normal default available']);
 for(const [n,p] of [['inactive-restaurant',r('inactive')],['inactive-filter',q('inactive')],['inactive-direct',id('inactiveDish')],['missing-active-restaurant',r('missingActive')],['missing-active-filter',q('missingActive')],['missing-active-direct',id('missingActiveDish')],['hidden-item',id('hidden')],['missing-available-item',id('missingAvailable')],['disabled-legacy',r('legacyInactive')]])check(await req(base,n,p),404,[]);
 check(await req(base,'global-active-available-only',''),200,['Modern normalized','Normal default available']);
 check(await req(base,'resurrection-public-restaurant',r('resurrect')),200,[]);
 check(await req(base,'resurrection-root-query',q('resurrect')),200,[]);
 check(await req(base,'resurrection-filter-empty',r('filterGap')+'?category=Old'),200,[]);
 check(await req(base,'resurrection-filter-root',q('filterGap','&category=Old')),200,[]);
 check(await req(base,'legacy-only',r('legacy')),200,['Legacy available']);
 check(await req(base,'legacy-menus-only',q('legacyMenus')),200,['Legacy menus available']);
 check(await req(base,'legacy-owner-management',r('legacy')+'?includeUnavailable=true','owner'),200,['Legacy available','Legacy unavailable']);
 check(await req(base,'owner-unavailable-normalized',r('resurrect')+'?available=false','owner'),200,['Stale normalized item']);
 check(await req(base,'owner-empty-filter-no-stale',r('filterGap')+'?includeUnavailable=true&category=Old','owner'),200,[]);
 check(await req(base,'owner-all',r('active')+'?includeUnavailable=true','owner'),200,['Hidden normalized','Missing availability flag dish','Normal default available']);
 check(await req(base,'owner-unavailable-only',r('active')+'?available=false','owner'),200,['Hidden normalized']);
 check(await req(base,'owner-inactive-allowed',r('inactive')+'?includeUnavailable=true','inactiveOwner'),200,['Disabled merchant dish']);
 check(await req(base,'admin-inactive-allowed',r('inactive')+'?includeUnavailable=true','admin'),200,['Disabled merchant dish']);
 for(const [n,role,code] of [['guest',undefined,401],['foreigner','foreign',403],['client','client',403],['courier','courier',403],['bad-signature','bad',401],['restricted-challenge','challenge',401],['revoked-session','revoked',401],['admin-no-mfa','noMfaAdmin',403]])check(await req(base,n,r('active')+'?includeUnavailable=true',role),code,[]);
 check(await req(base,'admin-wrong-origin',r('active')+'?includeUnavailable=true','admin',APP),403,[]);
 check(await req(base,'legacy-jwt-valid',r('active')+'?includeUnavailable=true','legacy'),200,['Hidden normalized','Missing availability flag dish','Normal default available']);
 check(await req(base,'guest-available-false',r('active')+'?available=false'),401,[]);
 check(await req(base,'operator-shaped-restaurant','?restaurant%5B%24ne%5D=x'),400,[]);
 check(await req(base,'invalid-restaurant','?restaurant=bad'),400,[]);
 check(await req(base,'literal-regex','?category=%2E%2A'),200,[]);
 check(await req(base,'aggregate-management-no-restaurant','?includeUnavailable=true','owner'),400,[]);
}
function gatewayFor(module,base,origin,forwarded){
 const config=module.getConfig({AFROEAT_BFF_MODE:'TEST',AFROEAT_BFF_SITE_ORIGIN:origin},origin);
 assert.equal(config.base,TEST_API);
 return module.createGateway({config,fetchUpstream:async(url,opts)=>{
  const u=new URL(url);assert.equal(u.origin,new URL(TEST_API).origin);assert.ok(u.pathname.startsWith('/api/menu'));
  forwarded.push({bearer:opts.headers.has('Authorization'),cookie:opts.headers.has('Cookie'),session:opts.headers.has('X-Afroeat-Session')});
  return fetch(base+u.pathname+u.search,{method:opts.method,headers:opts.headers,redirect:'error',signal:AbortSignal.timeout(10000)});
 }});
}
async function bff(module,base,label,route,identity,flags={}){
 const origin=flags.admin?ADMIN:APP,forwarded=[],gateway=gatewayFor(module,base,origin,forwarded);
 const token=identity?tokens[identity]:undefined,headers={'X-Afroeat-Web':'1'};
 if(token){const nonce=crypto.randomBytes(32).toString('hex'),seal=nonce+'.'+crypto.createHmac('sha256',token).update('afroeat-csrf-v1:'+nonce).digest('hex');headers.Cookie=module.SESSION+'='+token+'; '+module.CSRF+'='+seal;headers['X-Afroeat-Session']='1';if(!flags.noCsrf)headers['X-Afroeat-CSRF']=nonce}
 const [p,qs='']=route.split('?'),url=new URL(origin+'/api/web-session?'+qs);url.searchParams.set('route',p);
 const res=await gateway(new Request(url,{headers}));const raw=await res.text();assert.ok(!token||!raw.includes(token));assert.ok(forwarded.every(x=>!x.cookie&&!x.session));
 log(stage,label+' HTTP='+res.status+' upstream='+forwarded.length+' bearer='+(forwarded[0]?.bearer??false));
 return {status:res.status,forwarded,cookieClear:(res.headers.get('set-cookie')||'').includes('Max-Age=0')};
}
async function bffTests(beforeGateway,finalGateway,beforeBase,finalBase){
 const mg='/menu'+r('active')+'?includeUnavailable=true';
 stage='order-deploy';
 let x=await bff(beforeGateway,finalBase,'old-BFF + new-API management breaks',mg,'owner');assert.equal(x.status,401);assert.equal(x.forwarded[0].bearer,false);
 x=await bff(finalGateway,beforeBase,'new-BFF + old-API owner continuity',mg,'owner');assert.equal(x.status,200);assert.equal(x.forwarded[0].bearer,true);
 x=await bff(finalGateway,beforeBase,'new-BFF + old-API guest blocked',mg);assert.equal(x.status,401);assert.equal(x.forwarded.length,0);
 stage='bff-final';
 for(const [label,p,identity,flags,expected,forwardCount,bearer] of [
 ['public-with-cookie','/menu'+r('active'),'owner',{},200,1,false],
 ['guest-management',mg,undefined,{},401,0,false],
 ['owner-management',mg,'owner',{},200,1,true],
 ['foreign-owner',mg,'foreign',{},403,1,true],
 ['revoked',mg,'revoked',{},401,1,true],
 ['bad-signature',mg,'bad',{},401,1,true],
 ['missing-csrf',mg,'owner',{noCsrf:true},403,0,false],
 ['duplicate-mode',mg+'&includeUnavailable=false','owner',{},400,0,false],
 ['admin-inactive','/menu'+r('inactive')+'?includeUnavailable=true','admin',{admin:true},200,1,true],
 ['admin-wrong-origin',mg,'admin',{},403,1,true],
 ['admin-no-mfa',mg,'noMfaAdmin',{admin:true},403,1,true],
 ['resurrection-public','/menu'+r('resurrect'),undefined,{},200,1,false],
 ]){x=await bff(finalGateway,finalBase,label,p,identity,flags);assert.equal(x.status,expected);assert.equal(x.forwarded.length,forwardCount);if(forwardCount)assert.equal(x.forwarded[0].bearer,bearer);if(label==='bad-signature'||label==='revoked')assert.equal(x.cookieClear,true)}
}
async function main(){
 assert.equal(process.env.GITHUB_ACTIONS,'true');assert.match(process.env.GITHUB_RUN_ID,/^\d+$/);assert.equal(process.env.GITHUB_RUN_ATTEMPT,'1');
 dbName='afroeat_menu_ci_'+process.env.GITHUB_RUN_ID;assert.match(dbName,/^afroeat_menu_ci_\d+$/);
 const uri='mongodb://127.0.0.1:27017/'+dbName+'?replicaSet=rs0';
 await mongoose.connect(uri,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});assert.equal(mongoose.connection.name,dbName);assert.equal(mongoose.connection.host,'127.0.0.1');
 const hello=await mongoose.connection.db.admin().command({hello:1});assert.equal(hello.setName,'rs0');assert.equal(hello.isWritablePrimary,true);
 const build=await mongoose.connection.db.admin().command({buildInfo:1});assert.ok(/^7\./.test(build.version));
 assert.equal((await mongoose.connection.db.listCollections().toArray()).length,0);log('fixture','PASS clean loopback Mongo replica set '+build.version+'; no external db or service credentials');
 stage='fixture';await seed();
 const beforeBase=await listen(appFor(path.resolve(__dirname,'../routes/menuRoutes.ci-before.js')));
 const patch1Base=await listen(appFor(path.resolve(__dirname,'../routes/menuRoutes.ci-stage1.js')));
 const finalBase=await listen(appFor(path.resolve(__dirname,'../routes/menuRoutes.js')));
 await baseline(beforeBase);await firstPatch(patch1Base);await finalPatch(finalBase);
 const web=path.resolve(process.argv[2]);await bffTests(require(path.join(web,'server/webSessionGateway.ci-before.cjs')),require(path.join(web,'server/webSessionGateway.cjs')),beforeBase,finalBase);
 log('final','PASS all HTTP Mongo actual auth+visibility+legacy+ordering controls');
}
(async()=>{try{await main()}catch(e){log('STOP',stage+' '+(e?.code==='ERR_ASSERTION'?'ASSERTION':'ERROR')+'; no retry');process.exitCode=1}
 finally{for(const s of servers){await new Promise(r=>s.close(r));}if(mongoose.connection.readyState===1&&/^afroeat_menu_ci_\d+$/.test(dbName||'')&&mongoose.connection.name===dbName&&mongoose.connection.host==='127.0.0.1'){await mongoose.connection.db.dropDatabase();assert.equal((await mongoose.connection.db.listCollections().toArray()).length,0);log('cleanup','PASS exact disposable loopback database empty')}await mongoose.disconnect().catch(()=>{})}})();
