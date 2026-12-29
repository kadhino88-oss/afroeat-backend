'use strict';
const DOC_CROSS_BORDER=new Set('AT AU BE BG CA CH CY CZ DE DK EE ES FI FR GB GR HR HU IE IT LI LT LU LV MT NL NO PL PT RO SE SG SI SK US'.split(' '));
const idOf=v=>{
 if(typeof v==='string')return v;
 if(v&&typeof v.toHexString==='function')return v.toHexString();
 if(v?._id&&v._id!==v)return idOf(v._id);
 return typeof v?.id==='string'?v.id:'';
};
const objectId=v=>/^[a-f0-9]{24}$/i.test(idOf(v));
const accountId=v=>/^acct_[A-Za-z0-9]+$/.test(String(v||''));
const countryAllowed=(value,env=process.env)=>{
 const c=String(value||'').trim().toUpperCase(),p=String(env.STRIPE_PLATFORM_COUNTRY||'').trim().toUpperCase();
 const list=key=>String(env[key]||'').split(',').map(v=>v.trim().toUpperCase()).filter(Boolean);
 return /^[A-Z]{2}$/.test(c)&&/^[A-Z]{2}$/.test(p)&&list('STRIPE_CONNECT_COUNTRIES').includes(c)&&
  (c===p||(DOC_CROSS_BORDER.has(c)&&DOC_CROSS_BORDER.has(p)&&list('STRIPE_CONNECT_CROSS_BORDER_COUNTRIES').includes(c)));
};
const isCrossBorder=(country,env)=>country!==String(env.STRIPE_PLATFORM_COUNTRY||'').trim().toUpperCase();
const fullAgreement=a=>a?.tos_acceptance?.service_agreement==='full'&&Number.isSafeInteger(a.tos_acceptance.date)&&a.tos_acceptance.date>0;
// Current integration is Accounts v1 Express, controlled by the platform.
// Stripe docs: standard cross-border payouts require a full agreement. v1
// tos_acceptance.service_agreement is optional; absent/recipient is NOT evidence.
// Do not infer from capability or future v2 account shape.
const validLiveRecipient=(user,kind,account,env=process.env)=>{
 const id=String(user?.stripeConnectAccountId||''),country=String(user?.countryCode||'').trim().toUpperCase();
 return objectId(user?._id)&&user?.role===(kind==='restaurant'?'restaurant':'livreur')&&user.accountStatus==='active'&&
  user.isIdentityVerified===true&&user.isWorkAuthorized===true&&accountId(id)&&countryAllowed(country,env)&&
  account?.object==='account'&&account.type==='express'&&account.id===id&&account.country===country&&
  account.metadata?.userId===idOf(user._id)&&account.metadata?.platform==='afroeat'&&
  account.details_submitted===true&&account.payouts_enabled===true&&account.capabilities?.transfers==='active'&&
  account.controller?.type==='application'&&account.controller?.is_controller===true&&
  account.controller?.stripe_dashboard?.type==='express'&&account.controller?.requirement_collection==='stripe'&&
  account.controller?.losses?.payments==='application'&&
  Array.isArray(account.requirements?.currently_due)&&account.requirements.currently_due.length===0&&
  Array.isArray(account.requirements?.past_due)&&account.requirements.past_due.length===0&&
  account.requirements.disabled_reason===null&&(!isCrossBorder(country,env)||fullAgreement(account));
};
async function readLiveRecipient({user,kind,stripe,env=process.env}){
 if(!user||!objectId(user._id)||user.role!==(kind==='restaurant'?'restaurant':'livreur')||user.accountStatus!=='active'||
  user.isIdentityVerified!==true||user.isWorkAuthorized!==true||!accountId(user.stripeConnectAccountId)||!countryAllowed(user.countryCode,env))return null;
 try{
  const account=await stripe.accounts.retrieve(user.stripeConnectAccountId);
  if(!validLiveRecipient(user,kind,account,env))return null;
  return {ownerId:idOf(user._id),destination:account.id,country:account.country,crossBorder:isCrossBorder(account.country,env)};
 }catch{return null;}
}
async function readLivePlatform(stripe,env=process.env){
 try{
  // Stripe SDK v1 documents retrieve(null) as GET /v1/account (own account).
  const account=await stripe.accounts.retrieve(null);
  const expected=String(env.STRIPE_PLATFORM_COUNTRY||'').trim().toUpperCase();
  if(account?.object!=='account'||!accountId(account.id)||account.country!==expected||
    account.details_submitted!==true||account.charges_enabled!==true)return null;
  return {id:account.id,country:account.country};
 }catch{return null;}
}
module.exports={readLivePlatform,countryAllowed,isCrossBorder,fullAgreement,validLiveRecipient,readLiveRecipient,idOf,objectId};
