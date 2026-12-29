'use strict';
const {createHash}=require('node:crypto');
const {readLiveRecipient,readLivePlatform,idOf,objectId}=require('./livePayoutEligibility');
const {isRealProduction,isLiveRestaurantListed}=require('./runtimeEnvironment');
const KINDS=[
 {kind:'restaurant',earning:'restaurantEarning',field:'stripeRestaurantTransferId',attempt:'liveRestaurantTransferAttemptAt'},
 {kind:'courier',earning:'driverEarning',field:'stripeCourierTransferId',attempt:'liveCourierTransferAttemptAt'},
];
const PRIVATE_SELECT='+livePayoutPlanHash +liveRestaurantTransferAttemptAt +liveCourierTransferAttemptAt';
const fail=code=>{throw Object.assign(new Error('Contrôle du versement LIVE requis ('+code+').'),{code});};
const groupName=id=>'afroeat_order_'+id;
const safeOrder=o=>o&&o.status==='Livrée'&&o.paymentStatus==='Payé'&&o.marketplaceSplitCalculated===true&&
 ['card','stripe_checkout'].includes(o.paymentMethod)&&['pending','processing','reconciliation_required'].includes(o.payoutStatus)&&
 !o.stripeDisputeLostAt&&(!o.stripeDisputeId||!!o.stripeDisputeClosedAt)&&Number(o.stripeAmountRefunded||0)===0;
const safetyFilter=o=>({_id:o._id,status:'Livrée',paymentStatus:'Payé',marketplaceSplitCalculated:true,paymentMethod:{$in:['card','stripe_checkout']},
 payoutStatus:{$in:['pending','processing','reconciliation_required']},stripeDisputeLostAt:null,stripeAmountRefunded:{$in:[0,null]},
 user:idOf(o.user),restaurant:idOf(o.restaurant),deliveryPerson:idOf(o.deliveryPerson)||null,restaurantEarning:o.restaurantEarning,driverEarning:o.driverEarning,totalPrice:o.totalPrice,currency:o.currency,stripePaymentIntentId:o.stripePaymentIntentId,
 $and:[{$or:[{stripeDisputeId:{$in:[null,'']}},{stripeDisputeClosedAt:{$ne:null}}]}]});
const digest=plan=>createHash('sha256').update(JSON.stringify(plan)).digest('hex');
const matchesTransfer=(t,recipient,plan)=>Boolean(t?.object==='transfer'&&/^tr_[A-Za-z0-9]+$/.test(String(t.id||''))&&t.livemode===true&&
 t.amount===recipient.amountMinor&&t.currency===plan.currency&&idOf(t.destination)===recipient.destination&&
 idOf(t.source_transaction)===plan.chargeId&&t.transfer_group===groupName(plan.orderId)&&
 t.metadata?.orderId===plan.orderId&&t.metadata?.payoutType===recipient.kind&&t.metadata?.platform==='afroeat'&&
 t.reversed===false&&t.amount_reversed===0);
