'use strict';

const respondWithInternalError = (req, res, { scope, error, message = 'Erreur serveur.' }) => {
  // The error tracker redacts these details before storage. The response and
  // server console retain only a support reference, not the exception.
  res.locals.errorDetail = error?.message;
  res.locals.errorStack = error?.stack;
  console.error(scope, { requestId: req.requestId, type: error?.name });
  return res.status(500).json({
    success: false,
    message,
    ...(req.requestId ? { requestId: req.requestId } : {}),
  });
};

module.exports = { respondWithInternalError };
