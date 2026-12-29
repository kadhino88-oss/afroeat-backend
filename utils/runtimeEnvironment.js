'use strict';

const { isCommercialActivated } = require('./partnerOffer');
const { loadMarketplaceRates } = require('../config/marketplaceRates');
const hasValidMarketplaceRates = (raw) => {
  try { return Object.keys(loadMarketplaceRates(raw ?? '')).length > 0; } catch { return false; }
};

/**
 * Environnement d'exécution et garde-fous « marketplace ».
 *
 * En production, la prise de commande et le paiement par carte restent verrouillés (fail-closed)
 * tant que l'ouverture n'a pas été décidée explicitement par le propriétaire.
 *
 * Un environnement de TEST (staging) lève ces verrous seulement si DEUX conditions sont réunies :
 *   1. AFROEAT_ENV=staging ;
 *   2. la clé Stripe est une clé de TEST (sk_test_ / rk_test_) → aucun paiement réel possible.
 *
 * La VRAIE production s'ouvre seulement si TOUT ceci est réuni (sinon elle reste verrouillée) :
 *   1. AFROEAT_LIVE_COMMERCE=open (décision explicite, réversible en retirant la variable) ;
 *   2. une clé Stripe réelle (sk_live_ / rk_live_) ;
 *   3. le secret du webhook Stripe (sans lui, les paiements ne seraient jamais confirmés) ;
 *   4. les taux de commission (MARKETPLACE_RATES_JSON) ;
 *   5. le règlement automatique Connect réellement activé et les pays configurés.
 * Le statut frais du compte bénéficiaire est contrôlé avant chaque nouveau paiement.
 * Le paiement à la livraison reste désactivé en vraie production (pas de registre de collecte).
 */
const isStripeTestKey = (env = process.env) =>
  /^(sk|rk)_test_/.test(String(env.STRIPE_SECRET_KEY || ''));

const isStripeLiveKey = (env = process.env) =>
  /^(sk|rk)_live_/.test(String(env.STRIPE_SECRET_KEY || ''));

const isStagingSandbox = (env = process.env) =>
  String(env.AFROEAT_ENV || '').trim().toLowerCase() === 'staging' && isStripeTestKey(env);

/** Vrai en production réelle (argent réel possible), que le commerce soit ouvert ou non. */
const isRealProduction = (env = process.env) =>
  env.NODE_ENV === 'production' && !isStagingSandbox(env);

// Align the public gate with the actual payout implementation (sk_live only).
// A marketplace must not advertise payment when settlement is explicitly off.
const hasLiveSettlementConfiguration = (env = process.env) => {
  const country = String(env.STRIPE_PLATFORM_COUNTRY || '').trim().toUpperCase();
  const countries = String(env.STRIPE_CONNECT_COUNTRIES || '').split(',').map(v=>v.trim().toUpperCase()).filter(Boolean);
  return String(env.STRIPE_CONNECT_PAYOUTS_ENABLED || '').trim().toLowerCase() === 'true' &&
    /^sk_live_/.test(String(env.STRIPE_SECRET_KEY || '')) &&
    /^[A-Z]{2}$/.test(country) && countries.length > 0 && countries.every(v=>/^[A-Z]{2}$/.test(v));
};

/** Vrai quand le propriétaire a ouvert le commerce réel ET que la configuration est complète. */
const isLiveCommerceOpen = (env = process.env) =>
  isRealProduction(env) &&
  String(env.AFROEAT_LIVE_COMMERCE || '').trim().toLowerCase() === 'open' &&
  isStripeLiveKey(env) &&
  hasLiveSettlementConfiguration(env) &&
  /^whsec_\S+$/.test(String(env.STRIPE_WEBHOOK_SECRET || '').trim()) &&
  hasValidMarketplaceRates(env.MARKETPLACE_RATES_JSON);

/** Vrai quand les verrous marketplace de production doivent s'appliquer. */
const isProductionLocked = (env = process.env) =>
  isRealProduction(env) && !isLiveCommerceOpen(env);

// A production pilot is an explicit set of merchant IDs, never the whole public
// directory or every registered restaurant. Missing or malformed input fails closed.
const liveRestaurantIds = (env = process.env) => {
  const raw = String(env.AFROEAT_LIVE_RESTAURANT_IDS || '').trim();
  if (!raw) return [];
  const ids = raw.split(',').map(id => id.trim().toLowerCase());
  if (!ids.every(id => /^[a-f0-9]{24}$/.test(id))) return [];
  return [...new Set(ids)];
};
const isLiveRestaurantListed = (id, env = process.env) =>
  liveRestaurantIds(env).includes(String(id?._id ?? id ?? '').trim().toLowerCase());
const isRestaurantOnlineOrderingEligible = (restaurant, env = process.env) => {
  if (!restaurant || restaurant.isActive !== true || !restaurant.owner) return false;
  if (isRealProduction(env)) return isLiveCommerceOpen(env) && isLiveRestaurantListed(restaurant._id ?? restaurant.id, env) && isCommercialActivated(restaurant);
  return isStagingSandbox(env) || env.NODE_ENV !== 'production';
};
const isVerifiedRestaurantOwner = owner =>
  owner?.role === 'restaurant' && owner.accountStatus === 'active' &&
  owner.isIdentityVerified === true && owner.isWorkAuthorized === true;

// Readiness for a separate sandbox UI. This never opens live commerce and
// positively attests the active test database connection as well as Stripe TEST.
const getMarketplaceCommerceStatus = (env = process.env, database = {}) => ({
  marketplaceCommerceEnabled: isLiveCommerceOpen(env) && liveRestaurantIds(env).length > 0,
  marketplaceTestCommerceEnabled: isStagingSandbox(env) &&
    database?.readyState === 1 && database?.name === 'afroeat_test',
});

module.exports = {
  getMarketplaceCommerceStatus,
  liveRestaurantIds,
  isLiveRestaurantListed,
  isRestaurantOnlineOrderingEligible,
  isVerifiedRestaurantOwner,
  isStripeTestKey,
  isStripeLiveKey,
  isStagingSandbox,
  isRealProduction,
  isLiveCommerceOpen,
  hasLiveSettlementConfiguration,
  isProductionLocked,
};
