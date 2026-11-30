'use strict';

// Alerte e-mail pour les anomalies de paiement qui demandent une action humaine (jusqu'ici : une ligne dans des
// journaux que personne ne lit). À ÉCHEC OUVERT : ne lève jamais, l'appelant ne change jamais sa réponse selon le résultat.
//
// - Destinataire : ALERT_EMAIL, sinon PARTNER_NOTIFY_EMAIL, sinon rien (aucun envoi).
// - Corps : type d'anomalie, identifiant de commande et identifiant Stripe (non secrets, nécessaires pour agir),
//   motif technique, action à faire. Aucune donnée personnelle, aucun montant par client, aucun secret.
// - Anti-rafale : une même anomalie (type + commande + identifiant Stripe) n'envoie qu'un e-mail par 6 h et par instance
//   (Stripe rejoue les webhooks en échec ; une instance serverless n'a pas de mémoire partagée, c'est un garde-fou, pas une garantie).

const mailer = require('./mailer');
const { resolveRecipient } = require('./ledgerAlert');

const KINDS = Object.freeze({
  duplicate_refund_failed: {
    subject: 'Doublon de paiement NON remboursé',
    action: 'Un client a payé deux fois la même commande et le remboursement automatique du doublon a échoué. Rembourser ce paiement depuis le tableau de bord Stripe.',
  },
  late_refund_failed: {
    subject: 'Remboursement d\'un paiement tardif NON effectué',
    action: 'Un paiement est arrivé après l\'annulation de la commande et le remboursement automatique a échoué. Rembourser ce paiement depuis le tableau de bord Stripe.',
  },
  refund_failed: {
    subject: 'Remboursement Stripe en échec',
    action: 'Stripe a signalé l\'échec d\'un remboursement. Vérifier le remboursement dans le tableau de bord Stripe et relancer si besoin.',
  },
  dispute_opened: {
    subject: 'Litige Stripe ouvert',
    action: 'Un client conteste un paiement. Répondre au litige dans le tableau de bord Stripe avec les preuves AVANT l\'échéance indiquée par Stripe.',
  },
  dispute_lost: {
    subject: 'Litige Stripe PERDU',
    action: 'Le litige est perdu : le montant est repris par Stripe. Vérifier la commande et les versements (réversion des transferts).',
  },
});

const COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MAX_REMEMBERED = 500;
const recent = new Map();

// Jeton affichable : lettres, chiffres et _ uniquement, longueur bornée (valeurs venant de Stripe / de la base).
const safeToken = (value, max = 80) => {
  let out = '';
  for (const char of String(value ?? '').slice(0, max)) {
    const code = char.charCodeAt(0);
    const ok = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    out += ok ? char : '?';
  }
  return out;
};

const buildPaymentAlertEmail = ({ kind, orderId, stripeId, reason }) => {
  const meta = KINDS[kind];
  if (!meta) return null;
  const lines = [meta.action, ''];
  if (orderId) lines.push(`Commande : ${safeToken(orderId, 40)}`);
  if (stripeId) lines.push(`Identifiant Stripe : ${safeToken(stripeId)}`);
  if (reason) lines.push(`Motif technique : ${safeToken(reason, 60)}`);
  lines.push('', 'Aucune correction automatique n\'a été faite au-delà de ce qui est indiqué ci-dessus.');
  return { subject: `[AfroEat] ${meta.subject}`, text: lines.join('\n') };
};

/**
 * @param {{ kind: string, orderId?: string, stripeId?: string, reason?: string }} input
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
const alertPaymentIssue = async (input, { env = process.env, now = () => Date.now() } = {}) => {
  try {
    const email = buildPaymentAlertEmail(input || {});
    if (!email) return { sent: false, reason: 'UNKNOWN_KIND' };
    const to = resolveRecipient(env);
    if (!to) return { sent: false, reason: 'NO_RECIPIENT' };

    const key = `${input.kind}:${safeToken(input.orderId, 40)}:${safeToken(input.stripeId)}`;
    const at = now();
    const last = recent.get(key);
    if (last !== undefined && at - last < COOLDOWN_MS) return { sent: false, reason: 'COOLDOWN' };
    if (recent.size >= MAX_REMEMBERED) recent.delete(recent.keys().next().value);
    recent.set(key, at);

    const result = await mailer.sendMail({ to, subject: email.subject, text: email.text });
    if (!result?.sent) recent.delete(key); // un échec d'envoi ne bloque pas une nouvelle tentative
    return result?.sent ? { sent: true } : { sent: false, reason: result?.reason || 'SEND_FAILED' };
  } catch (error) {
    console.error('PAYMENT ALERT ERROR =>', { name: error?.name, code: error?.code });
    return { sent: false, reason: 'ERROR' };
  }
};

const resetPaymentAlertMemory = () => recent.clear();

module.exports = { alertPaymentIssue, buildPaymentAlertEmail, resetPaymentAlertMemory, KINDS };
