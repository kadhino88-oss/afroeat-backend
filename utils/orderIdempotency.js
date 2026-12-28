'use strict';

const crypto = require('node:crypto');
const { parseTip } = require('./tips');
const { normalizeCode } = require('./promoCodes');
const { isAgeConfirmed } = require('./alcohol');

const canonicalNumber = (v) => Number.isFinite(Number(v)) ? Number(v) : 'invalid:' + String(v);
const canonicalDate = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : 'invalid:' + String(v);
};
const canonicalLocation = (v) => {
  const lat = Number(v?.lat ?? v?.latitude ?? NaN);
  const lng = Number(v?.lng ?? v?.longitude ?? NaN);
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    ? { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) } : null;
};

const normalizeIdempotencyKey = (rawValue) => {
  if (rawValue === null || rawValue === undefined || String(rawValue) === '') {
    return { ok: true, key: null };
  }

  const raw = String(rawValue);
  if (/[\r\n]/.test(raw)) {
    return {
      ok: false,
      code: 'INVALID_IDEMPOTENCY_KEY',
      message: 'Clé de requête invalide.',
    };
  }

  const key = raw.trim();
  if (!key) return { ok: true, key: null };

  if (key.length > 128) {
    return {
      ok: false,
      code: 'INVALID_IDEMPOTENCY_KEY',
      message: 'La clé de requête ne peut pas dépasser 128 caractères.',
    };
  }

  return { ok: true, key };
};

const createOrderRequestFingerprint = ({
  restaurant,
  items,
  deliveryAddress,
  notes = '',
  fulfillment, scheduledFor, tipAmount, promoCode, ageConfirmed,
  donationAmount, quotedTotal, quotedCurrency, customerLocation,
}) => {
  const tip = parseTip(tipAmount);
  const canonicalPayload = {
    version: 2,
    restaurant: String(restaurant || '').trim(),
    items: (Array.isArray(items) ? items : []).map((item) => ({
      menuItem: String(item?.menuItem || '').trim(),
      quantity: Number(item?.quantity),
      notes: String(item?.notes || '').trim().slice(0, 300),
    })),
    deliveryAddress: String(deliveryAddress || '').trim(),
    notes: String(notes || '').trim().slice(0, 500),
    fulfillment: fulfillment === 'pickup' ? 'pickup' : 'delivery',
    scheduledFor: canonicalDate(scheduledFor),
    tipAmount: tip.ok ? tip.amount : 'invalid:' + String(tipAmount),
    promoCode: normalizeCode(promoCode),
    ageConfirmed: isAgeConfirmed(ageConfirmed),
    donationAmount: donationAmount == null ? 0 : canonicalNumber(donationAmount),
    quotedTotal: quotedTotal == null ? null : canonicalNumber(quotedTotal),
    quotedCurrency: quotedTotal == null ? '' : String(quotedCurrency || '').trim().toUpperCase(),
    customerLocation: canonicalLocation(customerLocation),
  };

  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalPayload))
    .digest('hex');
};

module.exports = {
  normalizeIdempotencyKey,
  createOrderRequestFingerprint,
};
