const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeRefundReason, STRIPE_REFUND_REASONS } = require('../utils/refundReason');

test('les trois motifs de Stripe passent tels quels, sans note', () => {
  for (const reason of STRIPE_REFUND_REASONS) assert.deepEqual(normalizeRefundReason(reason), { reason, note: '' });
  assert.deepEqual(normalizeRefundReason('  duplicate  '), { reason: 'duplicate', note: '' });
});

test('un texte libre devient une note, jamais le motif envoyé à Stripe', () => {
  assert.deepEqual(normalizeRefundReason('Plat froid'), { reason: 'requested_by_customer', note: 'Plat froid' });
  assert.equal(normalizeRefundReason('x'.repeat(500)).note.length, 200);
});

test('absence ou type inattendu de motif : motif par défaut, sans note', () => {
  for (const value of [undefined, null, '', '   ', 42, {}, ['fraudulent']]) {
    assert.deepEqual(normalizeRefundReason(value), { reason: 'requested_by_customer', note: '' });
  }
});
