// Point d'entrée serverless (Vercel). Réutilise l'application Express existante
// et garde une connexion MongoDB en cache entre les invocations.
const mongoose = require('mongoose');
const { timingSafeEqual } = require('node:crypto');
let app;
const { assertDatabaseEnvironment } = require('../utils/databaseEnvironment');

const MONGO_URI = String(process.env.MONGO_URI || '').trim();
const DEPLOY_ENVIRONMENT = String(process.env.AFROEAT_DEPLOY_ENV || '').trim();
const EXPECTED_DATABASE_NAME = 'afroeat_test';
const previewToken = Buffer.from(String(process.env.AFROEAT_QA_TOKEN || ''));
const stripeTest = /^(sk|rk)_test_[A-Za-z0-9]+$/.test(String(process.env.STRIPE_SECRET_KEY || ''));
let connecting = null;

const ensureDatabase = async () => {
  const jwtSecret = String(process.env.JWT_SECRET || '').trim();
  const isPlaceholderJwtSecret = /^(replace|change[-_ ]?me|placeholder|example)/i.test(jwtSecret);
  if (!jwtSecret || jwtSecret.length < 32 || isPlaceholderJwtSecret) {
    throw new Error('JWT_SECRET manquant, trop faible ou encore défini sur une valeur de remplacement');
  }

  const verifyDatabase = () =>
    (mongoose.connection?.name !== EXPECTED_DATABASE_NAME
      ? (() => { throw new Error('Base de test non vérifiée'); })() : assertDatabaseEnvironment({
      deployEnvironment: DEPLOY_ENVIRONMENT,
      expectedDatabaseName: EXPECTED_DATABASE_NAME,
      actualDatabaseName: mongoose.connection?.name,
    }));

  if (mongoose.connection.readyState === 1) {
    verifyDatabase();
    return;
  }

  if (!MONGO_URI) {
    throw new Error('MONGO_URI manquant');
  }

  if (!connecting) {
    connecting = mongoose
      .connect(MONGO_URI, {
        // Les index sont créés explicitement avec `npm run db:sync-indexes`.
        dbName: EXPECTED_DATABASE_NAME,
        autoIndex: false,
        maxPoolSize: 5,
        serverSelectionTimeoutMS: 10000,
        socketTimeoutMS: 45000,
      })
      .finally(() => {
        // Ne conserver que la tentative en cours : une connexion qui tombe
        // après un succès doit déclencher une nouvelle tentative.
        connecting = null;
      });
  }

  await connecting;
  if (mongoose.connection.readyState !== 1) {
    throw new Error('La connexion MongoDB n’est pas prête.');
  }
  verifyDatabase();
};

module.exports = async (req, res) => {
  const isHealthCheck = String(req.url || '').split('?')[0] === '/health';

  const supplied = Buffer.from(String(req.headers['x-afroeat-qa-token'] || ''));
  if (process.env.VERCEL_ENV !== 'preview' || previewToken.length < 32 || supplied.length !== previewToken.length || !timingSafeEqual(supplied, previewToken)) {
    res.statusCode = 404;
    res.end();
    return;
  }
  const pathname = String(req.url || '').split('?')[0];
  if (!['/health','/qa-fixtures'].includes(pathname) && !/^\/api\/(orders|admin\/orders|delivery)(\/|$)/.test(pathname)) {
    res.statusCode = 404;
    res.end();
    return;
  }
  try {
    if (!stripeTest || DEPLOY_ENVIRONMENT === 'production' || process.env.AFROEAT_ENV !== 'staging') throw new Error('Configuration de test non vérifiée');
    await ensureDatabase();
  } catch (error) {
    console.error('MongoDB indisponible =>', error?.message);

    // Toute erreur de disponibilité ou d'identité de base doit rester fail-closed,
    // y compris sur /health (ne jamais déclarer prête une API sur la mauvaise base).
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        success: false,
        message: isHealthCheck
          ? 'API non prête : vérifier la connexion et la base MongoDB configurée.'
          : 'Base de données indisponible.',
      })
    );
    return;
  }

  if (!app) {
    delete process.env.RESEND_API_KEY;
    delete process.env.CRON_SECRET;
    process.env.STRIPE_CONNECT_PAYOUTS_ENABLED = 'false';
    process.env.STRIPE_SECRET_KEY = '';
    process.env.HEALTH_DETAILS_TOKEN = previewToken.toString();
    app = require('../server');
  }
  if (pathname === '/qa-fixtures') return require('../utils/qaFixtures')(req,res,previewToken.toString());
  req.headers['x-health-token'] = previewToken.toString();
  return app(req, res);
};
