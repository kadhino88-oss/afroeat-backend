'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const {loginUser}=require('../controllers/userController');
const {consumeDummyPasswordCheck,isBcryptHash}=require('../utils/passwordComparison');
process.env.JWT_SECRET='synthetic-login-test-secret-01234567890123456789';
const res=()=>({statusCode:200,status(n){this.statusCode=n;return this},json(x){this.body=x;return this}});
const login=async(email,password,role,origin)=>{const r=res();await loginUser({body:{email,password,role},headers:{origin}},r);return r;};
const fixturePassword='Synthetic-test-only-123!';
const knownHash=bcrypt.hashSync(fixturePassword,12);
const fixture=(props={})=>{const u=new User({name:'Fixture',email:'known@example.invalid',password:knownHash,role:'client',accountStatus:'active'});Object.assign(u,props);return u;};
test('unknown, wrong password, missing/malformed bcrypt hash have exactly same 401 and one cost-12 compare each',async t=>{
  const users=new Map([['known@example.invalid',fixture()],['missing@example.invalid',fixture({password:undefined})],['malformed@example.invalid',fixture({password:'not-a-hash'})]]);
  t.mock.method(User,'findOne',q=>({select:async()=>users.get(q.email)||null}));
  const saved=t.mock.method(User.prototype,'save',()=>{throw Error('unexpected save')});
  const update=t.mock.method(User,'updateOne',()=>{throw Error('unexpected update')});
  const orig=bcrypt.compare.bind(bcrypt), calls=[];
  t.mock.method(bcrypt,'compare',async(p,h)=>{calls.push([bcrypt.getRounds(h),h]);return orig(p,h);});
  const results=[];
  for(const email of ['unknown@example.invalid','known@example.invalid','missing@example.invalid','malformed@example.invalid']){
    results.push(await login(email,'Wrong-test-only','client'));
  }
  assert.deepEqual(results.map(r=>r.statusCode),[401,401,401,401]);
  for(const r of results)assert.deepEqual(r.body,results[0].body);
  assert.equal(results[0].body.success,false);assert.equal(results[0].body.code,'INVALID_CREDENTIALS');
  assert.equal(results[0].body.token,undefined);assert.equal(results[0].body.challengeToken,undefined);
  assert.equal(calls.length,4);assert.deepEqual(calls.map(c=>c[0]),[12,12,12,12]);
  assert.equal(calls[1][1],knownHash);assert.equal(calls[0][1],calls[2][1]);assert.equal(calls[0][1],calls[3][1]);
  assert.equal(saved.mock.callCount(),0);assert.equal(update.mock.callCount(),0);
});
test('dummy never authenticates even if compare mock says true',async t=>{
  t.mock.method(bcrypt,'compare',async()=>true);
  assert.equal(await consumeDummyPasswordCheck('fixture'),false);
  assert.equal(isBcryptHash(knownHash),true);assert.equal(isBcryptHash('not-a-hash'),false);
  t.mock.method(User,'findOne',()=>({select:async()=>null}));
  assert.equal((await login('unknown@example.invalid',fixturePassword,'client')).statusCode,401);
});
test('real valid client and admin 2FA unaffected; admin wrong origin neutral before role or status disclosure',async t=>{
  let current=fixture();
  t.mock.method(User,'findOne',()=>({select:async()=>current}));
  const yes=await login('known@example.invalid',fixturePassword,'client');
  assert.equal(yes.statusCode,200);assert.ok(yes.body.token);
  const mismatch=await login('known@example.invalid',fixturePassword,'restaurant');
  assert.equal(mismatch.statusCode,403);
  current=fixture({accountStatus:'suspended'});
  assert.equal((await login('known@example.invalid',fixturePassword,'client')).statusCode,403);
  current=fixture({role:'admin',accountStatus:'active',twoFactor:{enabled:true}});
  process.env.ADMIN_WEB_ORIGINS='https://admin.example.invalid';
  try{
    const bad=await login('known@example.invalid',fixturePassword,'client','https://public.example.invalid');
    assert.equal(bad.statusCode,401);assert.equal(bad.body.code,'INVALID_CREDENTIALS');
    current.accountStatus='suspended';
    assert.deepEqual((await login('known@example.invalid',fixturePassword,'admin','https://public.example.invalid')).body,bad.body);
    current.accountStatus='active';
    const challenge=await login('known@example.invalid',fixturePassword,'admin','https://admin.example.invalid');
    assert.equal(challenge.statusCode,200);assert.equal(challenge.body.requires2FA,true);assert.ok(challenge.body.challengeToken);assert.equal(challenge.body.token,undefined);
  }finally{delete process.env.ADMIN_WEB_ORIGINS;}
});
