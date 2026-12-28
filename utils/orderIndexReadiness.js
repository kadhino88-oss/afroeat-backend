'use strict';
const { OFFICIAL_DATABASE } = require('./officialDatabase');
const { isRealProduction } = require('./runtimeEnvironment');
const INDEX_NAME = 'unique_user_idempotency_key';

// Read metadata only. Never create indexes, read orders, or accept an approximate match.
function exactIndex(indexes) {
  if (!Array.isArray(indexes)) return false;
  const matches = indexes.filter(x => x?.name === INDEX_NAME);
  if (matches.length !== 1) return false;
  const i = matches[0], p = i.partialFilterExpression;
  return i.unique === true && i.sparse !== true && !i.buildUUID &&
    JSON.stringify(Object.entries(i.key || {})) === JSON.stringify([['user', 1], ['idempotencyKey', 1]]) &&
    Object.keys(p || {}).length === 1 && Object.keys(p?.idempotencyKey || {}).length === 1 &&
    p.idempotencyKey.$type === 'string' && (!i.collation || i.collation.locale === 'simple');
}
const same = (a, b) => !!a && !!b && a.db === b.db && a.name === b.name;
function createIndexReadiness({ getTarget, readIndexes, now = Date.now, timeoutMs = 2000, cacheMs = 10000 }) {
  let pending = null, cache = null;
  const target = () => { try { return getTarget(); } catch { return null; } };
  return async ({ fresh = false } = {}) => {
    const t = target();
    if (!t?.db || !t.name) { cache = null; return false; }
    if (!fresh && cache && same(cache.target, t) && cache.until > now()) return cache.ok;
    if (pending) return same(pending.target, t) ? pending.answer : false;
    const entry = { target: t, answer: null }; pending = entry;
    let timer;
    const raw = Promise.resolve().then(() => readIndexes(t)).then(exactIndex, () => false).catch(() => false);
    const bounded = Promise.race([raw, new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
    entry.answer = bounded.then(ok => {
      clearTimeout(timer); const stillSame = same(target(), t); const result = ok === true && stillSame;
      if (stillSame) cache = { target: t, ok: result, until: now() + cacheMs };
      return result;
    }, () => false);
    raw.then(() => { if (pending === entry) pending = null; });
    return entry.answer;
  };
}
const isOrderIdempotencyReady = createIndexReadiness({
  getTarget: () => {
    const Order = require('../models/Order');
    if (Order.db?.readyState !== 1 || !Order.db.db) return null;
    if (isRealProduction() && Order.db.name !== OFFICIAL_DATABASE) return null;
    return { db: Order.db.db, name: Order.collection.name };
  },
  readIndexes: ({ db, name }) => db.collection(name).listIndexes({ timeoutMS: 1500 }).toArray(),
});
module.exports = { exactIndex, createIndexReadiness, isOrderIdempotencyReady };
