'use strict';
const crypto = require('node:crypto');
const COLLECTION = 'auth_session_revocations_v1';
const TTL = 'auth_session_revocations_expiry';
const TTL_GRACE_MS = 24 * 60 * 60 * 1000;
const SESSION_LIFETIME_SECONDS = 7 * 24 * 60 * 60;
const readOptions = { readPreference: 'primary', readConcern: { level: 'linearizable' }, maxTimeMS: 1500 };
const writeOptions = { writeConcern: { w: 'majority', wtimeoutMS: 1500 }, maxTimeMS: 1500 };
function bounded(work, ms) {
  let timer;
  return Promise.race([Promise.resolve().then(work),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('SESSION_STORE_UNAVAILABLE')),ms);})]).finally(()=>clearTimeout(timer));
}
const isCanonical = token => typeof token === 'string' && token.length <= 4096 &&
  token.split('.').length === 3 && token.split('.').every(s => /^[A-Za-z0-9_-]+$/.test(s) && Buffer.from(s,'base64url').toString('base64url') === s);
const isRevocablePayload = (p, now = Date.now()) => !!p && typeof p === 'object' && p.purpose === undefined &&
  typeof p.id === 'string' && !!p.id && Number.isSafeInteger(p.iat) && Number.isSafeInteger(p.exp) &&
  p.iat >= 0 && p.iat <= Math.floor(now / 1000) + 60 &&
  p.exp > Math.floor(now / 1000) && p.exp > p.iat && p.exp - p.iat <= SESSION_LIFETIME_SECONDS &&
  (p.jti === undefined || (typeof p.jti === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(p.jti)));
const digest = token => crypto.createHash('sha256').update(token,'ascii').digest('hex');
const exactIndexes = rows => Array.isArray(rows) &&
  rows.some(i => i.name === '_id_' && JSON.stringify(Object.entries(i.key||{})) === '[["_id",1]]' && !i.buildUUID) &&
  rows.some(i => i.name === TTL && JSON.stringify(Object.entries(i.key||{})) === '[["expiresAt",1]]' &&
    i.expireAfterSeconds === 0 && !i.partialFilterExpression && !i.sparse && !i.unique && !i.buildUUID);
async function getCollection() {
  const c = require('mongoose').connection;
  if (c.readyState !== 1 || !c.db) throw Error('SESSION_STORE_UNAVAILABLE');
  const db = c.db;
  const coll = db.collection(COLLECTION);
  // Read metadata fresh. Never create an index or trust a missing collection as empty.
  const rows = await coll.listIndexes({readPreference:'primary',maxTimeMS:1500}).toArray();
  if (!exactIndexes(rows) || c.readyState !== 1 || c.db !== db) throw Error('SESSION_STORE_UNAVAILABLE');
  return coll;
}
function createSessionRevocations({ collection = getCollection, now = Date.now, deadlineMs = 3000 } = {}) {
  const assertToken = (token,p) => {
    if (!isCanonical(token) || !isRevocablePayload(p,now())) throw Error('INVALID_SESSION');
  };
  return {
    async isRevoked(token,p) {
      assertToken(token,p);
      return bounded(async () => {
      const coll = await collection();
      // No negative cache. Primary linearizable read by exact _id.
      return !!await coll.findOne({_id:digest(token)}, {...readOptions,projection:{_id:1}});
      }, deadlineMs);
    },
    async revoke(token,p) {
      assertToken(token,p);
      return bounded(async () => {
      const coll = await collection();
      const _id = digest(token);
      const expiresAt = new Date(p.exp * 1000 + TTL_GRACE_MS);
      try {
        const r = await coll.updateOne({_id},{$max:{expiresAt}}, {...writeOptions,upsert:true});
        if (!r?.acknowledged) throw Error('SESSION_STORE_UNAVAILABLE');
      } catch(e) {
        if (e?.code !== 11000 || e?.keyPattern?._id !== 1) throw e;
        const r = await coll.updateOne({_id},{$max:{expiresAt}}, {...writeOptions,upsert:false});
        if (!r?.acknowledged || r.matchedCount !== 1) throw Error('SESSION_STORE_UNAVAILABLE');
      }
      // An acknowledged repeat may be a no-op; confirm the exact durable record.
      if (!await coll.findOne({_id}, {...readOptions,projection:{_id:1}})) throw Error('SESSION_STORE_UNAVAILABLE');
      }, deadlineMs);
    },
  };
}
module.exports = { COLLECTION, TTL, TTL_GRACE_MS, isCanonical, isRevocablePayload, exactIndexes, createSessionRevocations, sessionRevocations:createSessionRevocations() };
