'use strict';
// Exact fixture recovery only. No order creation, no charge confirmation.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const mongoose=require('mongoose');
const bcrypt=require('bcryptjs');
const {assertTestApiReady,assertTestMongoUri,assertTestDatabase}=require('../utils/testEnvironmentGuard');
const {buildAnonymizedFields,ACTIVE_ORDER_STATUSES}=require('../utils/accountLifecycle');
const Order=require('../models/Order'),User=require('../models/User'),VerificationDocument=require('../models/VerificationDocument');
const API='https://afroeat-api-test.vercel.app/api',STRIPE='https://api.stripe.com/v1';
const namespace='qa-integrated-5b133435-1800-4b9e-8135-cf15b30b9149',email=namespace+'@example.invalid';
const key=String(process.env.STRIPE_TEST_SECRET_KEY||''),password=String(process.env.TEST_OWNER_PASSWORD||'');
const token=String(process.env.TEST_HEALTH_DETAILS_TOKEN||''),uri=String(process.env.TEST_MONGO_URI||'');
const eq=(a,b)=>String(a)===String(b);const log=s=>console.log('QA-RECOVERY '+s);
let phase='preflight';
async function stripe(path){assert.match(key,/^(sk|rk)_test_[A-Za-z0-9]{10,}$/);const r=await fetch(STRIPE+path,{headers:{Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(20000)});assert.ok(r.ok,'Stripe TEST read failed');return r.json();}
async function api(method,path,body,t){const r=await fetch(API+path,{method,redirect:'error',signal:AbortSignal.timeout(25000),headers:{'Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,json:await r.json().catch(()=>null)};}
const healthy=async()=>{await assertTestApiReady(API,token);const f=await api('GET','/restaurants/commerce-status');assert.equal(f.status,200);assert.equal(f.json.marketplaceCommerceEnabled,false);assert.equal(f.json.marketplaceTestCommerceEnabled,true);};
async function inspect(o){
 const p=await stripe('/payment_intents/'+o.stripePaymentIntentId);
 assert.equal(p.livemode,false);assert.equal(p.status,'succeeded');assert.ok(eq(p.metadata?.orderId,o._id)&&eq(p.metadata?.userId,o.user)&&eq(p.metadata?.restaurantId,o.restaurant),'PI binding');assert.equal(p.amount,Math.round(o.totalPrice*100));assert.equal(p.currency,o.currency.toLowerCase());
 const cid=typeof p.latest_charge==='string'?p.latest_charge:p.latest_charge?.id;assert.match(cid,/^ch_[A-Za-z0-9]+$/);
 const c=await stripe('/charges/'+cid);assert.equal(c.livemode,false);assert.ok(eq(c.payment_intent,p.id));assert.equal(c.paid,true);assert.equal(c.amount,p.amount);assert.equal(c.currency,p.currency);
 const list=await stripe('/refunds?payment_intent='+encodeURIComponent(p.id)+'&limit=10');assert.ok(Array.isArray(list.data)&&list.has_more!==true);assert.ok(list.data.every(r=>r.livemode===false&&eq(r.payment_intent,p.id)));
 const receiptPresent=typeof c.receipt_url==='string'&&c.receipt_url.startsWith('https://');
 const succeeded=list.data.filter(r=>r.status==='succeeded');
 const pending=list.data.filter(r=>r.status==='pending'||r.status==='requires_action');
 log('observed exact order '+o.status+' / '+o.paymentStatus+'; PI TEST succeeded; receipt_url_present='+receiptPresent+'; refund_count='+list.data.length+' succeeded='+succeeded.length+' pending='+pending.length+' amount_refunded='+c.amount_refunded+' amount='+c.amount);
 return {p,c,list,receiptPresent,succeeded,pending};
}
async function main(){
 assert.ok(password&&token.length>=16);assert.match(key,/^(sk|rk)_test_[A-Za-z0-9]{10,}$/);assertTestMongoUri(uri);await healthy();
 const balance=await stripe('/balance');assert.equal(balance.livemode,false);
 await mongoose.connect(uri,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});assertTestDatabase(mongoose.connection.name);
 log('PASS test API/Stripe/DB isolation verified');
 phase='exact fixture';
 const matches=await Order.find({notes:namespace}).select('_id user restaurant status paymentStatus stripePaymentIntentId stripeRefundId currency totalPrice stripeRestaurantTransferId stripeCourierTransferId').limit(2).lean();
 assert.equal(matches.length,1,'namespace not unique');
 let order=matches[0];assert.equal(order.status,'Livrée');assert.ok(['Payé','Remboursé'].includes(order.paymentStatus));assert.match(order.stripePaymentIntentId,/^pi_[A-Za-z0-9]+$/);assert.ok(!order.stripeRestaurantTransferId&&!order.stripeCourierTransferId,'unexpected transfer');
 const fixture=await User.findOne({_id:order.user,email,role:'client'}).select('_id email role accountStatus stripeCustomerId stripeConnectAccountId').lean();assert.ok(fixture&&eq(fixture._id,order.user));assert.ok(!fixture.stripeCustomerId&&!fixture.stripeConnectAccountId,'unexpected provider customer');
 assert.equal(await Order.countDocuments({user:fixture._id}),1);assert.equal(await VerificationDocument.countDocuments({user:fixture._id}),0);log('PASS single exact synthetic order/fixture; no other order/identity/Connect account');
 phase='diagnostic receipt/refund';
 let observed=await inspect(order);
 if(!observed.receiptPresent&&observed.list.data.length===0)log('EXACT failure candidate confirmed: receipt_url assertion failed before refund');
 if(observed.list.data.length>0)log('original refund attempt exists; never issue another');
 if(observed.pending.length>0)throw Error('pending refund; stop');
 if(observed.succeeded.length>0){assert.equal(observed.list.data.length,1);assert.equal(observed.succeeded[0].amount,observed.p.amount);assert.equal(observed.c.amount_refunded,observed.p.amount);}
 else{
  assert.equal(observed.list.data.length,0,'existing failed/uncertain refund: stop');assert.equal(observed.c.amount_refunded,0);assert.equal(observed.c.refunded,false);assert.equal(order.paymentStatus,'Payé');assert.ok(!order.stripeRefundId,'backend refund ref exists');
  // Exact, wholly unrefunded TEST charge and no prior refund. Use existing API server deterministic idempotency key.
  phase='refund exact TEST fixture';
  await healthy();
  const login=await api('POST','/users/login',{email:'admin-test@afroeat.test',role:'admin',password});
  assert.equal(login.status,200);assert.ok(login.json?.token&&login.json.user?.email==='admin-test@afroeat.test'&&login.json.user.role==='admin');
  const r=await api('POST','/payments/refund',{orderId:String(order._id),reason:'QA exact fixture reconciliation'},login.json.token);
  log('refund exact TEST HTTP '+r.status+' status '+String(r.json?.refundStatus||'unconfirmed'));
  assert.equal(r.status,200);assert.equal(r.json?.refundStatus,'succeeded');
  order=await Order.findById(order._id).select('_id user restaurant status paymentStatus stripePaymentIntentId stripeRefundId currency totalPrice stripeRestaurantTransferId stripeCourierTransferId').lean();
  observed=await inspect(order);
  assert.equal(observed.list.data.length,1);assert.equal(observed.succeeded.length,1);assert.equal(observed.succeeded[0].amount,observed.p.amount);assert.equal(observed.c.amount_refunded,observed.p.amount);
 }
 phase='verify refund and anonymize only exact synthetic client';
 order=await Order.findById(order._id).select('_id user status paymentStatus').lean();
 assert.equal(order.status,'Livrée');assert.equal(order.paymentStatus,'Remboursé');assert.ok(eq(order.user,fixture._id));
 assert.equal(await Order.countDocuments({user:fixture._id}),1);
 assert.equal(await Order.countDocuments({user:fixture._id,status:{$in:ACTIVE_ORDER_STATUSES}}),0);
 assert.equal(await VerificationDocument.countDocuments({user:fixture._id}),0);
 await healthy();
 const fields=buildAnonymizedFields(fixture._id,'Qa!A1'+crypto.randomBytes(32).toString('hex'));
 fields.password=await bcrypt.hash(fields.password,12);
 fields.passwordChangedAt=new Date();fields.favoriteRestaurants=[];fields.stripeCustomerId='';fields.stripeConnectAccountId='';
 const result=await User.updateOne({_id:fixture._id,email,role:'client',accountStatus:fixture.accountStatus,stripeCustomerId:{$in:['',null]},stripeConnectAccountId:{$in:['',null]}},{$set:fields});
 assert.equal(result.modifiedCount,1);
 const checked=await User.findById(fixture._id).select('email accountStatus phone address pushToken stripeCustomerId stripeConnectAccountId').lean();
 assert.equal(checked.accountStatus,'deleted');assert.equal(checked.email,fields.email);assert.ok(!checked.phone&&!checked.address&&!checked.pushToken&&!checked.stripeCustomerId&&!checked.stripeConnectAccountId);
 log('PASS exact fixture TEST payment refunded once; client anonymized only; audit order preserved');
}
main().catch(e=>{log('STOP '+phase+' ('+(e?.code==='ERR_ASSERTION'?'assertion':'error')+'); no automatic retry');process.exitCode=1;}).finally(async()=>{await mongoose.disconnect().catch(()=>{});});
