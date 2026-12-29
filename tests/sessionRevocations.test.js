'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const jwt=require('jsonwebtoken');
const {createSessionRevocations,isCanonical,isRevocablePayload,exactIndexes,TTL_GRACE_MS,sessionRevocations}=require('../utils/sessionRevocations');
const User=require('../models/User');
const {protect,logoutSession}=require('../middleware/authMiddleware');
const {generateToken}=require('../controllers/userController');
process.env.JWT_SECRET='synthetic-test-secret-not-a-real-secret-0123456789';
const user={_id:'a1',role:'client',accountStatus:'active',passwordChangedAt:null};
const resp=()=>({statusCode:200,headers:{},setHeader(k,v){this.headers[k]=v},status(n){this.statusCode=n;return this},json(x){this.body=x;return this},end(){return this}});
const req=(token)=>({headers:{authorization:'Bearer '+token},originalUrl:'/api/users/me'});
function fake(){
  const rows=new Map();let calls=0;let fault=null,lag=0,collision=false,unack=false;
  const pause=()=>lag?new Promise(r=>setTimeout(r,lag)):Promise.resolve();
  const coll={
    async findOne(f,o){calls++;assert.equal(o.readConcern.level,'linearizable');assert.equal(o.readPreference,'primary');assert.equal(o.maxTimeMS,1500);assert.match(f._id,/^[a-f0-9]{64}$/);await pause();if(fault)throw fault;return rows.has(f._id)?{_id:f._id}:null;},
    async updateOne(f,u,o){calls++;assert.equal(o.writeConcern.w,'majority');assert.equal(o.writeConcern.wtimeoutMS,1500);assert.equal(o.maxTimeMS,1500);await pause();if(fault)throw fault;if(unack)return {acknowledged:false};if(collision){collision=false;rows.set(f._id,u.$max.expiresAt);throw Object.assign(Error('duplicate'),{code:11000,keyPattern:{_id:1}});}
      const old=rows.get(f._id);if(!old&&!o.upsert)return {acknowledged:true,matchedCount:0};if(!old||+old<+u.$max.expiresAt)rows.set(f._id,u.$max.expiresAt);return {acknowledged:true,matchedCount:old?1:0};}
  };
  const store=createSessionRevocations({collection:async()=>coll,deadlineMs:30});
  return {rows,store,calls:()=>calls,setFault:x=>fault=x,setLag:x=>lag=x,collision:()=>collision=true,unack:()=>unack=true};
}
test('real JWT same-second sessions differ, canonical claims and alternate signature bits',()=>{
  const a=generateToken(user),b=generateToken(user);
  assert.notEqual(a,b);const p=jwt.verify(a,process.env.JWT_SECRET);assert.match(p.jti,/^[a-f0-9-]{36}$/);
  assert.equal(isCanonical(a),true);assert.equal(isRevocablePayload(p),true);
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last=alphabet.indexOf(a.at(-1));const variant=a.slice(0,-1)+alphabet[last^1];
  assert.equal(Buffer.from(a.split('.')[2],'base64url').equals(Buffer.from(variant.split('.')[2],'base64url')),true);assert.equal(isCanonical(variant),false);
  assert.equal(isCanonical(a+'='),false);
  for(const q of [{...p,purpose:'2fa'},{...p,jti:'new-id'},{...p,exp:undefined},{...p,iat:null},{...p,exp:Math.floor(Date.now()/1000)}])assert.equal(isRevocablePayload(q),false);
});
test('atomic idempotent logout only exact token; legacy and TTL',async()=>{
  const f=fake(),a=generateToken(user),b=generateToken(user),p=jwt.verify(a,process.env.JWT_SECRET),q=jwt.verify(b,process.env.JWT_SECRET);
  const legacy=jwt.sign({id:user._id,role:user.role},process.env.JWT_SECRET,{expiresIn:'7d'}),l=jwt.verify(legacy,process.env.JWT_SECRET);
  assert.equal(isRevocablePayload(l),true);
  assert.equal(await f.store.isRevoked(a,p),false);
  await Promise.all(Array.from({length:20},()=>f.store.revoke(a,p)));
  assert.equal(f.rows.size,1);assert.equal(+[...f.rows.values()][0],p.exp*1000+TTL_GRACE_MS);
  assert.deepEqual([...f.rows.keys()],[crypto.createHash('sha256').update(a).digest('hex')]);
  assert.equal(await f.store.isRevoked(a,p),true);assert.equal(await f.store.isRevoked(b,q),false);
  f.collision();await f.store.revoke(legacy,l);assert.equal(await f.store.isRevoked(legacy,l),true);
  assert.equal(f.rows.size,2);
});
test('protect/logout actual middleware with fake DB and actual jwt',async t=>{
  const f=fake();t.mock.method(sessionRevocations,'isRevoked',f.store.isRevoked);t.mock.method(sessionRevocations,'revoke',f.store.revoke);
  let lookups=0,active=user;
  t.mock.method(User,'findById',()=>{lookups++;return {select:async()=>active}});
  const a=generateToken(user),b=generateToken(user);let next=0;
  const auth=async(token,url='/api/users/me')=>{let r=resp();await protect({...req(token),originalUrl:url},r,()=>next++);return r;};
  const logout=async(token)=>{let r=resp();await logoutSession(req(token),r);return r;};
  assert.equal((await auth(a)).statusCode,200);assert.equal(next,1);
  assert.equal((await logout(a)).statusCode,204);assert.equal((await logout(a)).statusCode,204);
  const before=lookups;assert.equal((await auth(a)).statusCode,401);assert.equal(lookups,before);assert.equal(next,1);
  assert.equal((await auth(b)).statusCode,200);assert.equal(next,2);
  const challenge=jwt.sign({id:user._id,purpose:'2fa'},process.env.JWT_SECRET,{expiresIn:'5m'});
  assert.equal((await auth(challenge)).statusCode,401);assert.equal((await logout(challenge)).statusCode,401);
  const tampered=b.split('.');tampered[1]=Buffer.from(JSON.stringify({...jwt.decode(b),jti:crypto.randomUUID()})).toString('base64url');
  assert.equal((await auth(tampered.join('.'))).statusCode,401);assert.equal((await logout(tampered.join('.'))).statusCode,401);
  const alg=jwt.sign({id:user._id},process.env.JWT_SECRET,{algorithm:'HS384',expiresIn:'1h'});assert.equal((await auth(alg)).statusCode,401);
  active={...user,accountStatus:'suspended'};assert.equal((await auth(b)).statusCode,403);assert.equal((await logout(b)).statusCode,204);
  const admin={...user,_id:'admin1',role:'admin',twoFactor:{enabled:false}};active=admin;const adminToken=generateToken(admin);
  process.env.ADMIN_2FA_ENFORCE_AFTER='2000-01-01T00:00:00Z';try{
    assert.equal((await auth(adminToken,'/api/admin/users')).statusCode,403);
    assert.equal((await auth(adminToken,'/api/admin/2fa/setup')).statusCode,200);
    assert.equal((await logout(adminToken)).statusCode,204);assert.equal((await auth(adminToken,'/api/admin/2fa/setup')).statusCode,401);
  }finally{delete process.env.ADMIN_2FA_ENFORCE_AFTER;}
  const cookie=resp();await logoutSession({cookies:{token:b},headers:{}},cookie);assert.equal(cookie.statusCode,401);
});
test('late read fail-closed, late write no false 204, index strict and unacknowledged',async t=>{
  const f=fake();t.mock.method(sessionRevocations,'isRevoked',f.store.isRevoked);t.mock.method(sessionRevocations,'revoke',f.store.revoke);
  let lookups=0;t.mock.method(User,'findById',()=>{lookups++;return {select:async()=>user}});
  const token=generateToken(user),p=jwt.verify(token,process.env.JWT_SECRET),r=resp();let next=0;
  f.setLag(60);await protect(req(token),r,()=>next++);assert.equal(r.statusCode,503);assert.equal(lookups,0);assert.equal(next,0);
  await new Promise(x=>setTimeout(x,65));assert.equal(next,0);
  const l=resp();await logoutSession(req(token),l);assert.equal(l.statusCode,503);
  await new Promise(x=>setTimeout(x,130));assert.equal(l.statusCode,503);
  f.setLag(0);assert.equal(await f.store.isRevoked(token,p),true);const again=resp();await logoutSession(req(token),again);assert.equal(again.statusCode,204);
  f.setFault(Error('fixture outage'));const bad=resp();await protect(req(generateToken(user)),bad,()=>next++);assert.equal(bad.statusCode,503);assert.equal(next,0);f.setFault(null);
  f.unack();await assert.rejects(f.store.revoke(token,p));
  const indexes=[{name:'_id_',key:{_id:1}},{name:'auth_session_revocations_expiry',key:{expiresAt:1},expireAfterSeconds:0}];
  assert.equal(exactIndexes(indexes),true);assert.equal(exactIndexes(indexes.slice(0,1)),false);assert.equal(exactIndexes([indexes[0],{...indexes[1],expireAfterSeconds:60}]),false);assert.equal(exactIndexes([indexes[0],{...indexes[1],partialFilterExpression:{x:1}}]),false);
});
