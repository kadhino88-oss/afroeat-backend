'use strict';
const { assertTestApiReady } = require('../utils/testEnvironmentGuard');
const API = 'https://afroeat-api-test.vercel.app/api';
const ORIGIN = new URL(API).origin;
const log = (value) => console.log(JSON.stringify(value));

async function diagnostic({ token, fetchImpl = fetch, report = log } = {}) {
  const permitted = new Set([ORIGIN + '/health', API + '/restaurants/commerce-status']);
  const safeGet = async (url, options = {}) => {
    if (!permitted.has(String(url)) || (options.method && options.method !== 'GET') || options.body !== undefined) throw new Error('GET-only guard');
    return fetchImpl(url, { ...options, method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000) });
  };
  report({ stage: 'token', configured: typeof token === 'string' && token.length >= 16 });
  let healthOk = false;
  try {
    await assertTestApiReady(API, token, { fetchImpl: async (u, o) => {
      const r = await safeGet(u, o);
      const j = await r.clone().json().catch(() => null);
      report({ stage: 'health', status: r.status, json: !!j,
        connected: j?.success === true && j?.database?.connected === true,
        detailsPresent: typeof j?.database?.name === 'string',
        correctDb: j?.database?.name === 'afroeat_test',
        stripeTest: j?.database?.testSandbox === true });
      return r;
    } });
    healthOk = true;
  } catch { report({ stage: 'guard', ok: false }); }
  let commerceOk = false;
  try {
    const r = await safeGet(API + '/restaurants/commerce-status', { headers: { 'Cache-Control': 'no-cache' } });
    const j = await r.json().catch(() => null);
    commerceOk = r.status === 200 && j?.marketplaceCommerceEnabled === false && j?.marketplaceTestCommerceEnabled === true;
    report({ stage: 'commerce', status: r.status, liveClosed: j?.marketplaceCommerceEnabled === false,
      testEnabled: j?.marketplaceTestCommerceEnabled === true });
  } catch { report({ stage: 'commerce', available: false }); }
  report({ stage: 'result', healthOk, commerceOk, method: 'GET', writes: 0 });
  return healthOk && commerceOk;
}
if (require.main === module) diagnostic({ token: process.env.HEALTH_DETAILS_TOKEN })
  .then(ok => { if (!ok) process.exitCode = 1; }).catch(() => { console.error('Diagnostic unavailable'); process.exitCode = 1; });
module.exports = { diagnostic };
