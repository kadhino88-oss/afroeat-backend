'use strict';

// Only an in-flight connection attempt is shared. A resolved attempt cannot
// certify a later invocation after the driver disconnects.
function createMongoReadiness({ getState, connect, verify }) {
  let inFlight;
  return async function ensureReady() {
    if (getState() !== 1) {
      if (!inFlight) {
        inFlight = Promise.resolve()
          .then(connect)
          .finally(() => { inFlight = undefined; });
      }
      await inFlight;
    }
    if (getState() !== 1) throw new Error('Connexion MongoDB non prête');
    verify();
    if (getState() !== 1) throw new Error('Connexion MongoDB interrompue');
  };
}

module.exports = { createMongoReadiness };
