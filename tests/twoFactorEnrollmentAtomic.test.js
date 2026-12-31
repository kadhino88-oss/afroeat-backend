'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
process.env.JWT_SECRET='x'.repeat(48);
process.env.DOCUMENT_ENCRYPTION_KEY='ab'.repeat(32);
const {encryptDocument}=require('../utils/documentCrypto');
const totp=require('../utils/totp');
let db;
const snapshots=()=>({...db,twoFactor:{...db.twoFactor}});
const p=require.resolve('../models/User');
require.cache[p]={id:p,filename:p,loaded:true,exports:{
  findById:()=>({select:async()=>snapshots()}),
  updateOne:async(q,u)=>{
    if(q.role!==db.role) return {modifiedCount:0};
    if(q['twoFactor.enabled']?.$ne===true&&db.twoFactor.enabled===true) return {modifiedCount:0};
    for(const k of ['iv','tag','data']){
      const name='twoFactor.pendingSecret.'+k;
      if(q[name]&&!db.twoFactor.pendingSecret?.[k]?.equals(q[name])) return {modifiedCount:0};
    }
    for(const [k,v] of Object.entries(u.$set)) db.twoFactor[k.slice('twoFactor.'.length)]=v;
    return {modifiedCount:1};
  }
}};
const ctrl=require('../controllers/twoFactorController');
const response=()=>({code:200,body:null,status(c){this.code=c;return this;},set(){},json(b){this.body=b;return this;}});
test('parallel activation returns exactly one valid backup-code set',async()=>{
  const secret=totp.generateSecret();
  db={_id:'admin-fixture',role:'admin',email:'fixture@example.invalid',twoFactor:{enabled:false,pendingSecret:encryptDocument(Buffer.from(secret))}};
  const req={user:{id:db._id},body:{code:totp.hotp(secret,totp.currentStep())}};
  const a=response(),b=response();
  await Promise.all([ctrl.enable(req,a),ctrl.enable(req,b)]);
  assert.deepEqual([a.code,b.code].sort(),[200,409]);
  const ok=[a,b].find(r=>r.code===200);
  assert.ok(ok.body.backupCodes.length);
  assert.deepEqual(db.twoFactor.backupCodeHashes,ok.body.backupCodes.map(totp.hashBackupCode));
  assert.equal(db.twoFactor.enabled,true);
  assert.equal(db.twoFactor.pendingSecret,null);
});
test('activation refuses an already-enabled account',async()=>{
  const secret=totp.generateSecret();
  db={_id:'admin-fixture',role:'admin',twoFactor:{enabled:true,pendingSecret:encryptDocument(Buffer.from(secret))}};
  const r=response();await ctrl.enable({user:{id:db._id},body:{code:totp.hotp(secret,totp.currentStep())}},r);
  assert.equal(r.code,400);assert.equal(db.twoFactor.enabled,true);
});
