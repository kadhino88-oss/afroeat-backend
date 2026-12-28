'use strict';
// Deliberately bounded TEST recipe; never run against a configurable API.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { assertTestApiReady } = require('../utils/testEnvironmentGuard');
const API = 'https://afroeat-api-test.vercel.app/api';
const id = x => String(x?._id ?? x?.id ?? x ?? '');
const isId = x => typeof x === 'string' && /^[a-f0-9]{24}$/i.test(x);
const need = (condition, label) => { if (!condition) throw new Error(label); };
const stat = (r, expected, label) => { console.log(JSON.stringify({stage:label,status:r.status,expected})); need(r.status === expected, label + ': HTTP ' + r.status); };
const getKey = () => 'qa-' + crypto.randomUUID();
let postCount = 0;
const allowed = (m,p) => m === 'POST'
  ? ['/users/register','/orders/quote','/orders'].includes(p)
  : m === 'GET' && (['/menu','/restaurants/commerce-status','/orders'].includes(p) ||
    /^\/(restaurants|orders)\/[a-f0-9]{24}$/i.test(p));
async function call(method,path,{token,body,key}={}) {
  need(allowed(method,path),'Route not allowed');
  if (method === 'POST') need(++postCount <= 9,'POST budget exceeded');
  console.log(JSON.stringify({stage:'request',method,path:path.replace(/[a-f0-9]{24}/gi,':id'),postsAttempted:postCount}));
  const response = await fetch(API+path,{
    method, redirect:'error', signal:AbortSignal.timeout(20000),
    headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{}),...(key?{'Idempotency-Key':key}:{})},
    ...(body===undefined?{}:{body:JSON.stringify(body)})
  });
  return {status:response.status,json:await response.json()};
}
async function requireTest() {
  console.log(JSON.stringify({stage:'attest TEST health'}));
  await assertTestApiReady(API,process.env.HEALTH_DETAILS_TOKEN);
  const flags = await call('GET','/restaurants/commerce-status');
  stat(flags,200,'Commerce readiness');
  need(flags.json?.marketplaceCommerceEnabled === false && flags.json?.marketplaceTestCommerceEnabled === true,'Commerce flags do not attest TEST only');
}
async function createClient() {
  const response = await call('POST','/users/register',{body:{
    name:'Client QA idempotence TEST',
    email:'qa-idem-'+crypto.randomUUID()+'@afroeat.test',
    password:'Qa-TEST#'+crypto.randomBytes(12).toString('hex'),
    role:'client',phone:'00000000',address:'Adresse fictive TEST',country:'Suisse'
  }});
  stat(response,201,'Synthetic account');
  const uid=id(response.json?.user);
  need(isId(uid)&&typeof response.json?.token==='string'&&response.json.token.length>0,'Invalid fixture identity');
  return {uid,token:response.json.token};
}
async function orderList(actor,expected,oid) {
  const response=await call('GET','/orders',{token:actor.token});
  stat(response,200,'Account order list');
  need(Array.isArray(response.json?.orders)&&response.json.orders.length===expected,'Unexpected account order count');
  if(expected===1) need(id(response.json.orders[0])===oid,'Unexpected order identity');
}
async function main() {
  await requireTest(); // Must attest token, DB name and Stripe TEST before any POST.
  const menu=await call('GET','/menu');stat(menu,200,'Fixture menu');
  need(Array.isArray(menu.json?.menuItems),'Menu absent');
  const candidates=menu.json.menuItems.filter(x=>x.name==='Poulet yassa (TEST)'&&Number(x.price)===18);
  need(candidates.length===1,'Exact synthetic meal not unique');
  const mid=id(candidates[0]),rid=id(candidates[0].restaurant);
  need(isId(mid)&&isId(rid),'Invalid TEST IDs');
  const restaurant=await call('GET','/restaurants/'+rid);
  stat(restaurant,200,'Fixture restaurant');
  need(restaurant.json?.restaurant?.name==='TEST — Chez AfroEat (démo)'&&restaurant.json.restaurant.pickupEnabled===true,'Exact pickup fixture not confirmed');
  const a=await createClient(),b=await createClient();
  need(a.uid!==b.uid,'Accounts not distinct');
  await orderList(a,0);await orderList(b,0);
  const base={restaurant:rid,items:[{menuItem:mid,quantity:1}],fulfillment:'pickup',notes:'QA TEST — aucun plat réel'};
  const q=await call('POST','/orders/quote',{token:a.token,body:base});
  stat(q,200,'Quote');
  need(q.json?.quote?.currency==='CHF'&&q.json.quote.totalPrice===18&&q.json.quote.deliveryFee===0,'Unexpected fixture quote');
  const body={...base,quotedTotal:q.json.quote.totalPrice,quotedCurrency:'CHF'};
  const key=getKey();
  const create=(actor,p=body)=>call('POST','/orders',{token:actor.token,body:p,key});
  await requireTest(); // Re-attest immediately before creating sole order.
  const first=await create(a);stat(first,201,'Initial unpaid TEST order');
  const oid=id(first.json?.order);need(isId(oid),'Order ID absent');
  need(first.json.order.paymentStatus==='Non payé','Unexpected payment state');
  // Replays are concurrent only AFTER first successful insert: cap one initial order.
  const replays=await Promise.all([create(a),create(a)]);
  for (const r of replays) {
    stat(r,200,'Concurrent replay');need(r.json?.duplicate===true&&id(r.json?.order)===oid,'Replay not same order');
  }
  for (const [label,changed] of [
    ['notes',{...body,notes:'autre intention TEST'}],
    ['tip',{...body,tipAmount:1}],
    ['quote',{...body,quotedTotal:19}]
  ]) {
    const r=await create(a,changed);stat(r,409,'Conflict '+label);
    need(r.json?.code==='IDEMPOTENCY_KEY_REUSED'&&r.json?.existingOrderId===oid,'Conflict not scoped to original order');
  }
  const order=await call('GET','/orders/'+oid,{token:a.token});stat(order,200,'Exact order recovery');
  need(id(order.json?.order?.user)===a.uid&&order.json.order.paymentStatus==='Non payé'&&order.json.order.status==='En attente','Unexpected owner or state');
  const cross=await call('GET','/orders/'+oid,{token:b.token});need([403,404].includes(cross.status),'Other account was not denied');
  await orderList(a,1,oid);await orderList(b,0);
  assert.equal(postCount,9);
  console.log('PASS: TEST only; one unpaid pickup; two concurrent replays; three semantic conflicts; scoped recovery and denial; order counts 1/0; no payment or status actions.');
}
main().catch(()=>{ console.error(JSON.stringify({stage:'FAILED_STOP_NO_RETRY',postsAttempted:postCount})); process.exitCode=1; });
