'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const policy=require('../utils/extraVerificationPolicy');
const {isFullyApproved,getRequiredKinds}=require('../utils/verificationRules');
const {decryptDocument}=require('../utils/documentCrypto');
const User=require('../models/User'),Doc=require('../models/VerificationDocument'),File=require('../models/VerificationFile'),Request=require('../models/VerificationExtraRequest'),Audit=require('../models/AdminAuditLog');
const controller=require('../controllers/verificationController');
const S='650000000000000000000001',A='650000000000000000000002';
const driver={_id:S,role:'livreur',accountStatus:'active'};
const admin={_id:A,role:'admin'};
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOsNBdmYGBgYmBgYGBgAAAJtADH5zIf6QAAAABJRU5ErkJggg==';
const req=(user,body)=>({user,body,headers:{}});
const response=()=>({code:200,set(){return this},status(n){this.code=n;return this},json(v){this.body=v;return this}});
const fixtureBody={userId:S,kind:'driving_licence',activityCountry:'CH',activityStatus:'employee',confirm:true};
const VERSION='11111111-1111-4111-8111-111111111111';
const active={requestVersion:VERSION,_id:policy.requestId(S,'driving_licence'),user:S,role:'livreur',kind:'driving_licence',activityCountry:'CH',activityStatus:'employee',expiresAt:new Date(Date.now()+60000)};
test.beforeEach(t=>{
 const oldFlag=process.env.VERIFICATION_EXTRA_REQUESTS_ENABLED,oldKey=process.env.DOCUMENT_ENCRYPTION_KEY;
 process.env.VERIFICATION_EXTRA_REQUESTS_ENABLED='true';process.env.DOCUMENT_ENCRYPTION_KEY=crypto.randomBytes(32).toString('hex');
 t.after(()=>{for(const [k,v] of [['VERIFICATION_EXTRA_REQUESTS_ENABLED',oldFlag],['DOCUMENT_ENCRYPTION_KEY',oldKey]])if(v===undefined)delete process.env[k];else process.env[k]=v});
 t.mock.method(console,'error',()=>{});
});
test('role/status/country matrix never uses nationality or classifies employee as independent',()=>{
 for(const country of ['CH','FR']){
  assert.equal(policy.validRequest({role:'livreur',status:'employee',country,kind:'independent_registration'}),false);
  assert.equal(policy.validRequest({role:'livreur',status:'independent',country,kind:'independent_registration'}),true);
  assert.equal(policy.validRequest({role:'restaurant',status:'business',country,kind:'business_ownership'}),true);
 }
 for(const kind of ['iban','card','identity','passport','bank_statement','unknown'])assert.equal(policy.validRequest({role:'livreur',status:'employee',country:'CH',kind}),false);
 assert.equal(policy.validRequest({role:'livreur',status:'employee',country:'CI',kind:'driving_licence'}),false);
 assert.equal(policy.activeExtraRequest(active,driver,'driving_licence'),true);
 for(const u of [{...driver,_id:A},{...driver,role:'restaurant'}])assert.equal(policy.activeExtraRequest(active,u,'driving_licence'),false);
 assert.equal(policy.activeExtraRequest({...active,expiresAt:new Date(0)},driver,'driving_licence'),false);
 assert.equal(policy.requestId(S,'driving_licence'),policy.requestId(S,'driving_licence'));
 assert.notEqual(policy.requestId(S,'driving_licence'),policy.requestId(A,'driving_licence'));
 assert.equal(policy.extraRequestsEnabled({}),false);
});
test('actual admin request requires intended role, explicit consent and durable audit; duplicate no new request',async t=>{
 let writes=0,audits=0;
 t.mock.method(User,'findById',()=>({select:async()=>driver}));
 t.mock.method(Doc,'exists',async()=>null);
 t.mock.method(Audit,'create',async()=>{audits++;return {_id:A}});
 t.mock.method(Request,'createIndexes',async()=>[]);
 t.mock.method(Request,'findOneAndUpdate',async(filter,update,opts)=>{writes++;assert.equal(filter._id,policy.requestId(S,fixtureBody.kind));assert.equal(update.$set.user,S);assert.equal(opts.upsert,true);if(writes===2)throw Object.assign(new Error('duplicate'),{code:11000});return {}});
 for(const [u,b,code] of [[driver,fixtureBody,403],[admin,{...fixtureBody,confirm:false},400],[admin,{...fixtureBody,kind:'independent_registration'},400]]){
  const r=response();await controller.createExtraRequest(req(u,b),r);assert.equal(r.code,code);
 }
 assert.equal(writes,0);assert.equal(audits,0);
 const r=response();await controller.createExtraRequest(req(admin,fixtureBody),r);assert.equal(r.code,201);assert.equal(writes,1);
 const d=response();await controller.createExtraRequest(req(admin,fixtureBody),d);assert.equal(d.code,409);assert.equal(writes,2);
 process.env.VERIFICATION_EXTRA_REQUESTS_ENABLED='false';
 const off=response();await controller.createExtraRequest(req(admin,fixtureBody),off);assert.equal(off.code,503);assert.equal(writes,2);
});
test('missing audit or existing approved file blocks request',async t=>{
 let writes=0;
 t.mock.method(User,'findById',()=>({select:async()=>driver}));
 t.mock.method(Doc,'exists',async()=>true);
 t.mock.method(Request,'findOneAndUpdate',async()=>{writes++;return {}});
 const prior=response();await controller.createExtraRequest(req(admin,fixtureBody),prior);assert.equal(prior.code,409);
 t.mock.method(Doc,'exists',async()=>null);t.mock.method(Audit,'create',async()=>{throw Error('audit unavailable')});
 const fail=response();await controller.createExtraRequest(req(admin,fixtureBody),fail);assert.equal(fail.code,503);assert.equal(writes,0);
});
test('actual upload refuses unsolicited, expired, foreign, concurrent or missing consent; no document write',async t=>{
 let current=null,writes=0;
 t.mock.method(Request,'findById',()=>({lean:async()=>current}));
 t.mock.method(Request,'findOneAndUpdate',async()=>null);
 t.mock.method(Doc,'create',async()=>{writes++;return {}});
 const body={kind:'driving_licence',dataUrl:png,consent:true};
 for(const [record,consent,expected] of [[null,true,403],[{...active,user:A},true,403],[{...active,expiresAt:new Date(0)},true,403],[active,false,400],[active,true,409]]){
  current=record;const res=response();await controller.uploadMyDocument(req(driver,{...body,consent}),res);assert.equal(res.code,expected);
 }
 assert.equal(writes,0);
});
test('actual requested upload encrypts bytes using existing AES-GCM, ensures file TTL and releases lock',async t=>{
 let encrypted,release,ensured=0;
 t.mock.method(Request,'findById',()=>({lean:async()=>active}));
 t.mock.method(Request,'findOneAndUpdate',async(filter,updated)=>{assert.equal(filter.user,S);assert.equal(filter.kind,active.kind);assert.ok(updated.$set.lockToken);return active});
 t.mock.method(Request,'updateOne',async(filter,update)=>{release={filter,update}});
 t.mock.method(Doc,'find',async()=>[]);
 t.mock.method(Doc,'create',async(input)=>({...input,_id:'650000000000000000000003',status:'pending'}));
 t.mock.method(File,'createIndexes',async()=>{ensured++;return []});
 t.mock.method(File,'create',async(input)=>{encrypted=input;return {}});
 const res=response();await controller.uploadMyDocument(req(driver,{kind:active.kind,dataUrl:png,consent:true}),res);
 assert.equal(res.code,201);assert.equal(ensured,1);assert.notEqual(encrypted.data.toString('base64'),png.split(',')[1]);
 assert.deepEqual(decryptDocument(encrypted),Buffer.from(png.split(',')[1],'base64'));assert.ok(encrypted.expiresAt>Date.now());
 assert.equal(release.filter._id,active._id);assert.ok(release.filter.lockToken);assert.equal(release.update.$set.lockToken,'');
});
test('extra document never fulfils mandatory identity/work verification or implicitly activates user',()=>{
 assert.deepEqual(getRequiredKinds('livreur'),['identity','work_permit']);
 assert.deepEqual(getRequiredKinds('restaurant'),['identity','business_registration']);
 assert.equal(isFullyApproved('livreur',[{kind:'driving_licence',status:'approved'},{kind:'identity',status:'approved'}]),false);
 const src=fs.readFileSync('controllers/verificationController.js','utf8');
 assert.match(src,/decision === 'approved' && getRequiredKinds\(owner.role\).includes\(document.kind\)/);
 const routes=fs.readFileSync('routes/adminRoutes.js','utf8');
 assert.ok(routes.indexOf("router.post('/verification/requests'")>routes.indexOf('router.use(requireAdminOrigin)'));
});
test('active admin list is partner-scoped, redacted, and excludes revoked/expired/foreign records',async t=>{
 t.mock.method(User,'findById',()=>({select:async()=>driver}));
 t.mock.method(Request,'find',filter=>{assert.equal(filter.user,S);assert.equal(filter.revokedAt,null);return {select(){return this},limit(){return this},lean:async()=>[active,{...active,user:A},{...active,expiresAt:new Date(0)},{...active,revokedAt:new Date()}]};});
 const denied=response();await controller.listExtraRequests({user:driver,params:{userId:S}},denied);assert.equal(denied.code,403);
 const r=response();await controller.listExtraRequests({user:admin,params:{userId:S}},r);
 assert.equal(r.code,200);assert.deepEqual(r.body.items,[{kind:active.kind,activityCountry:'CH',activityStatus:'employee',expiresAt:active.expiresAt,requestVersion:VERSION}]);
 assert.doesNotMatch(JSON.stringify(r.body),/lockToken|requestedBy|"_id"/);
});
test('revocation requires explicit admin, current request version, audit, and unlocked request; preserves documents',async t=>{
 let record=active,writes=0,audits=0,busy=true;
 t.mock.method(User,'findById',()=>({select:async()=>driver}));
 t.mock.method(Request,'findById',()=>({lean:async()=>record}));
 t.mock.method(Audit,'create',async()=>{audits++;return {_id:A}});
 t.mock.method(Request,'findOneAndUpdate',async(filter,update)=>{writes++;assert.equal(filter.user,S);assert.equal(filter.revokedAt,null);assert.equal(filter.requestVersion,VERSION);assert.ok(filter.lockUntil.$lte);assert.ok(update.$set.revokedAt instanceof Date);assert.equal(update.$set.revokedBy,A);if(busy)return null;record={...record,...update.$set};return record});
 t.mock.method(Doc,'deleteOne',async()=>{throw Error('must never delete review')});t.mock.method(File,'deleteOne',async()=>{throw Error('must never delete encrypted evidence')});
 const body={userId:S,kind:active.kind,requestVersion:VERSION,confirm:true};
 for(const [u,b,expected] of [[driver,body,403],[admin,{...body,confirm:false},400],[admin,{...body,requestVersion:crypto.randomUUID()},409]]){
  const r=response();await controller.revokeExtraRequest(req(u,b),r);assert.equal(r.code,expected);
 }
 assert.equal(writes,0);assert.equal(audits,0);
 const conflict=response();await controller.revokeExtraRequest(req(admin,body),conflict);assert.equal(conflict.code,409);assert.equal(writes,1);
 busy=false;const success=response();await controller.revokeExtraRequest(req(admin,body),success);assert.equal(success.code,200);assert.equal(writes,2);
 assert.equal(policy.activeExtraRequest(record,driver,active.kind),false);
 const stale=response();await controller.revokeExtraRequest(req(admin,body),stale);assert.equal(stale.code,409);assert.equal(writes,2);
 const upload=response();await controller.uploadMyDocument(req(driver,{kind:active.kind,dataUrl:png,consent:true}),upload);assert.equal(upload.code,403);assert.equal(writes,2);
});
