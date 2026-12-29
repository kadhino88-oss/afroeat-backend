'use strict';

const { isRealProduction, isLiveCommerceOpen, isLiveRestaurantListed } = require('./runtimeEnvironment');
const { OFFICIAL_DATABASE } = require('./officialDatabase');
const { isCommercialActivated } = require('./partnerOffer');
const { validateLiveMerchantActivationReadiness } = require('./liveMerchantSettlement');
const { isRestaurantOpenNow } = require('./openingHours');
const { loadMarketplaceRates } = require('../config/marketplaceRates');
const { objectId } = require('./livePayoutEligibility');

const deny = code => ({ ok: false, code });
const activated = (date, created) => ({ ok: true, commercialActivatedAt: date, created });
const hasOwn = (doc, key) => Object.prototype.hasOwnProperty.call(doc, key);
const positionReady = r => {
  const lat = r.location?.latitude ?? r.latitude;
  const lon = r.location?.longitude ?? r.longitude;
  return typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat) && Number.isFinite(lon)
    && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
};

// Only called after dedicated admin authorization and all live readiness checks.
// Direct collection access is intentional: ordinary Mongoose writes cannot
// change the immutable field. The Mongo server owns the timestamp; CAS protects
// first activation from concurrent requests, generic editing and reopenings.
async function recordFirstCommercialActivation({ Restaurant, restaurant, actorId }) {
  const filter = {
    _id: restaurant._id,
    owner: restaurant.owner,
    isActive: true,
    isOpen: true,
    businessType: 'restaurant',
    updatedAt: restaurant.updatedAt ?? null,
    commercialActivatedAt: { $exists: false },
    commercialActivatedBy: { $exists: false },
  };
  const updated = await Restaurant.collection.findOneAndUpdate(filter, {
    $currentDate: { commercialActivatedAt: true, updatedAt: true },
    $set: { commercialActivatedBy: actorId },
  }, { returnDocument: 'after', projection: { commercialActivatedAt: 1 }, writeConcern: { w: 'majority' } });
  if (updated && isCommercialActivated(updated)) return activated(updated.commercialActivatedAt, true);
  const current = await Restaurant.collection.findOne({ _id: restaurant._id, owner: restaurant.owner, isActive: true, isOpen: true, businessType: 'restaurant' },
    { projection: { commercialActivatedAt: 1 } });
  if (current && isCommercialActivated(current)) return activated(current.commercialActivatedAt, false);
  return deny('ACTIVATION_CHANGED');
}

async function activateCommercialPartner({ Restaurant, User, MenuItem, Order, stripe, orderSafetyReady, restaurantId, actorId, env=process.env }) {
  if (!objectId(restaurantId) || !objectId(actorId)) return deny('INVALID_ACTIVATION_REQUEST');
  // This path never opens global commerce, chooses the merchants, or activates
  // sandbox fixtures. The actual selected deployment must already be eligible.
  if (!isRealProduction(env) || !isLiveCommerceOpen(env) || !isLiveRestaurantListed(restaurantId, env)) return deny('COMMERCIAL_ACTIVATION_CLOSED');
  if (Restaurant.db?.readyState !== 1 || Restaurant.db.name !== OFFICIAL_DATABASE ||
      User.db !== Restaurant.db || Order.db !== Restaurant.db || MenuItem.db !== Restaurant.db) return deny('ACTIVATION_DATABASE_NOT_READY');
  if (!(await orderSafetyReady({fresh:true}))) return deny('ACTIVATION_ORDER_SAFETY_NOT_READY');

  const restaurant = await Restaurant.collection.findOne({ _id: restaurantId }, { projection: {
    owner: 1, businessType: 1, isActive: 1, isOpen: 1, openingHours: 1, updatedAt: 1, currency: 1,
    latitude: 1, longitude: 1, location: 1, commercialActivatedAt: 1, commercialActivatedBy: 1,
  } });
  if (!restaurant || restaurant.isActive !== true || restaurant.isOpen !== true || restaurant.businessType !== 'restaurant' ||
      !objectId(restaurant.owner) || !isRestaurantOpenNow(restaurant) || !positionReady(restaurant)) return deny('ACTIVATION_RESTAURANT_NOT_READY');
  if (!loadMarketplaceRates(env.MARKETPLACE_RATES_JSON)[String(restaurant.currency || '').toUpperCase()]) return deny('ACTIVATION_RATES_NOT_READY');

  const existing = isCommercialActivated(restaurant);
  if (!existing && (hasOwn(restaurant,'commercialActivatedAt') || hasOwn(restaurant,'commercialActivatedBy'))) return deny('ACTIVATION_RECORD_INVALID');
  if (!(await MenuItem.exists({restaurant: restaurant._id, available: true}))) return deny('ACTIVATION_MENU_NOT_READY');
  if (!(await validateLiveMerchantActivationReadiness({restaurantId, Restaurant, User, stripe, env}))) return deny('ACTIVATION_SETTLEMENT_NOT_READY');
  if (existing) return activated(restaurant.commercialActivatedAt, false);

  // No guess from createdAt or an old order. A restaurant with any historical
  // orders in the official DB needs separately reviewed evidence/migration.
  if (await Order.exists({restaurant: restaurant._id})) return deny('ACTIVATION_HISTORY_REVIEW_REQUIRED');
  return recordFirstCommercialActivation({Restaurant,restaurant,actorId});
}

module.exports = {activateCommercialPartner,recordFirstCommercialActivation,positionReady};
