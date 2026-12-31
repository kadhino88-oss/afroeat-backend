/**
 * =========================================================
 * CARTES ENREGISTRÉES (client) — AFROEAT
 * =========================================================
 *
 * Routes (toutes réservées au rôle `client`) :
 *   GET    /api/payments/cards                       liste les cartes du client
 *   POST   /api/payments/cards/setup-intent          prépare l'ajout d'une carte (appli mobile)
 *   POST   /api/payments/cards/setup-session         ajout d'une carte depuis le web (Stripe Checkout, mode setup)
 *   PATCH  /api/payments/cards/:paymentMethodId/default
 *   DELETE /api/payments/cards/:paymentMethodId
 *
 * Principes de sécurité :
 * - aucune donnée de carte n'est stockée ici : seuls les identifiants Stripe le sont
 *   (le numéro complet ne transite jamais par ce serveur) ;
 * - une carte n'est modifiée ou supprimée que si elle appartient au client Stripe
 *   de l'utilisateur authentifié ; sinon, réponse 404 (on ne révèle pas l'existence) ;
 * - sans clé Stripe configurée : 503, comme les autres routes de carte.
 */

const { createCustomerBinding, stripeKeyMode, CustomerBindingError } = require('../utils/stripeCustomerBinding');
const PAYMENT_METHOD_ID_PATTERN = /^pm_[A-Za-z0-9_]{6,120}$/;

const stripeUnavailable = (res) =>
  res.status(503).json({
    success: false,
    code: 'STRIPE_NOT_CONFIGURED',
    message: 'Les paiements par carte sont temporairement indisponibles.',
  });

// Ne journaliser que des catégories fixes, jamais de message Stripe, identifiant,
// carte, clé, requête ou metadata. Les réponses publiques sont également fixes.
const safeStripeMessage = (error) => error ? '[masqué]' : '';
const stripeFailure = (res, error, context) => {
  if (error instanceof CustomerBindingError) {
    const unavailable = error.code === 'CARD_SETUP_UNAVAILABLE';
    return res.status(unavailable ? 503 : 409).json({
      success: false, code: error.code,
      message: unavailable
        ? 'L’enregistrement de cartes est temporairement indisponible.'
        : 'La référence du moyen de paiement doit être vérifiée. Contacte le support AfroEat.',
    });
  }
  console.error(`Cartes enregistrées — ${context} : incident Stripe`);
  return res.status(502).json({
    success: false, code: 'STRIPE_ERROR',
    message: 'Le service de paiement est temporairement indisponible. Réessaie dans un instant.',
  });
};

/** Forme publique d'une carte : jamais d'empreinte ni de données brutes Stripe. */
const toPublicCard = (paymentMethod, defaultPaymentMethodId) => ({
  id: paymentMethod.id,
  brand: paymentMethod.card?.brand || 'card',
  last4: paymentMethod.card?.last4 || '',
  expMonth: paymentMethod.card?.exp_month ?? null,
  expYear: paymentMethod.card?.exp_year ?? null,
  isDefault: paymentMethod.id === defaultPaymentMethodId,
});

const getDefaultPaymentMethodId = (customer) => {
  if (!customer || customer.deleted) return null;
  const value = customer.invoice_settings?.default_payment_method;
  if (!value) return null;
  return typeof value === 'string' ? value : value.id || null;
};

const getPlatformCountry = () => {
  const country = String(process.env.STRIPE_PLATFORM_COUNTRY || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(country) ? country : undefined;
};

const parseOriginList = (value) =>
  String(value || '')
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);

/** Origines web autorisées pour le retour après l'ajout d'une carte. */
const getAllowedReturnOrigins = () => {
  const origins = new Set([
    ...parseOriginList(process.env.CORS_ORIGINS),
    ...parseOriginList(process.env.CORS_EXTRA_ORIGINS),
    ...parseOriginList(process.env.PUBLIC_WEB_URL),
  ]);
  return origins;
};

/**
 * Retourne une URL de retour sûre : uniquement une origine déjà autorisée
 * (anti open-redirect). À défaut, PUBLIC_WEB_URL ; sinon null.
 */
