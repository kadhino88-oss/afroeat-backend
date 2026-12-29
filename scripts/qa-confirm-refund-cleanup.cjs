'use strict';
// Strict Stripe GET only, then anonymize one exact synthetic client in QA if and only if refund already succeeded. No Stripe writes, no new order or payment.
const assert=require('node:assert/strict'),mongoose=require('mongoose'),bcrypt=require('bcryptjs'),crypto=require('node:crypto');
const {buildAnonymizedFields,ACTIVE_ORDER_STATUSES}=require('../utils/accountLifecycle');
const {assertTestApiReady,assertTestMongoUri,assertTestDatabase}=require('../utils/testEnvironmentGuard');
const Order=require('../models/Order'),User=require('../models/User'),VerificationDocument=require('../models/VerificationDocument');
const API='https://afroeat-api-test.vercel.app/api', STRIPE='https://api.stripe.com/v1';
const namespace='qa-integrated-5b133435-1800-4b9e-8135-cf15b30b9149',email=namespace+'@example.invalid';
const key=String(process.env.STRIPE_TEST_SECRET_KEY||''), token=String(process.env.TEST_HEALTH_DETAILS_TOKEN||''),uri=String(process.env.TEST_MONGO_URI||'');
let phase='PRE_FLIGHT';const report=x=>console.log('QA-DIAG '+x);const eq=(a,b)=>String(a)===String(b);
function check(name,condition){phase=name;assert.ok(condition);report('PASS '+name)}
async function stripe(path){phase='STRIPE_GET';const r=await fetch(STRIPE+path,{method:'GET',headers:{Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(15000)});assert.ok(r.ok,'Stripe GET failed');return r.json();}
async function main(){
 check('SECRET_MODE_ONLY',/^(sk|rk)_test_[A-Za-z0-9]{10,}$/.test(key)&&token.length>=16);
 phase='QA_HEALTH';assertTestMongoUri(uri);await assertTestApiReady(API,token);
 let f=await fetch(API+'/restaurants/commerce-status',{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000)});
 check('CANONICAL_FLAGS_HTTP',f.status===200);let flags=await f.json();check('CANONICAL_FLAGS',flags.marketplaceCommerceEnabled===false&&flags.marketplaceTestCommerceEnabled===true);
 check('STRIPE_BALANCE_TEST',(await stripe('/balance')).livemode===false);
 phase='MONGO_CONNECT';await mongoose.connect(uri,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});assertTestDatabase(mongoose.connection.name);report('PASS MONGO_TEST_DB');
 phase='NAMESPACE_LOOKUP';
 const rows=await Order.find({notes:namespace}).select('_id user restaurant status paymentStatus stripePaymentIntentId stripeRefundId currency totalPrice stripeRestaurantTransferId stripeCourierTransferId').limit(2).lean();
 check('NAMESPACE_UNIQUE',rows.length===1);const o=rows[0];
 check('ORDER_DELIVERED',o.status==='Livrée');check('PAYMENT_STATE_VALID',['Payé','Remboursé'].includes(o.paymentStatus));check('PI_REFERENCE_PRESENT',/^pi_[A-Za-z0-9]+$/.test(o.stripePaymentIntentId||''));
 check('TRANSFER_REFS_ABSENT',!o.stripeRestaurantTransferId&&!o.stripeCourierTransferId);
 phase='FIXTURE_USER_LOOKUP';
 const u=await User.findOne({_id:o.user,email,role:'client'}).select('_id email role accountStatus stripeCustomerId stripeConnectAccountId').lean();
 check('CLIENT_EXACT_SYNTHETIC',Boolean(u&&eq(u._id,o.user)));check('CLIENT_CONNECT_ABSENT',!u.stripeConnectAccountId);
 report('OBSERVED STRIPE_CUSTOMER_PRESENT='+Boolean(u.stripeCustomerId));
 check('ONLY_ONE_ORDER_FOR_FIXTURE',await Order.countDocuments({user:u._id})===1);check('NO_IDENTITY_DOCS',await VerificationDocument.countDocuments({user:u._id})===0);
 let p=await stripe('/payment_intents/'+o.stripePaymentIntentId);
 check('PI_TEST',p.livemode===false);check('PI_SUCCEEDED',p.status==='succeeded');
 check('PI_ORDER_BINDING',eq(p.metadata?.orderId,o._id)&&eq(p.metadata?.userId,o.user)&&eq(p.metadata?.restaurantId,o.restaurant));
 check('PI_AMOUNT_CURRENCY',p.amount===Math.round(o.totalPrice*100)&&p.currency===o.currency.toLowerCase());
 check('CUSTOMER_REFERENCE_MATCH',/^cus_[A-Za-z0-9]+$/.test(u.stripeCustomerId||'')&&eq(p.customer,u.stripeCustomerId));
 const customer=await stripe('/customers/'+u.stripeCustomerId);
 check('CUSTOMER_TEST_EXACT',customer.livemode===false && customer.email===email && eq(customer.metadata?.userId,u._id)&&customer.metadata?.platform==='afroeat');
 const chargeId=typeof p.latest_charge==='string'?p.latest_charge:p.latest_charge?.id;
 check('CHARGE_REFERENCE_PRESENT',/^ch_[A-Za-z0-9]+$/.test(chargeId||''));
 const c=await stripe('/charges/'+chargeId);
 check('CHARGE_TEST_AND_BINDING',c.livemode===false&&eq(c.payment_intent,p.id)&&eq(c.customer,u.stripeCustomerId));
 check('CHARGE_PAID_AMOUNT',c.paid===true&&c.amount===p.amount&&c.currency===p.currency);
 const receiptPresent=typeof c.receipt_url==='string'&&c.receipt_url.startsWith('https://');
 report('OBSERVED RECEIPT_URL_PRESENT='+receiptPresent);
 const list=await stripe('/refunds?payment_intent='+encodeURIComponent(p.id)+'&limit=10');
 check('REFUND_LIST_COMPLETE',Array.isArray(list.data)&&list.has_more!==true);
 // Stripe Refund schema has no livemode property: mode comes from exact TEST balance/PI/charge/customer.
 // https://docs.stripe.com/api/refunds/object
 check('REFUNDS_NOT_LIVE_AND_EXACT_BOUND',list.data.every(r=>(r.livemode===undefined||r.livemode===false)&&eq(r.payment_intent,p.id)&&eq(r.charge,c.id)&&r.currency===p.currency));
 const counts={all:list.data.length,succeeded:list.data.filter(r=>r.status==='succeeded').length,pending:list.data.filter(r=>r.status==='pending'||r.status==='requires_action').length,failed:list.data.filter(r=>r.status==='failed'||r.status==='canceled').length};
 report('OBSERVED ORDER_STATUS='+o.status+' PAYMENT_STATUS='+o.paymentStatus+' TOTAL_MINOR='+p.amount+' CURRENCY='+p.currency+' REFUNDED_MINOR='+c.amount_refunded+' REFUNDS_ALL='+counts.all+' SUCCEEDED='+counts.succeeded+' PENDING='+counts.pending+' FAILED='+counts.failed+' DB_REFUND_REF_PRESENT='+Boolean(o.stripeRefundId)+' REFUND_LIVEMODE_PROPERTY_PRESENT='+(list.data.some(r=>Object.hasOwn(r,'livemode'))));
 check('ONE_ALREADY_SUCCEEDED_FULL_REFUND',counts.all===1&&counts.succeeded===1&&list.data[0].amount===p.amount&&c.amount_refunded===p.amount&&c.refunded===true);
 check('DB_REFUND_REFERENCE_MATCH',eq(o.stripeRefundId,list.data[0].id));check('DB_REFUNDED',o.paymentStatus==='Remboursé');
 report('PASS existing exact full TEST refund confirmed; no new refund or provider mutation');
 // Re-attest environment and re-read the exact namespace before local TEST anonymization.
 phase='QA_RECHECK';await assertTestApiReady(API,token);assertTestDatabase(mongoose.connection.name);
 const fresh=await Order.findOne({_id:o._id,notes:namespace,user:u._id,status:'Livrée',paymentStatus:'Remboursé',stripeRefundId:list.data[0].id}).select('_id user').lean();
 check('EXACT_TERMINAL_ORDER_RECHECK',Boolean(fresh));check('NO_OTHER_OR_ACTIVE_ORDERS',await Order.countDocuments({user:u._id})===1&&await Order.countDocuments({user:u._id,status:{$in:ACTIVE_ORDER_STATUSES}})===0);
 check('NO_IDENTITY_DOCS_RECHECK',await VerificationDocument.countDocuments({user:u._id})===0);
 check('CLIENT_ACTIVE_FIXTURE',u.accountStatus==='active');
 const fields=buildAnonymizedFields(u._id,'Qa!A1'+crypto.randomBytes(32).toString('hex'));fields.password=await bcrypt.hash(fields.password,12);fields.passwordChangedAt=new Date();fields.favoriteRestaurants=[];fields.stripeCustomerId='';fields.stripeConnectAccountId='';
 phase='EXACT_DB_ANONYMIZE';const result=await User.updateOne({_id:u._id,email,role:'client',accountStatus:'active',stripeCustomerId:customer.id,stripeConnectAccountId:{$in:['',null]}},{$set:fields});
 check('ONE_EXACT_SYNTHETIC_CLIENT_UPDATED',result.modifiedCount===1);
 const checked=await User.findById(u._id).select('accountStatus email phone address pushToken stripeCustomerId stripeConnectAccountId').lean();
 check('ANONYMIZED_LOCAL_CLIENT',checked.accountStatus==='deleted'&&checked.email===fields.email&&!checked.phone&&!checked.address&&!checked.pushToken&&!checked.stripeCustomerId&&!checked.stripeConnectAccountId);
 report('PASS COMPLETE one existing TEST transaction delivered/refunded; local client anonymized, Stripe customer retained, no Stripe mutation');
}
main().catch(e=>{report('STOP '+phase+' '+(e?.code==='ERR_ASSERTION'?'ASSERTION':'ERROR')+'; no automatic retry');process.exitCode=1;}).finally(async()=>{await mongoose.disconnect().catch(()=>{});});
