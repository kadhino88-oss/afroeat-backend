'use strict';
const supportedRole = user => ['restaurant','livreur'].includes(String(user?.role || '').toLowerCase());
const boundConnectAccount = (user, account) => supportedRole(user) &&
  /^acct_[A-Za-z0-9]+$/.test(String(user?.stripeConnectAccountId || '')) &&
  account?.id === user.stripeConnectAccountId &&
  account?.type === 'express' &&
  account?.metadata?.platform === 'afroeat' &&
  account?.metadata?.userId === String(user._id) &&
  /^[A-Z]{2}$/.test(String(account?.country || '')) &&
  (!user.countryCode || String(user.countryCode).toUpperCase() === account.country);

// Fixed, trusted configured app origin only. Never use request query/host.
function payoutReturnUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !['afroeat-app.vercel.app','afroeat-app-test.vercel.app'].includes(url.hostname)) return null;
    return new URL('/account/payouts',url.origin).href;
  } catch { return null; }
}
module.exports={supportedRole,boundConnectAccount,payoutReturnUrl};
