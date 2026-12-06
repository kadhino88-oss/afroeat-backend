'use strict';

const mongoose = require('mongoose');
const { assertDatabaseEnvironment } = require('./databaseEnvironment');

let connecting = null;

const validateJwtSecret = (value) => {
  const secret = String(value || '').trim();
  if (!secret || secret.length < 32 || /^(replace|change[-_ ]?me|placeholder|example)/i.test(secret)) {
    throw new Error('JWT_SECRET manquant, trop faible ou encore défini sur une valeur de remplacement');
  }
};

const ensureMongoConnection = async ({ env = process.env, db = mongoose } = {}) => {
  validateJwtSecret(env.JWT_SECRET);
  const verifyDatabase = () => assertDatabaseEnvironment({
    deployEnvironment: env.AFROEAT_DEPLOY_ENV,
    expectedDatabaseName: env.AFROEAT_MONGO_DB_NAME,
    actualDatabaseName: db.connection?.name,
  });

  if (db.connection.readyState === 1) {
    verifyDatabase();
    return;
  }

  const uri = String(env.MONGO_URI || '').trim();
  if (!uri) throw new Error('MONGO_URI manquant');

  if (!connecting) {
    connecting = db.connect(uri, {
      autoIndex: false,
      maxPoolSize: 5,
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000,
    }).catch((error) => {
      connecting = null;
      throw error;
    });
  }

  await connecting;
  verifyDatabase();
};

const createMongoMiddleware = ({ env = process.env, ensure = ensureMongoConnection } = {}) =>
  async (req, res, next) => {
    if (env.VERCEL !== '1') return next();
    try {
      await ensure({ env });
      return next();
    } catch (error) {
      // Never include the connection string, credentials, or driver error in the response.
      console.error('MongoDB indisponible =>', error?.name || 'DatabaseConnectionError');
      return res.status(503).json({
        success: false,
        message: 'Base de données indisponible. Réessaie dans un instant.',
        requestId: req.requestId,
      });
    }
  };

module.exports = { ensureMongoConnection, createMongoMiddleware, validateJwtSecret };
