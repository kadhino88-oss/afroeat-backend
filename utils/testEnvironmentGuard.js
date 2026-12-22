'use strict';

const TEST_DB = 'afroeat_test';
const assertTestDatabase = (name) => {
  if (name !== TEST_DB) throw new Error('Refus : base de recette exacte non confirmée.');
};
const assertTestMongoUri = (value) => {
  try {
    const url = new URL(value);
    if (!['mongodb:', 'mongodb+srv:'].includes(url.protocol) ||
        decodeURIComponent(url.pathname) !== `/${TEST_DB}` ||
        [...url.searchParams.keys()].some(key => key.toLowerCase() === 'dbname') || url.hash) throw new Error();
  } catch { throw new Error('Refus : URI MongoDB de recette exacte non confirmée.'); }
};
const testApiHealthUrl = (value) => {
  let url;
  try { url = new URL(value); } catch { throw new Error('Refus : API de TEST invalide.'); }
  if (url.protocol !== 'https:' || url.hostname !== 'afroeat-api-test.vercel.app' ||
      url.username || url.password || url.port || url.pathname.replace(/\/+$/, '') !== '/api' || url.search || url.hash) {
    throw new Error('Refus : API de TEST invalide.');
  }
  return `${url.origin}/health`;
};
const assertTestApiReady = async (api, token, { fetchImpl = fetch, sleep = (ms) => new Promise(r => setTimeout(r, ms)) } = {}) => {
  const url = testApiHealthUrl(api);
  if (typeof token !== 'string' || token.length < 16) throw new Error('TEST_HEALTH_DETAILS_TOKEN requis pour la preuve de recette.');
  for (let i = 0; i < 3; i++) {
    let response;
    try { response = await fetchImpl(url, { headers: { 'x-health-token': token }, redirect: 'error', signal: AbortSignal.timeout(10000) }); }
    catch { throw new Error('Preuve de l’API de recette indisponible.'); }
    if (response.status === 503 && i < 2) { await sleep(4000); continue; }
    if (response.status !== 200) throw new Error('Santé de l’API de recette non confirmée.');
    let body;
    try { body = await response.json(); } catch { throw new Error('Réponse de recette invalide.'); }
    if (body?.success !== true || body?.database?.connected !== true) throw new Error('Connexion de recette non confirmée.');
    assertTestDatabase(body?.database?.name);
    if (body?.database?.testSandbox !== true) throw new Error('Mode Stripe TEST sur le serveur non confirmé.');
    return true;
  }
  throw new Error('Recette indisponible.');
};
module.exports = { TEST_DB, assertTestDatabase, assertTestMongoUri, testApiHealthUrl, assertTestApiReady };
