'use strict';
const {isRealProduction,isLiveCommerceOpen,isLiveRestaurantListed,isVerifiedRestaurantOwner}=require('./runtimeEnvironment');
const isObjectId=(v)=>/^[a-f0-9]{24}$/i.test(String(v||''));
const countryAllowed=(value,env)=>{
 const c=String(value||'').trim().toUpperCase(),p=String(env.STRIPE_PLATFORM_COUNTRY||'').trim().toUpperCase();
 const list=(key)=>String(env[key]||'').split(',').map(v=>v.trim().toUpperCase()).filter(Boolean);
 return /^[A-Z]{2}$/.test(c)&&/^[A-Z]{2}$/.test(p)&&list('STRIPE_CONNECT_COUNTRIES').includes(c)&&(c===p||list('STRIPE_CONNECT_CROSS_BORDER_COUNTRIES').includes(c));
};
const deny=()=>false;
// Read-only fresh validation. Do not infer merchant readiness from the platform's
// own Stripe account, stale local flags, opening hours, or a public listing.
// Only the selected, active, verified owner with an eligible, bound connected
// recipient can create a new live order or collect real money.
async function validateLiveMerchantSettlement({restaurantId,Restaurant,User,stripe,env=process.env}) {
 if(!isRealProduction(env))return true;
 if(!isLiveCommerceOpen(env)||!isObjectId(restaurantId)||!isLiveRestaurantListed(restaurantId,env)||!stripe)return deny();
 try {
  const restaurant=await Restaurant.findById(restaurantId).select('_id owner isActive businessType').lean();
  if(!restaurant||restaurant.isActive!==true||restaurant.businessType!=='restaurant'||!isObjectId(restaurant.owner))return deny();
  const owner=await User.findById(restaurant.owner).select('_id role accountStatus isIdentityVerified isWorkAuthorized countryCode stripeConnectAccountId').lean();
  const id=String(owner?.stripeConnectAccountId||'');
  if(!isVerifiedRestaurantOwner(owner)||!/^acct_[A-Za-z0-9]+$/.test(id)||!countryAllowed(owner.countryCode,env))return deny();
  const a=await stripe.accounts.retrieve(id);
  return Boolean(a?.id===id&&a.details_submitted===true&&a.payouts_enabled===true&&
    a.capabilities?.transfers==='active'&&a.country===String(owner.countryCode).toUpperCase()&&
    a.metadata?.userId===String(owner._id)&&a.metadata?.platform==='afroeat'&&
    a.controller?.losses?.payments==='application'&&
    Array.isArray(a.requirements?.currently_due)&&a.requirements.currently_due.length===0&&
    Array.isArray(a.requirements?.past_due)&&a.requirements.past_due.length===0&&
    a.requirements.disabled_reason===null);
 }catch{return deny();}
}
module.exports={validateLiveMerchantSettlement,countryAllowed};
