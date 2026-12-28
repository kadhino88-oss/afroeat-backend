'use strict';
// Manual real-Mongo TEST recipe only. Never invoked by the unit test suite.
// Requires the already provisioned TEST_MONGO_URI injected by the authorized runner.
// No Stripe, API credentials, real identity documents, notifications or real user accounts.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const mongoose=require('mongoose');
const {assertTestMongoUri,assertTestDatabase}=require('../utils/testEnvironmentGuard');
const originalError=console.error.bind(console);
console.error=()=>{};console.warn=()=>{};
const runId=String(process.env.QA_VERIFICATION_RUN_ID||'');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const PNG='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOsNBdmYGBgYmBgYGBgAAAJtADH5zIf6QAAAABJRU5ErkJggg==';
const objectId=label=>new mongoose.Types.ObjectId(crypto.createHash('sha256').update('AFROEAT_EXTRA_RECIPE:'+runId+':'+label).digest('hex').slice(0,24));
const ttl=(indexes)=>indexes.some(i=>i.key?.expiresAt===1&&i.expireAfterSeconds===0);
const response=()=>({statusCode:200,set(){return this},status(n){this.statusCode=n;return this},json(body){this.body=body;return this}});
const invoke=async(fn,req)=>{const res=response();await fn({...req,headers:{}},res);return res;};
const pass=label=>console.log('PASS '+label);
let connected=false,armedCleanup=false,step='GUARD',ok=false,cleanupFailed=false;
async function main(){
  // This independent script must be armed explicitly; never fall back to MONGO_URI.
  if(process.env.QA_VERIFICATION_DB_RECIPE!=='1'||process.env.AFROEAT_ENV!=='staging'||!/^[a-f0-9]{32}$/.test(runId))throw new Error();
  const uri=process.env.TEST_MONGO_URI;
  assertTestMongoUri(uri);
  mongoose.set('autoIndex',false);mongoose.set('autoCreate',false);
  await mongoose.connect(uri,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000,connectTimeoutMS:10000,socketTimeoutMS:15000});
  connected=true;
  assertTestDatabase(mongoose.connection.name);
  // Ephemeral encryption key applies ONLY to this isolated, synthetic process.
  process.env.DOCUMENT_ENCRYPTION_KEY=crypto.randomBytes(32).toString('hex');
  process.env.VERIFICATION_EXTRA_REQUESTS_ENABLED='true';
  const User=require('../models/User'),Request=require('../models/VerificationExtraRequest'),Doc=require('../models/VerificationDocument'),File=require('../models/VerificationFile'),Audit=require('../models/AdminAuditLog');
  const {requestId}=require('../utils/extraVerificationPolicy'),{decryptDocument}=require('../utils/documentCrypto');
  const ctl=require('../controllers/verificationController');
  const fakeAdmin={_id:objectId('admin-audit-only'),role:'admin'}; // no admin account created
  const users=['livreur','restaurant'].map(role=>({_id:objectId(role),role,email:'qa-extraverify-'+runId+'-'+role+'@example.invalid'}));
  const ids=users.map(u=>u._id);
  const cleanup=async()=>{
    // Match BOTH deterministic id and unique synthetic email/role before any write.
    const owned=await User.find({$or:users.map(({_id,email,role})=>({_id,email,role}))}).select('_id').lean();
    const ownedIds=owned.map(u=>u._id);
    if(!ownedIds.length)return;
    const docs=await Doc.find({user:{$in:ownedIds}}).select('_id').lean();
    await File.deleteMany({document:{$in:docs.map(d=>d._id)}});
    await Doc.deleteMany({user:{$in:ownedIds}});
    await Request.deleteMany({user:{$in:ownedIds}});
    await Audit.deleteMany({admin:fakeAdmin._id,targetId:{$in:ownedIds}});
    await User.deleteMany({$or:users.filter(u=>ownedIds.some(id=>String(id)===String(u._id))).map(({_id,email,role})=>({_id,email,role}))});
    assert.equal(await User.countDocuments({_id:{$in:ownedIds}}),0);
    assert.equal(await Doc.countDocuments({user:{$in:ownedIds}}),0);
    assert.equal(await Request.countDocuments({user:{$in:ownedIds}}),0);
    assert.equal(await File.countDocuments({document:{$in:docs.map(d=>d._id)}}),0);
    assert.equal(await Audit.countDocuments({admin:fakeAdmin._id,targetId:{$in:ownedIds}}),0);
  };
  try{
    step='EXACT_DB';pass('isolated database afroeat_test');
    if(process.env.QA_VERIFICATION_CLEANUP_ONLY==='1'){
      step='CLEANUP_ONLY';await cleanup();pass('synthetic fixture cleanup');ok=true;return;
    }
    // No effects on existing nonempty collections lacking TTL. Do not install a TTL
    // index that could purge unrelated test material.
    step='TTL_PREFLIGHT';
    for(const model of [Request,File]){
      const name=model.collection.name;
      const exists=await mongoose.connection.db.listCollections({name},{nameOnly:true}).hasNext();
      if(exists){
        const collection=mongoose.connection.db.collection(name);
        const indexes=await collection.indexes();
        if(!ttl(indexes)&&await collection.findOne({},{projection:{_id:1}}))throw new Error();
      }
    }
    if(await User.exists({_id:{$in:ids}}))throw new Error(); // never reuse a fixture id
    armedCleanup=true;
    step='FIXTURES';
    await User.create(users.map(u=>({...u,name:'Synthetic QA only',password:crypto.randomBytes(32).toString('hex'),accountStatus:'pending_verification',isIdentityVerified:false,isWorkAuthorized:false,pushToken:''})));
    const [driver,restaurant]=users;
    const body={userId:String(driver._id),kind:'driving_licence',activityCountry:'CH',activityStatus:'employee',confirm:true};
    step='REQUEST';
    assert.equal((await invoke(ctl.createExtraRequest,{user:fakeAdmin,body})).statusCode,201);
    assert.equal((await invoke(ctl.createExtraRequest,{user:fakeAdmin,body})).statusCode,409);
    assert.equal((await invoke(ctl.createExtraRequest,{user:fakeAdmin,body:{...body,kind:'independent_registration'}})).statusCode,400);
    const list=await invoke(ctl.listExtraRequests,{user:fakeAdmin,params:{userId:String(driver._id)}});
    assert.equal(list.statusCode,200);assert.equal(list.body.items.length,1);
    const version=list.body.items[0].requestVersion;
    const mine=await invoke(ctl.getMyVerification,{user:driver});
    assert.equal(mine.body.extraRequests.length,1);assert.equal(mine.body.extraRequests[0].requestVersion,undefined);
    const initialRequest=await Request.findById(requestId(driver._id,body.kind));
    assert.ok(initialRequest.expiresAt.getTime()-Date.now()>89*86400000);
    assert.ok(ttl(await Request.collection.indexes()));
    pass('actual request uniqueness, policy, redaction and request TTL index');
    step='CONSENT_OWNERSHIP';
    const uploadBody={kind:body.kind,dataUrl:PNG,consent:true};
    assert.equal((await invoke(ctl.uploadMyDocument,{user:driver,body:{...uploadBody,consent:false}})).statusCode,400);
    assert.equal((await invoke(ctl.uploadMyDocument,{user:restaurant,body:uploadBody})).statusCode,403);
    step='ATOMIC_LOCK';
    // Real DB + controlled scheduling: pause first real upload at its file write
    // while the second request/revocation contend for the actual Mongo lock.
    let entered,release;const reached=new Promise(r=>{entered=r});const gate=new Promise(r=>{release=r});
    const originalCreate=File.create;
    File.create=async function(...args){entered();await gate;return originalCreate.apply(this,args);};
    const first=invoke(ctl.uploadMyDocument,{user:driver,body:uploadBody});
    try{
      await Promise.race([reached,first.then(()=>{throw new Error()}),sleep(15000).then(()=>{throw new Error()})]);
      const second=await invoke(ctl.uploadMyDocument,{user:driver,body:uploadBody});
      assert.equal(second.statusCode,409);
      const blockedRevoke=await invoke(ctl.revokeExtraRequest,{user:fakeAdmin,body:{userId:String(driver._id),kind:body.kind,requestVersion:version,confirm:true}});
      assert.equal(blockedRevoke.statusCode,409);
    }finally{release();File.create=originalCreate;await first;}
    assert.equal((await first).statusCode,201);
    const docs=await Doc.find({user:driver._id,kind:body.kind});
    assert.equal(docs.length,1);const document=docs[0];
    const file=await File.findOne({document:document._id});
    assert.ok(file);assert.equal(await File.countDocuments({document:document._id}),1);
    assert.ok(ttl(await File.collection.indexes()));
    assert.ok(Math.abs(file.expiresAt.getTime()-Date.now()-90*86400000)<60000);
    assert.notEqual(file.data.toString('base64'),PNG.split(',')[1]);
    assert.deepEqual(decryptDocument(file),Buffer.from(PNG.split(',')[1],'base64'));
    pass('actual atomic upload/revoke contention, ciphertext and 90-day file TTL');
    step='DECISION';
    const before=await User.findById(driver._id).select('isIdentityVerified isWorkAuthorized accountStatus');
    // Synthetic user has no push token: no notification is sent.
    assert.equal((await invoke(ctl.reviewDocument,{user:fakeAdmin,params:{id:String(document._id)},body:{decision:'approved'}})).statusCode,200);
    const after=await User.findById(driver._id).select('isIdentityVerified isWorkAuthorized accountStatus');
    assert.equal(after.isIdentityVerified,before.isIdentityVerified);assert.equal(after.isWorkAuthorized,before.isWorkAuthorized);assert.equal(after.accountStatus,before.accountStatus);
    const decided=await File.findOne({document:document._id});
    assert.ok(Math.abs(decided.expiresAt.getTime()-Date.now()-30*86400000)<60000);
    const revoke=await invoke(ctl.revokeExtraRequest,{user:fakeAdmin,body:{userId:String(driver._id),kind:body.kind,requestVersion:version,confirm:true}});
    assert.equal(revoke.statusCode,200);
    assert.ok(await File.exists({document:document._id}));assert.equal((await Doc.findById(document._id)).status,'approved');
    assert.equal((await invoke(ctl.uploadMyDocument,{user:driver,body:uploadBody})).statusCode,403);
    assert.equal(await Audit.countDocuments({admin:fakeAdmin._id,targetId:driver._id,action:'revoke_extra_verification_request'}),2); // one blocked attempt, one successful
    pass('actual review 30-day TTL and revocation preserving evidence and identity/work flags');
    step='STALE_VERSION';
    const newBody={...body,kind:'address_proof'};
    assert.equal((await invoke(ctl.createExtraRequest,{user:fakeAdmin,body:newBody})).statusCode,201);
    const old=await Request.findById(requestId(driver._id,newBody.kind));
    assert.equal((await invoke(ctl.revokeExtraRequest,{user:fakeAdmin,body:{userId:String(driver._id),kind:newBody.kind,requestVersion:old.requestVersion,confirm:true}})).statusCode,200);
    assert.equal((await invoke(ctl.createExtraRequest,{user:fakeAdmin,body:newBody})).statusCode,201);
    const fresh=await Request.findById(old._id);assert.notEqual(fresh.requestVersion,old.requestVersion);
    assert.equal((await invoke(ctl.revokeExtraRequest,{user:fakeAdmin,body:{userId:String(driver._id),kind:newBody.kind,requestVersion:old.requestVersion,confirm:true}})).statusCode,409);
    pass('actual stale request version cannot revoke a renewed request');
    step='TTL_MONITOR';
    // Expire only this synthetic fixture, not the TTL index or other records.
    await Request.updateOne({_id:fresh._id,user:driver._id,requestVersion:fresh.requestVersion},{$set:{expiresAt:new Date(Date.now()-120000)}});
    await File.updateOne({_id:decided._id,document:document._id},{$set:{expiresAt:new Date(Date.now()-120000)}});
    const deadline=Date.now()+150000;
    let gone=false;
    while(Date.now()<deadline){
      if(!await Request.exists({_id:fresh._id})&&!await File.exists({_id:decided._id})){gone=true;break;}
      await sleep(3000);
    }
    assert.equal(gone,true);pass('actual TTL monitor removed only expired synthetic request and encrypted file');
    ok=true;
  }finally{
    if(armedCleanup){try{await cleanup();pass('synthetic fixture cleanup verified');}catch{cleanupFailed=true;}}
  }
}
main().catch(()=>originalError('FAIL EXTRA_VERIFICATION_DB_RECIPE '+step))
.finally(async()=>{
 if(connected)await mongoose.disconnect().catch(()=>{cleanupFailed=true});
 if(cleanupFailed)originalError('FAIL SYNTHETIC_CLEANUP_REQUIRED');
 process.exitCode=ok&&!cleanupFailed?0:1;
});
