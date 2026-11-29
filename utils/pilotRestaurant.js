'use strict';

/**
 * Restaurant PILOTE (test réel avec une vraie carte, montants de 1 ou 2).
 * Il appartient à un compte « restaurant » ACTIF qui existe déjà : on ne crée aucun compte.
 * Hors fenêtre de test il est MASQUÉ et ne prend aucune commande (isActive=false, isOpen=false).
 * « open » le rend visible et commandable ; « close » le re-masque ; « remove » le supprime (sans commande rattachée).
 */
const { currencyFor, normalizeCountry } = require('./partnerRestaurant');

const PILOT_NAME = 'PILOTE — test réel BK Entreprise';
const PILOT_DESCRIPTION = 'Restaurant pilote pour tester le paiement réel (montants symboliques). Ne pas commander : aucun plat n’est préparé.';
const ACTIONS = ['create', 'open', 'close', 'remove'];

const buildPilotRestaurant = ({ ownerId, address, city, country, postalCode = '', phone = '', email = '' }) => {
  const normalizedCountry = normalizeCountry(country) || 'Suisse';
  return {
    owner: ownerId,
    name: PILOT_NAME,
    description: PILOT_DESCRIPTION,
    cuisine: 'Africaine',
    businessType: 'restaurant',
    address: String(address || '').trim(),
    city: String(city || '').trim(),
    country: normalizedCountry,
    ...(postalCode ? { postalCode: String(postalCode).trim() } : {}),
    ...(phone ? { phone: String(phone).trim() } : {}),
    ...(email ? { email: String(email).trim() } : {}),
    currency: currencyFor(normalizedCountry),
    deliveryFee: 0,
    minimumOrderAmount: 0,
    pickupEnabled: true,
    isActive: false,
    isOpen: false,
  };
};

const buildPilotMenu = (restaurantId) => [
  { restaurant: restaurantId, name: 'Test paiement — 1', price: 1, category: 'Test', cuisine: 'Test', description: 'Article symbolique pour le test réel.', available: true },
  { restaurant: restaurantId, name: 'Test paiement — 2', price: 2, category: 'Test', cuisine: 'Test', description: 'Article symbolique pour le test réel.', available: true },
];

/**
 * Décide quoi faire, sans rien écrire.
 * @returns {{action:string, reason?:string}} action = skip | create | open | close | remove | noop
 */
const planPilot = ({ action, owner = null, pilot = null, itemCount = 0, orderCount = 0 }) => {
  if (!ACTIONS.includes(action)) return { action: 'skip', reason: `action inconnue : ${action}` };

  if (action === 'create') {
    if (!owner) return { action: 'skip', reason: 'aucun compte avec cet e-mail : crée-le d’abord (candidature partenaire puis « Approuver et inviter »)' };
    if (owner.role !== 'restaurant') return { action: 'skip', reason: `ce compte est « ${owner.role} », il faut un compte restaurant` };
    if (owner.accountStatus !== 'active') return { action: 'skip', reason: `le compte restaurant n’est pas actif (${owner.accountStatus || 'statut inconnu'})` };
    if (pilot) return { action: 'noop', reason: 'la fiche pilote existe déjà' };
    return { action: 'create' };
  }

  if (!pilot) return { action: 'skip', reason: 'aucune fiche pilote : lance d’abord « create »' };

  if (action === 'open') {
    if (!owner || owner.accountStatus !== 'active') return { action: 'skip', reason: 'le compte propriétaire n’est pas actif' };
    if (itemCount < 1) return { action: 'skip', reason: 'la fiche pilote n’a aucun plat' };
    return { action: 'open' };
  }
  if (action === 'close') return { action: 'close' };
  if (orderCount > 0) return { action: 'skip', reason: `${orderCount} commande(s) rattachée(s) : on ne supprime pas, on masque avec « close »` };
  return { action: 'remove' };
};

module.exports = { PILOT_NAME, PILOT_DESCRIPTION, ACTIONS, buildPilotRestaurant, buildPilotMenu, planPilot };
