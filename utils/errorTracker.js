'use strict';

const crypto = require('crypto');

const clip = (value, max) => String(value == null ? '' : value).slice(0, max);

// Telemetry must not retain known credential formats or contact addresses.
const redactTelemetry = (value) => String(value ?? '')
  .replace(/\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|redis(?:s)?):\/\/[^\s"'<>]+/gi, '[redacted-uri]')
  .replace(/\bBearer\s+[A-Za-z0-9_.~+/=-]+/gi, 'Bearer [redacted]')
  .replace(/\b(?:sk_(?:live|test)_|rk_(?:live|test)_|whsec_)[A-Za-z0-9_-]+/g, '[redacted]')
  .replace(/\b(?:pi|seti)_[A-Za-z0-9]+_secret_[A-Za-z0-9_-]+\b/g, '[redacted]')
  .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
  .replace(/\b[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}\b/gi, '[redacted]')
  .replace(/(\b(?:token|secret|password|api[_-]?key|client[_-]?secret|reset[_-]?token)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&,;]+)/gi, '$1[redacted]');

const decodePathSegment = (segment) => {
  try {
    // Bound repeated unescaping. Remaining encoded values are not stored.
    for (let i = 0; i < 2 && segment.includes('%'); i++) {
      segment = decodeURIComponent(segment);
    }
    return segment;
  } catch {
    return '';
  }
};

// Use route-shaped paths only. This is applied to stored telemetry and request logs.
const normalizePath = (raw) => {
  const pathname = clip(raw, 300).split(/[?#]/, 1)[0];
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return '';
  const parts = pathname.split('/');
  return parts.map((part, index) => {
    if (part === '') return '';
    if (parts[index - 1]?.toLowerCase() === 'invite') return ':token';
    if (/^:(?:id|n|token|redacted)$/.test(part)) return part;
    const value = decodePathSegment(part);
    if (!value || redactTelemetry(value) !== value) return ':redacted';
    if (/^[a-f0-9]{24}$/i.test(value)) return ':id';
    if (/^\d+$/.test(value)) return ':n';
    if (/^[a-z0-9_-]{32,}$/i.test(value) || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) return ':token';
    return /^[a-z0-9_.-]{1,80}$/i.test(value) && value !== '.' && value !== '..' ? value : ':redacted';
  }).join('/');
};

const firstStackLine = (stack) => {
  const line = String(stack || '').split('\n').find((l) => /at\s|@/.test(l)) || '';
  return line.trim().replace(/\?[^)\s]*/g, '').replace(/:\d+:\d+\)?$/, '');
};

const buildFingerprint = ({ source, message, path, stack }) =>
  crypto
    .createHash('sha1')
    .update([source, clip(message, 200).replace(/\d+/g, 'N'), normalizePath(path), firstStackLine(stack)].join('|'))
    .digest('hex');

const toEvent = (input = {}) => {
  const source = input.source === 'web' ? 'web' : 'api';
  const path = normalizePath(input.path);
  const message = clip(redactTelemetry(input.message || 'Erreur inconnue'), 500);
  const stack = redactTelemetry(input.stack);
  return {
    fingerprint: buildFingerprint({ source, message, path, stack }),
    source,
    message,
    stack: clip(stack, 4000),
    method: clip(input.method, 10).toUpperCase(),
    path,
    status: Number(input.status) || 0,
    lastRequestId: clip(redactTelemetry(input.requestId), 80),
    lastUserRole: clip(input.userRole, 20),
    lastUserAgent: clip(redactTelemetry(input.userAgent), 200),
  };
};

// N'échoue jamais et n'attend pas une base déconnectée (tests, démarrage).
const recordError = async (input, { ErrorEvent, mongoose } = {}) => {
  try {
    const db = mongoose || require('mongoose');
    if (db.connection?.readyState !== 1) return false;
    const Model = ErrorEvent || require('../models/ErrorEvent');
    const event = toEvent(input);
    const now = new Date();
    const { fingerprint, source, message, path, method, ...latest } = event;
    await Model.updateOne(
      { fingerprint },
      {
        $setOnInsert: { fingerprint, source, message, path, method, firstSeenAt: now },
        $set: { ...latest, lastSeenAt: now, resolvedAt: null },
        $inc: { count: 1 },
      },
      { upsert: true }
    );
    return true;
  } catch (error) {
    console.error('errorTracker:', error.message);
    return false;
  }
};

// Capture toute réponse 5xx de l'API, y compris celles renvoyées par les try/catch des contrôleurs.
const captureServerErrors = (options = {}) => (req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 500 && body && typeof body === 'object') {
      res.locals.errorMessage = body.message || body.error || '';
    }
    return originalJson(body);
  };
  res.on('finish', () => {
    if (res.statusCode < 500) return;
    recordError(
      {
        source: 'api',
        message: res.locals.errorDetail || res.locals.errorMessage || `HTTP ${res.statusCode}`,
        stack: res.locals.errorStack || '',
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        requestId: req.requestId,
        userRole: req.user?.role,
        userAgent: req.headers['user-agent'],
      },
      options
    );
  });
  next();
};

module.exports = { recordError, captureServerErrors, toEvent, normalizePath, buildFingerprint, redactTelemetry };
