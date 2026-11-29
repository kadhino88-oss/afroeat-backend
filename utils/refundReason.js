'use strict';

// Stripe n'accepte que ces trois motifs pour un remboursement ; toute autre valeur fait échouer l'appel.
const STRIPE_REFUND_REASONS = ['duplicate', 'fraudulent', 'requested_by_customer'];
const MAX_NOTE_LENGTH = 200;

/**
 * Sépare le motif demandé en un motif accepté par Stripe et une note libre (texte de l'administrateur).
 * Un texte libre n'est jamais transmis tel quel comme « reason » : il est conservé dans les métadonnées.
 */
const normalizeRefundReason = (reason) => {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (STRIPE_REFUND_REASONS.includes(text)) return { reason: text, note: '' };
  return { reason: 'requested_by_customer', note: text.slice(0, MAX_NOTE_LENGTH) };
};

module.exports = { STRIPE_REFUND_REASONS, normalizeRefundReason };
