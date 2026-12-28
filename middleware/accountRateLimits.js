'use strict';

const crypto = require('node:crypto');
const { createAuthLimiter } = require('./sharedAuthRateLimit');

// Limiteurs qui comptent TOUTES les requêtes (réussies ou non). authLimiter ignore les
// réponses 2xx (skipSuccessfulRequests), donc register / forgot-password n'y étaient jamais comptés.
// En production, compteurs atomiques partagés. En développement, mémoire locale.

const hashKey = (value) => crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 32);

const normalizedEmail = (req) => String(req.body?.email || '').trim().toLowerCase();

const base = { standardHeaders: true, legacyHeaders: false };

const createAccountRateLimiters = ({ isProduction = process.env.NODE_ENV === 'production', overrides = {}, shared } = {}) => {
  const max = (prod, dev, key) => overrides[key] ?? (isProduction ? prod : dev);

  // Création de compte : par IP.
  const registerIp = createAuthLimiter('register-ip', {
    ...base,
    windowMs: 60 * 60 * 1000,
    max: max(20, 500, 'registerIp'),
    message: { success: false, message: 'Trop de créations de compte. Réessaie plus tard.' },
  }, { isProduction, shared });

  // Mot de passe oublié : par IP, puis par e-mail (évite le mail-bombing d'une même boîte).
  const forgotIp = createAuthLimiter('forgot-ip', {
    ...base,
    windowMs: 15 * 60 * 1000,
    max: max(10, 200, 'forgotIp'),
    message: { success: false, message: 'Trop de demandes. Réessaie dans quelques minutes.' },
  }, { isProduction, shared });
  const forgotEmail = createAuthLimiter('forgot-email', {
    ...base,
    windowMs: 60 * 60 * 1000,
    max: max(5, 100, 'forgotEmail'),
    // Sans e-mail exploitable, le contrôleur répondra 400 ; on ne compte que par IP dans ce cas.
    skip: (req) => !normalizedEmail(req),
    keyGenerator: (req) => `forgot:${hashKey(normalizedEmail(req))}`,
    message: { success: false, message: 'Trop de demandes pour cette adresse. Réessaie plus tard.' },
  }, { isProduction, shared });

  // Défi 2FA : plafond de tentatives par jeton de défi (valide 5 min), en plus du plafond par IP.
  const twoFactorChallenge = createAuthLimiter('2fa-challenge', {
    ...base,
    windowMs: 5 * 60 * 1000,
    max: max(5, 50, 'twoFactorChallenge'),
    skip: (req) => !req.body?.challengeToken,
    keyGenerator: (req) => `2fa:${hashKey(req.body?.challengeToken)}`,
    message: { success: false, code: 'CHALLENGE_LOCKED', message: 'Trop de codes erronés. Reconnecte-toi.' },
  }, { isProduction, shared });

  const profileEmailChange = createAuthLimiter('profile-email', {
    ...base,
    windowMs: 15 * 60 * 1000,
    max: max(8, 50, 'profileEmailChange'),
    skip: (req) => req.body?.email == null || !req.user,
    keyGenerator: (req) => `profile-email:${hashKey(req.user._id || req.user.id)}`,
    message: { success: false, message: 'Trop de tentatives. Réessaie plus tard.' },
  }, { isProduction, shared });

  return {
    profileEmailChange,
    register: [registerIp],
    forgotPassword: [forgotIp, forgotEmail],
    twoFactorChallenge,
  };
};

module.exports = { createAccountRateLimiters };
