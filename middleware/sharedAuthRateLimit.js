'use strict';
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const rateLimit = require('express-rate-limit');
const COLL = 'auth_rate_limits_v1';
const TTL = 'auth_rate_limits_expiry';
const options = { timeoutMS: 1500, writeConcern: { w: 'majority' } };

function exactIndexes(rows) {
  const key = i => JSON.stringify(Object.entries(i?.key || {}));
  return Array.isArray(rows) && rows.some(i => i.name === '_id_' && key(i) === '[["_id",1]]' && !i.buildUUID) &&
    rows.some(i => i.name === TTL && key(i) === '[["expiresAt",1]]' && i.expireAfterSeconds === 0 &&
      !i.partialFilterExpression && !i.sparse && !i.buildUUID && !i.unique);
}
function createCollectionProvider({ getDb, now = Date.now }) {
  let cache;
  return async () => {
    const db = getDb();
    if (!db) throw Error('RATE_LIMIT_UNAVAILABLE');
    if (!cache || cache.db !== db || cache.until <= now()) {
      const entry = { db, until: Infinity };
      entry.promise = Promise.resolve().then(() => db.collection(COLL).listIndexes({ timeoutMS:1500 }).toArray())
        .then(exactIndexes, () => false).then(ok => { entry.until = now() + (ok ? 10000 : 1000); return ok; });
      cache = entry;
    }
    const entry = cache;
    if (!await entry.promise || getDb() !== db) throw Error('RATE_LIMIT_UNAVAILABLE');
    return db.collection(COLL);
  };
}
const getCollection = createCollectionProvider({ getDb: () => {
  const c = require('mongoose').connection;
  return c.readyState === 1 ? c.db : null;
}});
function createSharedCounter({ collection = getCollection, secret = () => process.env.JWT_SECRET } = {}) {
  return {
    async take(scope, value, windowMs) {
      const key = secret();
      if (typeof key !== 'string' || key.trim().length < 32 || typeof value !== 'string' || !value ||
          !Number.isSafeInteger(windowMs) || windowMs <= 0) throw Error('RATE_LIMIT_UNAVAILABLE');
      const id = crypto.createHmac('sha256', key).update(JSON.stringify([scope, value])).digest('hex');
      const coll = await collection();
      const expired = {$lte:[{$ifNull:['$expiresAt',new Date(0)]},'$$NOW']};
      const update = [{$set:{
        count: {$cond:[expired,1,{$add:['$count',1]}]},
        expiresAt: {$cond:[expired,{$add:['$$NOW',windowMs]},'$expiresAt']},
      }}];
      const opts = {...options, returnDocument:'after', includeResultMetadata:false};
      let row;
      try { row = await coll.findOneAndUpdate({_id:id},update,{...opts,upsert:true}); }
      catch(e) {
        if (e?.code !== 11000 || e?.keyPattern?._id !== 1) throw e;
        row = await coll.findOneAndUpdate({_id:id},update,{...opts,upsert:false});
      }
      if (!row || !Number.isSafeInteger(row.count) || row.count < 1 ||
          !(row.expiresAt instanceof Date) || !Number.isFinite(+row.expiresAt)) throw Error('RATE_LIMIT_UNAVAILABLE');
      return {id,count:row.count,expiresAt:row.expiresAt};
    },
    async release(ticket) {
      const coll = await collection();
      await coll.updateOne({_id:ticket.id,expiresAt:ticket.expiresAt,count:{$gt:0}},{$inc:{count:-1}},options);
    }
  };
}
const counter = createSharedCounter();
function createAuthLimiter(scope, opts, {isProduction = process.env.NODE_ENV === 'production', shared = counter, now=Date.now} = {}) {
  if (!isProduction) return rateLimit(opts);
  return async (req,res,next) => {
    let ticket;
    try {
      if (opts.skip && await opts.skip(req,res)) return next();
      const key = opts.keyGenerator ? await opts.keyGenerator(req,res) :
        (isIP(req.ip) ? rateLimit.ipKeyGenerator(req.ip) : null);
      ticket = await shared.take(scope,key,opts.windowMs);
    } catch { return res.status(503).json({success:false,message:'Service temporairement indisponible. Réessaie dans quelques instants.'}); }
    const seconds = Math.max(1,Math.min(Math.ceil(opts.windowMs/1000),Math.ceil((+ticket.expiresAt-now())/1000)));
    res.setHeader('RateLimit-Policy',opts.max+';w='+Math.ceil(opts.windowMs/1000));
    res.setHeader('RateLimit-Limit',String(opts.max));
    res.setHeader('RateLimit-Remaining',String(Math.max(0,opts.max-ticket.count)));
    res.setHeader('RateLimit-Reset',String(seconds));
    if (ticket.count > opts.max) {
      res.setHeader('Retry-After',String(seconds));
      return res.status(429).json(opts.message);
    }
    if (opts.skipSuccessfulRequests) res.once('finish', () => {
      if (res.statusCode < 400) shared.release(ticket).catch(()=>console.error('AUTH LIMIT RELEASE FAILED'));
    });
    return next();
  };
}
module.exports = { COLL, TTL, exactIndexes, createCollectionProvider, createSharedCounter, createAuthLimiter };
