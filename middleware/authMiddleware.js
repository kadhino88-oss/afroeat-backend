const { isAdminTwoFactorEnforced, isTwoFactorEnrolmentPath } = require('../utils/adminTwoFactorPolicy');
const jwt = require('jsonwebtoken');
const {isAdminOriginAllowed}=require('../utils/adminOrigin');
const {isCanonical,isRevocablePayload,sessionRevocations}=require('../utils/sessionRevocations');
const User = require('../models/User');

const normalizeString = (value) => String(value || '').trim();

/**
 * ✅ CORRIGÉ — Tous les statuts valides selon le rôle
 * - client      → 'active'
 * - restaurant  → 'approved'
 * - livreur     → 'approved'
 * - admin       → 'active' ou 'approved'
 */
const AUTHORIZED_ACTIVE_STATUSES = [
  'active',
  'approved',
  'validated',
  'enabled',
  'completed',
];

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;

  if (!secret || normalizeString(secret).length < 32) {
    throw new Error(
      'JWT_SECRET manquant ou trop faible. Définis une vraie clé sécurisée.'
    );
  }

  return secret;
};

const extractBearerToken = (authorizationHeader = '') => {
  const normalized = normalizeString(authorizationHeader);

  if (!normalized) {
    return '';
  }

  const [scheme, ...parts] = normalized.split(' ');

  if (normalizeString(scheme).toLowerCase() !== 'bearer') {
    return '';
  }

  return normalizeString(parts.join(' '));
};

const extractTokenFromCookies = (req) => {
  if (!req || !req.cookies || typeof req.cookies !== 'object') {
    return '';
  }

  const possibleKeys = [
    'token',
    'accessToken',
    'jwt',
    'authToken',
    'afroeat_token',
  ];

  for (const key of possibleKeys) {
    const value = normalizeString(req.cookies[key]);
    if (value) {
      return value;
    }
  }

  return '';
};

const extractAccessTokenFromRequest = (req) => {
  if (!req) {
    return '';
  }

  const headerToken = extractBearerToken(req.headers?.authorization);
  if (headerToken) {
    return headerToken;
  }

  const cookieToken = extractTokenFromCookies(req);
  if (cookieToken) {
    return cookieToken;
  }

  return '';
};

const sanitizeUserForRequest = (user) => {
  if (!user) return null;

  /**
   * ✅ CORRIGÉ — Si accountStatus est absent en base,
   * on met 'active' par défaut au lieu de 'pending_verification'
   * pour ne pas bloquer les anciens comptes sans ce champ.
   */
  const role = user.role || 'client';
  const defaultStatus = role === 'client' ? 'active' : 'approved';

  return {
    _id: user._id,
    id: user._id,
    name: user.name || '',
    email: user.email || '',
    role,
    phone: user.phone || '',
    address: user.address || '',
    profileImage: user.profileImage || '',
    accountStatus: user.accountStatus || defaultStatus,
    isIdentityVerified: Boolean(user.isIdentityVerified),
    isWorkAuthorized: Boolean(user.isWorkAuthorized),
    isAvailable: Boolean(user.isAvailable),
    deliveryProfile: {
      vehicleType: user.deliveryProfile?.vehicleType || '',
      vehicleBrand: user.deliveryProfile?.vehicleBrand || '',
      vehicleColor: user.deliveryProfile?.vehicleColor || '',
      plateNumber: user.deliveryProfile?.plateNumber || '',
      currentLat:
        typeof user.deliveryProfile?.currentLat === 'number'
          ? user.deliveryProfile.currentLat
          : null,
      currentLng:
        typeof user.deliveryProfile?.currentLng === 'number'
          ? user.deliveryProfile.currentLng
          : null,
      lastLocationUpdateAt:
        user.deliveryProfile?.lastLocationUpdateAt || null,
    },
    restaurantProfile: {
      businessName: user.restaurantProfile?.businessName || '',
      contactName: user.restaurantProfile?.contactName || '',
    },
    adminProfile: {
      permissions: Array.isArray(user.adminProfile?.permissions)
        ? user.adminProfile.permissions
        : [],
      lastAdminActionAt: user.adminProfile?.lastAdminActionAt || null,
    },
    createdAt: user.createdAt || null,
    updatedAt: user.updatedAt || null,
  };
};

const isAccountAllowedToAccessProtectedRoutes = (user) => {
  const status = normalizeString(user?.accountStatus).toLowerCase();

  /**
   * ✅ CORRIGÉ — Si pas de accountStatus en base → on autorise
   * pour ne pas bloquer les anciens comptes migrés.
   */
  if (!user?.accountStatus) {
    return true;
  }

  // Comptes clients créés avant la correction (statut resté « pending_verification »).
  // Un client n'a aucune validation à attendre ; les comptes suspendus/rejetés restent bloqués.
  if (status === 'pending_verification' && normalizeString(user?.role).toLowerCase() === 'client') {
    return true;
  }

  return AUTHORIZED_ACTIVE_STATUSES.includes(status);
};

// Un jeton de session ne porte jamais de `purpose` : les jetons à usage restreint
// (défi 2FA, etc.) signés avec le même secret ne doivent pas ouvrir de session.
const isSessionTokenPayload = (decoded) =>
  Boolean(decoded) && typeof decoded === 'object' && decoded.purpose === undefined;

const buildAuthContext = ({ token, decoded, user }) => {
  return {
    token: token || '',
    userId: user?._id || decoded?.id || null,
    role: user?.role || 'client',
    accountStatus: user?.accountStatus || 'active',
    issuedAt: decoded?.iat || null,
    expiresAt: decoded?.exp || null,
  };
};

