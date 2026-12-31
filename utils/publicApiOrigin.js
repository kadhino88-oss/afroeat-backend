'use strict';
// Configured origin, never request headers. Accept the canonical API base with
// or without its single /api suffix, as both forms are used in deployment settings.
const publicApiOrigin = (env = process.env) => {
  const hosted = env.NODE_ENV === 'production' || env.VERCEL === '1';
  const deploymentHost = env.VERCEL_ENV === 'production'
    ? env.VERCEL_PROJECT_PRODUCTION_URL || env.VERCEL_URL
    : env.VERCEL_URL;
  const port = String(env.PORT || '5000');
  const value = String(env.PUBLIC_API_URL || '').trim()
    || (deploymentHost ? 'https://' + deploymentHost : '')
    || (!hosted && /^\d{1,5}$/.test(port) ? 'http://localhost:' + port : '');
  try {
    // Validate the raw path as well as the parsed form; URL normalizes dot segments.
    if (!/^https?:\/\/[^/?#]+(?:\/|\/api\/?)?$/.test(value)) return null;
    const url = new URL(value);
    if (url.protocol !== 'https:' && (hosted || url.protocol !== 'http:')) return null;
    if (url.username || url.password || !['/', '/api', '/api/'].includes(url.pathname) || url.search || url.hash) return null;
    return url.origin;
  } catch { return null; }
};
module.exports={publicApiOrigin};
