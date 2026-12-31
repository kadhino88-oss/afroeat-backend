'use strict';
const {isRealProduction,isLiveCommerceOpen,isLiveRestaurantListed}=require('./runtimeEnvironment');
const {isCommercialActivated}=require('./partnerOffer');
const {countryAllowed,objectId:isObjectId,readLiveRecipient,readLivePlatform}=require('./livePayoutEligibility');
const deny=()=>false;
// Read-only fresh validation. Do not infer merchant readiness from the platform's
// own Stripe account, stale local flags, opening hours, or a public listing.
// Only the selected, active, verified owner with an eligible, bound connected
// recipient can create a new live order or collect real money.
async function checkMerchantSettlement({restaurantId,Restaurant,User,stripe,env=process.env}, requireActivation) {
 if(!isRealProduction(env))return true;
 if(!isLiveCommerceOpen(env)||!isObjectId(restaurantId)||!isLiveRestaurantListed(restaurantId,env)||!stripe)return deny();
 try {
  const restaurant=await Restaurant.findById(restaurantId).select('_id owner isActive businessType commercialActivatedAt').lean();
  if(!restaurant||restaurant.isActive!==true||restaurant.businessType!=='restaurant'||!isObjectId(restaurant.owner))return deny();
  if(requireActivation&&!isCommercialActivated(restaurant))return deny();
  const owner=await User.findById(restaurant.owner).select('_id role accountStatus isIdentityVerified isWorkAuthorized countryCode stripeConnectAccountId').lean();
  const recipient=await readLiveRecipient({user:owner,kind:'restaurant',stripe,env});
  if(!recipient)return false;
  const platform=await readLivePlatform(stripe,env);
  return Boolean(platform&&platform.id!==recipient.destination);
 }catch{return deny();}
}
// Only the dedicated first activation path can check readiness BEFORE the stamp.
const validateLiveMerchantSettlement = deps => checkMerchantSettlement(deps,true);
const validateLiveMerchantActivationReadiness = deps => checkMerchantSettlement(deps,false);
module.exports={validateLiveMerchantSettlement,validateLiveMerchantActivationReadiness,countryAllowed};