const protect = async (req, res, next) => {
  try {
    const token = extractAccessTokenFromRequest(req);

    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'Non autorisé, token manquant.',
      });
    }

    if (!isCanonical(token)) return res.status(401).json({success:false,message:'Token invalide.'});
    let decoded = null;

    try {
      decoded = jwt.verify(token, getJwtSecret(), {algorithms:['HS256']});
    } catch (error) {
      return res.status(401).json({
        success: false,
        message: 'Token invalide ou expiré.',
      });
    }

    if (!isRevocablePayload(decoded) || !isSessionTokenPayload(decoded)) {
      return res.status(401).json({
        success: false,
        message: 'Token invalide.',
      });
    }

    try {
      if (await sessionRevocations.isRevoked(token,decoded)) return res.status(401).json({success:false,message:'Session expirée, reconnecte-toi.'});
    } catch { return res.status(503).json({success:false,message:'Service temporairement indisponible.'}); }

    const user = await User.findById(decoded.id).select(
      [
        '_id',
        'name',
        'email',
        'role',
        'phone',
        'address',
        'profileImage',
        'accountStatus',
        'passwordChangedAt',
        'isIdentityVerified',
        'isWorkAuthorized',
        'isAvailable',
        'deliveryProfile.vehicleType',
        'deliveryProfile.vehicleBrand',
        'deliveryProfile.vehicleColor',
        'deliveryProfile.plateNumber',
        'deliveryProfile.currentLat',
        'deliveryProfile.currentLng',
        'deliveryProfile.lastLocationUpdateAt',
        'restaurantProfile.businessName',
        'restaurantProfile.contactName',
        'adminProfile.permissions',
        'adminProfile.lastAdminActionAt',
        'twoFactor.enabled',
        'createdAt',
        'updatedAt',
      ].join(' ')
    );

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Utilisateur introuvable.',
      });
    }

    // Session ouverte avant le dernier changement de mot de passe : refusée.
    const revision = user.passwordChangedAt == null ? 0 : user.passwordChangedAt instanceof Date ? user.passwordChangedAt.getTime() : NaN;
    // Millisecond revision for new sessions; conservative fallback for historical second-resolution JWTs.
    const staleRevision = !Number.isSafeInteger(revision) || revision < 0 || (decoded.pwdv !== undefined
      ? !Number.isSafeInteger(decoded.pwdv) || decoded.pwdv !== revision
      : revision > 0 && (!Number.isSafeInteger(decoded.iat) || decoded.iat * 1000 < revision));
    if (staleRevision) {
      return res.status(401).json({
        success: false,
        message: 'Session expirée, reconnecte-toi.',
      });
    }

    if (!isAccountAllowedToAccessProtectedRoutes(user)) {
      const normalizedStatus = normalizeString(user.accountStatus).toLowerCase();

      if (normalizedStatus === 'suspended') {
        return res.status(403).json({
          success: false,
          message: 'Compte suspendu.',
        });
      }

      if (normalizedStatus === 'rejected') {
        return res.status(403).json({
          success: false,
          message: 'Compte rejeté.',
        });
      }

      return res.status(403).json({
        success: false,
        message: 'Compte non actif. Accès refusé.',
      });
    }

    // Apply the same admin-only origin policy to every protected admin request, not only /api/admin.
    if (user.role === 'admin' && !isAdminOriginAllowed(req.headers?.origin)) {
      return res.status(403).json({success:false,code:'ADMIN_ORIGIN_REQUIRED',message:'Accès refusé.'});
    }

    // 2FA obligatoire pour les admins après la date limite (voir utils/adminTwoFactorPolicy.js).
    if (
      user.role === 'admin' &&
      !user.twoFactor?.enabled &&
      isAdminTwoFactorEnforced() &&
      !isTwoFactorEnrolmentPath(req.originalUrl || req.url)
    ) {
      return res.status(403).json({
        success: false,
        code: 'ADMIN_2FA_REQUIRED',
        message: 'La double authentification est obligatoire pour les administrateurs. Active-la pour continuer.',
      });
    }

    req.user = sanitizeUserForRequest(user);
    req.token = token;
    req.auth = buildAuthContext({ token, decoded, user });

    return next();
  } catch (error) {
    console.error('AUTH MIDDLEWARE ERROR');

    return res.status(500).json({
      success: false,
      message: "Erreur serveur durant l'authentification.",
    });
  }
};

const logoutSession = async (req,res) => {
  res.setHeader('Cache-Control','no-store');
  const token = extractBearerToken(req.headers?.authorization);
  let decoded;
  try {
    if (!isCanonical(token)) throw Error('INVALID_SESSION');
    decoded = jwt.verify(token,getJwtSecret(),{algorithms:['HS256']});
    if (!isSessionTokenPayload(decoded) || !isRevocablePayload(decoded)) throw Error('INVALID_SESSION');
  } catch { return res.status(401).json({success:false,message:'Token invalide ou expiré.'}); }
  try {
    await sessionRevocations.revoke(token,decoded);
    return res.status(204).end();
  } catch { return res.status(503).json({success:false,message:'Déconnexion serveur non confirmée. Réessaie.'}); }
};

module.exports = {
  protect,
  logoutSession,
  getJwtSecret,
  extractBearerToken,
  extractTokenFromCookies,
  extractAccessTokenFromRequest,
  isSessionTokenPayload,
  sanitizeUserForRequest,
  isAccountAllowedToAccessProtectedRoutes,
};