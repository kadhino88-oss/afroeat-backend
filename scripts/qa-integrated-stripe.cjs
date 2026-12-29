'use strict';
// PREPARED ONLY — run in reviewed GitHub Actions QA branch after explicit launch approval.
// Place at scripts/qa-integrated-stripe.cjs in exact backend QA source (not LIVE).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { assertTestApiReady } = require('../utils/testEnvironmentGuard');
const API = 'https://afroeat-api-test.vercel.app/api';
const STRIPE = 'https://api.stripe.com/v1';
const WEB = 'https://afroeat-app-test.vercel.app';
const key = String(process.env.STRIPE_TEST_SECRET_KEY || '');
const ownerPassword = String(process.env.TEST_OWNER_PASSWORD || '');
const healthToken = String(process.env.TEST_HEALTH_DETAILS_TOKEN || '');
const namespace = 'qa-integrated-' + crypto.randomUUID();
const address = 'Adresse fictive Recette QA, 1204 Genève';
const state = {};
let currentStage="preflight";
const shape = x => x && /^[a-f0-9]{24}$/i.test(String(x));
const report = msg => console.log('QA ' + msg);
const requireOK = (res, statuses, label) => {
  assert.ok(statuses.includes(res.status), label + ' HTTP ' + res.status);
  return res.json;
};
const orderOf = v => v?.order || v?.data || v;
const idOf = v => v?._id || v?.id;
const eqId = (a,b) => String(a) === String(b);
async function api(method,path,{session,body,headers={}}={}){
  assert.ok(path.startsWith('/') && !path.startsWith('//'), 'bad API route');
  const response = await fetch(API+path,{
    method,redirect:'error',signal:AbortSignal.timeout(25000),
    headers:{'Content-Type':'application/json',...(session?{Authorization:'Bearer '+session.token}:{}),...headers},
    ...(body===undefined?{}:{body:JSON.stringify(body)})
  });
  return {status:response.status,json:await response.json().catch(()=>null)};
}
async function stripe(method,path,body){
  assert.match(key,/^(sk|rk)_test_[A-Za-z0-9]{10,}$/);
  assert.ok(path.startsWith('/')&&!path.startsWith('//'));
  const response=await fetch(STRIPE+path,{method,redirect:'error',signal:AbortSignal.timeout(25000),
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/x-www-form-urlencoded'},
    ...(body===undefined?{}:{body:new URLSearchParams(body)})});
  const json=await response.json().catch(()=>null);
  assert.ok(response.ok,'Stripe TEST HTTP '+response.status);
  assert.equal(json?.livemode,false,'Stripe object is not TEST');
  return json;
}
async function login(email,role,password){
  const result=await api('POST','/users/login',{body:{email,password,role}});
  const x=requireOK(result,[200],'login '+role);
  assert.ok(x.token && shape(idOf(x.user)), 'missing test session');
  assert.equal(x.user.role,role);
  assert.equal(String(x.user.email||'').toLowerCase(),email);
  return {token:x.token,id:idOf(x.user)};
}
async function readOrder(session){
  assert.ok(shape(state.orderId),'missing exact order ID');
  const x=orderOf(requireOK(await api('GET','/orders/'+state.orderId,{session}),[200],'read order'));
  assert.ok(eqId(idOf(x),state.orderId),'wrong order');
  return x;
}
async function changeStatus(session,status){
  const x=orderOf(requireOK(await api('PUT','/orders/'+state.orderId+'/status',{session,body:{status}}),[200],'status '+status));
  assert.equal(x.status,status); return x;
}
async function assertStage(label,fn){currentStage=label;await fn();report('PASS '+label)}
async function main(){
  // No credentials printed; exact TEST API preflight guard rejects other DB, host or mode.
  assert.match(key,/^(sk|rk)_test_[A-Za-z0-9]{10,}$/);
  assert.ok(ownerPassword && healthToken.length>=16);
  await assertStage('canonical guard, test database and Stripe TEST',async()=>{
    await assertTestApiReady(API,healthToken);
    const flags=requireOK(await api('GET','/restaurants/commerce-status'),[200],'commerce');
    assert.equal(flags.marketplaceCommerceEnabled,false);
    assert.equal(flags.marketplaceTestCommerceEnabled,true);
    await stripe('GET','/balance');
  });
  await assertStage('existing isolated fixtures only',async()=>{
    const menu=requireOK(await api('GET','/menu'),[200],'QA menu').menuItems;
    const y=menu.filter(i=>i.name==='Poulet yassa (TEST)');
    const a=menu.filter(i=>i.name==='Alloco (TEST)');
    assert.equal(y.length,1);assert.equal(a.length,1);
    const restaurantId=i=>String(i.restaurant?._id||i.restaurant);
    assert.ok(shape(restaurantId(y[0])) && eqId(restaurantId(y[0]),restaurantId(a[0])));
    state.restaurantId=restaurantId(y[0]);
    state.items=[{menuItem:String(idOf(y[0])),quantity:1},{menuItem:String(idOf(a[0])),quantity:1}];
    assert.ok(state.items.every(i=>shape(i.menuItem)));
    state.owner=await login('restaurant-test@afroeat.test','restaurant',ownerPassword);
    state.driver=await login('livreur-test@afroeat.test','livreur',ownerPassword);
    state.admin=await login('admin-test@afroeat.test','admin',ownerPassword);
    const own=requireOK(await api('GET','/restaurants/my',{session:state.owner}),[200],'fixture merchant');
    assert.ok(eqId(idOf(own.restaurant),state.restaurantId),'fixture merchant mismatch');
    const f=requireOK(await api('GET','/restaurants/commerce-status?restaurantId='+state.restaurantId),[200],'fixture commerce');
    assert.equal(f.marketplaceCommerceEnabled,false);assert.equal(f.marketplaceTestCommerceEnabled,true);
  });
  report('run namespace '+namespace);
  await assertStage('unique non-routable synthetic client registration',async()=>{
    state.email=namespace+'@example.invalid';
    state.password='Qa!A1'+crypto.randomBytes(16).toString('hex');
    const created=requireOK(await api('POST','/users/register',{body:{name:'Client fictif QA',email:state.email,password:state.password,role:'client',phone:'0000000000',address,country:'Suisse'}}),[201],'unique client');
    assert.ok(created.token && shape(idOf(created.user)) && created.user.email===state.email && created.user.role==='client','fixture identity mismatch');
    state.client={token:created.token,id:idOf(created.user)};
    const loginSession=await login(state.email,'client',state.password);
    assert.ok(eqId(state.client.id,loginSession.id),'fixture client mismatch');
    state.client=loginSession;
  });
  const common={restaurant:state.restaurantId,items:state.items,deliveryAddress:address,deliveryAddressDetails:{address,fullAddress:address}};
  await assertStage('server quote and exact one-order checkout',async()=>{
    const quote=requireOK(await api('POST','/orders/quote',{session:state.client,body:common}),[200],'quote').quote;
    assert.ok(Number.isFinite(quote.totalPrice)&&quote.totalPrice>0);assert.equal(quote.currency,'CHF');
    state.amount=quote.totalPrice;
    const idem=crypto.randomUUID(),body={...common,quotedTotal:state.amount,quotedCurrency:'CHF',notes:namespace};
    state.orderAttempted=true;
    const created=orderOf(requireOK(await api('POST','/orders',{session:state.client,body,headers:{'Idempotency-Key':idem}}),[200,201],'order'));
    state.orderId=idOf(created);assert.ok(shape(state.orderId));
    const again=orderOf(requireOK(await api('POST','/orders',{session:state.client,body,headers:{'Idempotency-Key':idem}}),[200,201],'idempotent order'));
    assert.ok(eqId(idOf(again),state.orderId),'duplicate order');
  });
  await assertStage('Stripe TEST payment and exact order confirmation',async()=>{
    const created=requireOK(await api('POST','/payments/create-payment-intent',{session:state.client,body:{orderId:state.orderId}}),[200],'payment intent');
    assert.match(created.paymentIntentId,/^pi_[A-Za-z0-9]+$/);
    state.paymentId=created.paymentIntentId;
    const before=await stripe('GET','/payment_intents/'+state.paymentId);
    assert.equal(before.amount,Math.round(state.amount*100));assert.equal(before.currency,'chf');
    assert.ok(eqId(before.metadata?.orderId,state.orderId),'payment intent not bound to exact fixture order');
    const paid=await stripe('POST','/payment_intents/'+state.paymentId+'/confirm',{payment_method:'pm_card_visa',return_url:WEB+'/checkout'});
    assert.equal(paid.status,'succeeded');
    requireOK(await api('POST','/payments/confirm',{session:state.client,body:{orderId:state.orderId,paymentIntentId:state.paymentId}}),[200],'confirm payment');
    const order=await readOrder(state.admin);assert.equal(order.paymentStatus,'Payé');
  });
  await assertStage('restaurant exact order, prepare and assign only synthetic courier', async()=>{
    const o=await readOrder(state.owner);assert.equal(o.paymentStatus,'Payé');
    if(o.status==='En attente')await changeStatus(state.owner,'Confirmée');
    await changeStatus(state.owner,'En préparation');
    requireOK(await api('PUT','/orders/'+state.orderId+'/assign-driver',{session:state.owner,body:{deliveryPerson:state.driver.id}}),[200],'assign fixture courier');
  });
  await assertStage('courier exact paid order, deliver and verify all roles see delivered',async()=>{
    await readOrder(state.driver);await changeStatus(state.driver,'En livraison');await changeStatus(state.driver,'Livrée');
    for(const s of [state.client,state.owner,state.driver,state.admin]){
      const o=await readOrder(s);assert.equal(o.status,'Livrée');assert.equal(o.paymentStatus,'Payé');
    }
  });
  await assertStage('Stripe TEST receipt metadata and unique refund',async()=>{
    const intent=await stripe('GET','/payment_intents/'+state.paymentId);
    const chargeId=typeof intent.latest_charge==='string'?intent.latest_charge:intent.latest_charge?.id;
    assert.match(chargeId,/^ch_[A-Za-z0-9]+$/);
    const charge=await stripe('GET','/charges/'+chargeId);
    assert.equal(charge.paid,true);assert.equal(charge.amount,Math.round(state.amount*100));
    assert.ok(typeof charge.receipt_url==='string'&&charge.receipt_url.startsWith('https://'),'missing TEST receipt link');
    const refund=requireOK(await api('POST','/payments/refund',{session:state.admin,body:{orderId:state.orderId,reason:namespace}}),[200],'TEST refund');
    assert.equal(refund.refundStatus,'succeeded');
    const known=await stripe('GET','/refunds/'+refund.refundId);
    assert.equal(known.status,'succeeded');assert.equal(known.amount,charge.amount);
    const o=await readOrder(state.admin);assert.equal(o.paymentStatus,'Remboursé');
  });
  await assertStage('cleanup only uniquely created client; retained delivered/refunded audit trail',async()=>{
    const x=requireOK(await api('DELETE','/users/me/account',{session:state.client,body:{password:state.password,confirmation:true}}),[200],'anonymize fixture client');
    assert.equal(x.success,true);
  });
  report('INTEGRATED API TEST PASS; no real funds or contact. UI checkout/mobile physical not claimed.');
}
main().catch(async err=>{
  // Do not dump exception payloads, keys, session tokens, personal data, or try blind retry/refund.
  const safe=err?.code==='ERR_ASSERTION'?'assertion failed':(err?.name||'error');
  report('FAIL '+currentStage+' ('+safe+'); stop, reconcile only namespace of this run.');
  report('fixture client created='+Boolean(state.client)+' order attempted='+Boolean(state.orderAttempted)+' order known='+Boolean(state.orderId)+' test payment intent created='+Boolean(state.paymentId));
  // Cleanup only a positively identified, newly created synthetic client if no order POST was attempted.
  if(state.client&&!state.orderAttempted&&state.email===namespace+'@example.invalid'){
   try{const result=await api('DELETE','/users/me/account',{session:state.client,body:{password:state.password,confirmation:true}});report('pre-order exact fixture cleanup '+(result.status===200&&result.json?.success===true?'PASS':'unconfirmed'));}catch{report('pre-order cleanup unconfirmed; do not retry automatically');}
  }
  process.exitCode=1;
});