async function readGroup(stripe,plan){
 const result=await stripe.transfers.list({transfer_group:groupName(plan.orderId),limit:100});
 if(result?.object!=='list'||!Array.isArray(result.data)||result.has_more!==false||result.data.length>plan.recipients.length)fail('TRANSFER_GROUP_INCOMPLETE');
 const found={};
 for(const transfer of result.data){
  const recipient=plan.recipients.find(r=>r.kind===transfer?.metadata?.payoutType);
  if(!recipient||found[recipient.kind]||!matchesTransfer(transfer,recipient,plan))fail('TRANSFER_GROUP_MISMATCH');
  found[recipient.kind]=transfer;
 }
 return found;
}
async function readPlan({Order,Restaurant,User,stripe,orderId,toStripeAmount,validatePayoutPaymentIntent,env}){
 const order=await Order.findById(orderId).select(PRIVATE_SELECT);
 if(!safeOrder(order)||!objectId(order._id)||!order.stripePaymentIntentId)fail('ORDER_NOT_ELIGIBLE');
 const restaurantId=idOf(order.restaurant);
 if(!objectId(restaurantId)||!isLiveRestaurantListed(restaurantId,env))fail('RESTAURANT_NOT_LISTED');
 const recipients=[];
 for(const spec of KINDS){
  const amount=order[spec.earning];
  if(typeof amount!=='number'||!Number.isFinite(amount)||amount<0)fail('INVALID_SPLIT');
  if(amount===0){if(order[spec.field])fail('UNEXPECTED_TRANSFER');continue;}
  const amountMinor=toStripeAmount(amount,order.currency);
  if(!amountMinor)fail('INVALID_SPLIT');
  let ownerId;
  if(spec.kind==='restaurant'){
   const restaurant=await Restaurant.findById(restaurantId).select('_id owner isActive businessType').lean();
   if(!restaurant||restaurant.isActive!==true||restaurant.businessType!=='restaurant'||!objectId(restaurant.owner))fail('RESTAURANT_LINK_INVALID');
   ownerId=idOf(restaurant.owner);
  }else{ownerId=idOf(order.deliveryPerson);if(!objectId(ownerId))fail('COURIER_LINK_INVALID');}
  const user=await User.findById(ownerId).select('_id role accountStatus isIdentityVerified isWorkAuthorized countryCode stripeConnectAccountId').lean();
  if(idOf(user?._id)!==ownerId)fail('OWNER_LINK_MISMATCH');
  const recipient=await readLiveRecipient({user,kind:spec.kind,stripe,env});
  if(!recipient)fail('BENEFICIARY_NOT_ATTESTED');
  recipients.push({kind:spec.kind,...recipient,amountMinor});
 }
 if(new Set(recipients.map(r=>r.destination)).size!==recipients.length)fail('BENEFICIARY_DUPLICATE');
 const platform=await readLivePlatform(stripe,env);
 if(!platform||recipients.some(r=>r.destination===platform.id))fail('PLATFORM_ACCOUNT_NOT_ATTESTED');
 const intent=await stripe.paymentIntents.retrieve(order.stripePaymentIntentId,{expand:['latest_charge']});
 const check=validatePayoutPaymentIntent(order,intent);
 if(!check.valid||intent.livemode!==true)fail('PAYMENT_MISMATCH');
 const charge=typeof intent.latest_charge==='string'?await stripe.charges.retrieve(check.chargeId):intent.latest_charge;
 const total=toStripeAmount(order.totalPrice,order.currency);
 const currency=String(order.currency||'').toLowerCase();
 if(!charge||charge.id!==check.chargeId||idOf(charge.payment_intent)!==intent.id||charge.livemode!==true||
  charge.paid!==true||charge.captured!==true||charge.refunded!==false||charge.disputed!==false||charge.amount_refunded!==0||
  !total||intent.amount_received!==total||charge.amount!==total||charge.amount_captured!==total||charge.currency!==currency||
  recipients.reduce((sum,r)=>sum+r.amountMinor,0)>total)fail('CHARGE_NOT_ATTESTED');
 // Current flow is platform separate charges and transfers, not destination/OBO.
 // on_behalf_of is a documented nullable v1 field on both PI and Charge.
 if(intent.on_behalf_of!==null||charge.on_behalf_of!==null||intent.transfer_data!=null||charge.transfer_data!==null)fail('SEPARATE_CHARGE_NOT_ATTESTED');
 const plan={orderId:idOf(order._id),userId:idOf(order.user),paymentIntentId:intent.id,chargeId:check.chargeId,currency,platformId:platform.id,platformCountry:platform.country,recipients};
 return {order,plan,hash:digest(plan)};
}
function assertStoredRefs(order,plan,found){
 for(const spec of KINDS){
  if(order[spec.field]&&found[spec.kind]?.id!==order[spec.field])fail('SAVED_TRANSFER_MISMATCH');
  if(!plan.recipients.some(r=>r.kind===spec.kind)&&found[spec.kind])fail('UNEXPECTED_TRANSFER');
 }
}
async function storeTransfer({Order,recordTransfer,unixToDate},fresh,recipient,transfer){
 const spec=KINDS.find(k=>k.kind===recipient.kind);
 // Persist provider reference even if ledger write fails: refund/reversal must
 // still be able to find the real movement. No following transfer on ledger error.
 let ledger;
 try{ledger=await recordTransfer(fresh.order,recipient.kind,transfer.id,{amountMinor:recipient.amountMinor,occurredAt:unixToDate(transfer.created)});}catch{ledger={status:'error'};}
 const saved=await Order.findOneAndUpdate({_id:fresh.order._id,livePayoutPlanHash:fresh.hash,[spec.field]:{$in:[null,transfer.id]}},
  {$set:{[spec.field]:transfer.id,payoutUpdatedAt:new Date()}},{new:true});
 if(!saved)fail('TRANSFER_REFERENCE_CONFLICT');
 if(!['recorded','duplicate'].includes(ledger?.status))fail('TRANSFER_LEDGER_UNCONFIRMED');
}
async function performLiveDeliveredPayouts(deps){
 const {Order,stripe,orderId,env=process.env}=deps;
 if(!isRealProduction(env))fail('NOT_LIVE');
 let fresh=await readPlan({...deps,env});
 let found=await readGroup(stripe,fresh.plan);
 assertStoredRefs(fresh.order,fresh.plan,found);
 const initialHash=fresh.hash;
 if(!fresh.order.livePayoutPlanHash){
  // Existing historical uncertain attempt: only recover if all expected
  // transfers are independently present and match. Never blindly replay.
  const untouched=fresh.order.payoutStatus==='pending'&&fresh.order.payoutUpdatedAt==null&&
   KINDS.every(k=>!fresh.order[k.field]&&!fresh.order[k.attempt])&&Object.keys(found).length===0;
  const complete=fresh.plan.recipients.length>0&&fresh.plan.recipients.every(r=>found[r.kind]);
  if(!untouched&&!complete)fail('LEGACY_ATTEMPT_UNCERTAIN');
  const initialized=await Order.findOneAndUpdate({...safetyFilter(fresh.order),livePayoutPlanHash:null},
   {$set:{livePayoutPlanHash:initialHash,payoutStatus:'processing',payoutUpdatedAt:new Date()}},{new:true});
  if(!initialized)fail('PAYOUT_PLAN_CONFLICT');
 }else if(fresh.order.livePayoutPlanHash!==initialHash)fail('PAYOUT_PLAN_CHANGED');
 for(const kind of ['restaurant','courier']){
  // Both actual recipients, payment, and prior transfers are refreshed before
  // every new movement, including when the other recipient was already paid.
  fresh=await readPlan({...deps,env});
  if(fresh.hash!==initialHash||fresh.order.livePayoutPlanHash!==initialHash)fail('PAYOUT_PLAN_CHANGED');
  found=await readGroup(stripe,fresh.plan);
  assertStoredRefs(fresh.order,fresh.plan,found);
  const recipient=fresh.plan.recipients.find(r=>r.kind===kind);
  if(!recipient)continue;
  if(found[kind]){await storeTransfer(deps,fresh,recipient,found[kind]);continue;}
  const spec=KINDS.find(k=>k.kind===kind);
  // Atomic one-time attempt fence. If a process crashes after reserve, only
  // a matching provider transfer can be recovered; no replay after unknown
  // transport outcome or Stripe's idempotency retention window.
  const attempted=await Order.findOneAndUpdate({...safetyFilter(fresh.order),livePayoutPlanHash:initialHash,
    [spec.field]:null,[spec.attempt]:null},{$set:{[spec.attempt]:new Date(),payoutStatus:'processing',payoutUpdatedAt:new Date()}},{new:true});
  if(!attempted)fail('TRANSFER_ATTEMPT_UNCERTAIN');
  const transfer=await stripe.transfers.create({amount:recipient.amountMinor,currency:fresh.plan.currency,destination:recipient.destination,
    source_transaction:fresh.plan.chargeId,transfer_group:groupName(fresh.plan.orderId),
    metadata:{orderId:fresh.plan.orderId,payoutType:kind,platform:'afroeat'}},
    {idempotencyKey:'afroeat_'+kind+'_transfer_'+fresh.plan.orderId});
  if(!matchesTransfer(transfer,recipient,fresh.plan))fail('TRANSFER_RESPONSE_MISMATCH');
  await storeTransfer(deps,fresh,recipient,transfer);
 }
 fresh=await readPlan({...deps,env});
 if(fresh.hash!==initialHash||fresh.order.livePayoutPlanHash!==initialHash)fail('PAYOUT_PLAN_CHANGED');
 found=await readGroup(stripe,fresh.plan);
 assertStoredRefs(fresh.order,fresh.plan,found);
 if(!fresh.plan.recipients.every(r=>found[r.kind]))fail('TRANSFER_GROUP_UNCONFIRMED');
 const status=fresh.plan.recipients.length?'transferred':'not_applicable';
 const final=await Order.findOneAndUpdate({...safetyFilter(fresh.order),livePayoutPlanHash:initialHash},{$set:{payoutStatus:status,payoutError:'',payoutUpdatedAt:new Date()}},{new:true});
 if(!final)fail('PAYOUT_FINALIZE_CONFLICT');
 return {success:true,payoutStatus:status};
}
module.exports={performLiveDeliveredPayouts,matchesTransfer,readGroup,readPlan};