const resolveReturnBase = (candidate) => {
  const allowed = getAllowedReturnOrigins();
  if (candidate) {
    try {
      const url = new URL(String(candidate));
      if ((url.protocol === 'https:' || url.protocol === 'http:') && allowed.has(url.origin)) {
        return url.origin;
      }
    } catch (_) {
      /* URL invalide : on retombe sur la valeur par défaut */
    }
  }
  const fallback = parseOriginList(process.env.PUBLIC_WEB_URL)[0];
  if (!fallback) return null;
  try {
    return new URL(fallback).origin;
  } catch (_) {
    return null;
  }
};

const getSetupCurrency = () => {
  const currency = String(process.env.STRIPE_SETUP_CURRENCY || 'chf').trim().toLowerCase();
  return /^[a-z]{3}$/.test(currency) ? currency : 'chf';
};

const createSavedCardController = ({ stripe, User, expectedLivemode = null, setupEnabled = true }) => {
  const binding = createCustomerBinding({ stripe, User, expectedLivemode });
  const ensureCustomer = (userId) => {
    if (!setupEnabled) throw new CustomerBindingError('CARD_SETUP_UNAVAILABLE');
    return binding.ensure(userId, { allowCreate: true, allowRepair: true });
  };

  /** Retourne la carte si elle appartient bien à ce client Stripe, sinon null. */
  const findOwnedCard = async (customerId, paymentMethodId) => {
    try {
      const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);
      const owner =
        typeof paymentMethod?.customer === 'string'
          ? paymentMethod.customer
          : paymentMethod?.customer?.id;
      if (paymentMethod?.type !== 'card' || !owner || owner !== customerId) return null;
      return paymentMethod;
    } catch (error) {
      if (error?.code === 'resource_missing' || error?.statusCode === 404) return null;
      throw error;
    }
  };

  const notFound = (res) =>
    res.status(404).json({ success: false, code: 'CARD_NOT_FOUND', message: 'Carte introuvable.' });

  const invalidId = (res) =>
    res.status(400).json({ success: false, code: 'INVALID_PAYMENT_METHOD', message: 'Identifiant de carte invalide.' });

  const listSavedCards = async (req, res) => {
    if (!stripe) return stripeUnavailable(res);

    try {
      const { state, customer } = await binding.read(req.user._id);
      if (state === 'user_missing') return res.status(404).json({ success: false, message: 'Utilisateur introuvable.' });
      if (state === 'empty' || state === 'missing') {
        return res.status(200).json({ success: true, cards: [], defaultPaymentMethod: null,
          ...(state === 'missing' ? { cardSetupStatus: 'relink_required' } : {}),
          ...(!setupEnabled ? { cardSetupStatus: 'unavailable' } : {}),
        });
      }
      const methods = await stripe.paymentMethods.list({ customer: customer.id, type: 'card', limit: 20 });
      const defaultId = getDefaultPaymentMethodId(customer);
      const cards = (methods?.data || []).filter((item) => item?.type === 'card' &&
        (typeof item.customer === 'string' ? item.customer : item.customer?.id) === customer.id)
        .map((item) => toPublicCard(item, defaultId));

      return res.status(200).json({
        success: true,
        cards,
        defaultPaymentMethod: cards.some((card) => card.id === defaultId) ? defaultId : null,
        ...(!setupEnabled ? { cardSetupStatus: 'unavailable' } : {}),
      });
    } catch (error) {
      return stripeFailure(res, error, 'liste');
    }
  };

  const createCardSetupIntent = async (req, res) => {
    if (!stripe) return stripeUnavailable(res);

    if (req.body?.consentAccepted !== true) {
      return res.status(400).json({
        success: false,
        code: 'CARD_CONSENT_REQUIRED',
        message: 'Ton accord est nécessaire pour enregistrer une carte.',
      });
    }

    try {
      const customerId = await ensureCustomer(req.user._id);
      if (!customerId) {
        return res.status(404).json({ success: false, message: 'Utilisateur introuvable.' });
      }

      const setupIntent = await stripe.setupIntents.create({
        customer: customerId,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        usage: 'off_session',
        metadata: { userId: String(req.user._id), platform: 'afroeat' },
      });

      return res.status(200).json({
        success: true,
        clientSecret: setupIntent.client_secret,
        setupIntentId: setupIntent.id,
        merchantCountryCode: getPlatformCountry(),
      });
    } catch (error) {
      return stripeFailure(res, error, 'setup-intent');
    }
  };

  const createCardSetupSession = async (req, res) => {
    if (!stripe) return stripeUnavailable(res);

    if (req.body?.consentAccepted !== true) {
      return res.status(400).json({
        success: false,
        code: 'CARD_CONSENT_REQUIRED',
        message: 'Le consentement est requis pour enregistrer une carte.',
      });
    }

    const base = resolveReturnBase(req.body?.returnUrl);
    if (!base) {
      return res.status(400).json({
        success: false,
        code: 'RETURN_URL_NOT_ALLOWED',
        message: "Adresse de retour non autorisée.",
      });
    }

    try {
      const customerId = await ensureCustomer(req.user._id);
      if (!customerId) return notFound(res);

      const session = await stripe.checkout.sessions.create({
        mode: 'setup',
        customer: customerId,
        // Sans payment_method_types, Stripe exige la devise pour choisir les moyens de paiement
        // affichés (une carte enregistrée reste utilisable dans toutes les devises).
        currency: getSetupCurrency(),
        // Pas de payment_method_types : Stripe refuse ce paramètre pour Checkout (moyens de
        // paiement gérés depuis le tableau de bord Stripe, « card » activé par défaut).
        success_url: `${base}/profile/payment?cardSetup=success`,
        cancel_url: `${base}/profile/payment?cardSetup=cancel`,
        metadata: { userId: String(req.user._id), platform: 'afroeat' },
      });

      return res.status(200).json({ success: true, url: session.url });
    } catch (error) {
      return stripeFailure(res, error, 'session ajout carte web');
    }
  };

  const setDefaultSavedCard = async (req, res) => {
    if (!stripe) return stripeUnavailable(res);

    const { paymentMethodId } = req.params;
    if (!PAYMENT_METHOD_ID_PATTERN.test(String(paymentMethodId || ''))) return invalidId(res);

    try {
      const { state, customer } = await binding.read(req.user._id);
      if (state !== 'verified') return notFound(res);
      const customerId = customer.id;

      const card = await findOwnedCard(customerId, paymentMethodId);
      if (!card) return notFound(res);

      await stripe.customers.update(customerId, {
        invoice_settings: { default_payment_method: card.id },
      });

      return res.status(200).json({ success: true, defaultPaymentMethod: card.id });
    } catch (error) {
      return stripeFailure(res, error, 'carte par défaut');
    }
  };

  const removeSavedCard = async (req, res) => {
    if (!stripe) return stripeUnavailable(res);

    const { paymentMethodId } = req.params;
    if (!PAYMENT_METHOD_ID_PATTERN.test(String(paymentMethodId || ''))) return invalidId(res);

    try {
      const { state, customer } = await binding.read(req.user._id);
      if (state !== 'verified') return notFound(res);
      const customerId = customer.id;

      const card = await findOwnedCard(customerId, paymentMethodId);
      if (!card) return notFound(res);

      await stripe.paymentMethods.detach(card.id);

      return res.status(200).json({ success: true });
    } catch (error) {
      return stripeFailure(res, error, 'suppression');
    }
  };

  return { listSavedCards, createCardSetupIntent, createCardSetupSession, setDefaultSavedCard, removeSavedCard };
};

const expectedLivemode = stripeKeyMode(process.env.STRIPE_SECRET_KEY);
const { isRealProduction, isStagingSandbox } = require('../utils/runtimeEnvironment');
const setupEnabled = expectedLivemode === true ? isRealProduction() : expectedLivemode === false && (!isRealProduction() || isStagingSandbox());
const defaultStripe = process.env.STRIPE_SECRET_KEY
  ? require('stripe')(process.env.STRIPE_SECRET_KEY)
  : null;

module.exports = {
  ...createSavedCardController({ stripe: setupEnabled ? defaultStripe : null, User: require('../models/User'), expectedLivemode, setupEnabled }),
  createSavedCardController,
  resolveReturnBase,
  toPublicCard,
  safeStripeMessage,
  PAYMENT_METHOD_ID_PATTERN,
};
