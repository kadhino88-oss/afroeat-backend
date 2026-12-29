'use strict';

/**
 * Offre AFROEAT pour les partenaires — pensée pour une plateforme qui démarre sans trésorerie :
 * AFROEAT ne verse jamais plus que ce que le client a payé.
 *
 * - Restaurant livré par AFROEAT : commission standard (MARKETPLACE_RATES_JSON, 15 %).
 * - Restaurant qui livre lui-même : 8 % seulement (il garde 100 % des frais de livraison).
 * - 30 premiers jours après la première activation commerciale : commission AFROEAT de lancement à 2,5 %.
 * - Livreur : minimum garanti par course (3,50 € / 4 CHF). Les frais de livraison payés par le
 *   client ne descendent jamais sous ce minimum, et la part du livreur est relevée jusqu'au minimum
 *   sur la part plateforme des frais de livraison — jamais au-delà des frais encaissés.
 */
const SELF_DELIVERY_COMMISSION_BPS = 800;
const FIRST_MONTH_COMMISSION_BPS = 250;
const FIRST_MONTH_DAYS = 30;
const COURIER_MINIMUM = { EUR: 3.5, CHF: 4 };

const DAY_MS = 24 * 60 * 60 * 1000;

// Only BSON Date values from the authoritative activation record are accepted.
// Catalogue creation, supplied timestamps, nulls, invalid or future dates do not qualify.
const activationTime = value => value instanceof Date ? value.getTime() : NaN;
const isCommercialActivated = (restaurant, now = Date.now()) => {
  const start = activationTime(restaurant?.commercialActivatedAt);
  return Number.isFinite(start) && start > 0 && Number.isFinite(now) && now >= start;
};
const isInFirstMonth = (restaurant, now = Date.now()) =>
  isCommercialActivated(restaurant, now) &&
  now - activationTime(restaurant.commercialActivatedAt) < FIRST_MONTH_DAYS * DAY_MS;

// Mongo evaluates $$NOW in UTC on the same read as the raw, uncast activation date.
const readPartnerOfferClock = async (Restaurant, restaurantId) => {
  const [row] = await Restaurant.aggregate([
    { $match: { _id: restaurantId } },
    { $project: { _id: 0, commercialActivatedAt: 1, offerNow: '$$NOW' } },
  ]);
  const now = activationTime(row?.offerNow);
  if (!row || !Number.isFinite(now) || now <= 0) throw Error('PARTNER_OFFER_CLOCK_UNAVAILABLE');
  return { commercialActivatedAt: row.commercialActivatedAt, now };
};
const ratesForOfferClock = (rates, clock, selfDelivery) =>
  ratesForRestaurant(rates, { commercialActivatedAt: clock.commercialActivatedAt, selfDelivery }, clock.now);

/** Commission appliquée à ce restaurant (en points de base), jamais au-dessus du taux configuré. */
const resolveCommissionBps = (baseBps, restaurant, now = Date.now()) => {
  const base = Number.isInteger(baseBps) ? baseBps : 0;
  if (isInFirstMonth(restaurant, now)) return Math.min(base, FIRST_MONTH_COMMISSION_BPS);
  if (restaurant?.selfDelivery === true) return Math.min(base, SELF_DELIVERY_COMMISSION_BPS);
  return base;
};

/** Taux effectifs pour ce restaurant à partir des taux configurés pour la devise. */
const ratesForRestaurant = (rates, restaurant, now = Date.now()) => {
  if (!rates) return rates;
  return { ...rates, commissionBps: resolveCommissionBps(rates.commissionBps, restaurant, now) };
};

const courierMinimumFor = (currency) => COURIER_MINIMUM[String(currency || '').toUpperCase()] || 0;

/** Frais de livraison facturés : jamais sous le minimum livreur quand AFROEAT livre. */
const floorDeliveryFee = (fee, currency, selfDelivery) => {
  const value = Number(fee) || 0;
  if (selfDelivery) return value;
  return Math.max(value, courierMinimumFor(currency));
};

const offerSummary = () => ({
  selfDeliveryCommissionPercent: SELF_DELIVERY_COMMISSION_BPS / 100,
  firstMonth: { days: FIRST_MONTH_DAYS, commissionPercent: FIRST_MONTH_COMMISSION_BPS / 100 },
  courierMinimumPerDelivery: { ...COURIER_MINIMUM },
  tipsToCourierPercent: 100,
});

module.exports = {
  SELF_DELIVERY_COMMISSION_BPS,
  FIRST_MONTH_COMMISSION_BPS,
  FIRST_MONTH_DAYS,
  COURIER_MINIMUM,
  isCommercialActivated,
  isInFirstMonth,
  readPartnerOfferClock,
  ratesForOfferClock,
  resolveCommissionBps,
  ratesForRestaurant,
  courierMinimumFor,
  floorDeliveryFee,
  offerSummary,
};
