'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const User=require('../models/User');
const {getMe,updateMe}=require('../controllers/userController');
const {buildProfileUpdates}=require('../utils/profileUpdates');
const {buildAnonymizedFields}=require('../utils/accountLifecycle');
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOsNBdmYGBgYmBgYGBgAAAJtADH5zIf6QAAAABJRU5ErkJggg==';
const res=()=>({statusCode:200,headers:{},setHeader(k,v){this.headers[k]=v},status(n){this.statusCode=n;return this},json(b){this.body=b;return this}});
test('private avatar schema, structural JPEG/PNG/WebP parser, clear and bounds',()=>{
 assert.equal(User.schema.path('profileAvatarData').options.select,false);
 const user={email:'self@example.invalid'};
 assert.deepEqual(buildProfileUpdates({avatarDataUrl:png},user).updates,{profileAvatarData:png,profileImage:''});
 assert.deepEqual(buildProfileUpdates({avatarDataUrl:''},user).updates,{profileAvatarData:'',profileImage:''});
 assert.equal(buildProfileUpdates({avatarDataUrl:'data:image/png;base64,iVBORw0KGgo='},user).error.status,422);
 assert.equal(buildProfileUpdates({avatarDataUrl:'https://example.invalid/avatar.jpg'},user).error.status,422);
 assert.equal(buildProfileUpdates({avatarDataUrl:'data:image/svg+xml;base64,AAAA'},user).error.status,422);
 assert.equal(buildProfileUpdates({avatarDataUrl:'data:image/png;base64,'+'A'.repeat(350000)},user).error.status,413);
 assert.equal(buildAnonymizedFields('fixture','synthetic').profileAvatarData,'');
});
test('all four roles get/put self only; actual createdAt/avatar; forbidden fields ignored; no-store',async t=>{
 const date=new Date('2025-07-01T12:00:00Z');
 let active;const reads=[],writes=[];
 t.mock.method(User,'findById',id=>{reads.push(id);return {select:async fields=>{assert.match(fields,/\+profileAvatarData/);return active;}}});
 t.mock.method(User,'findOneAndUpdate',(filter,update,opts)=>{writes.push({filter,update,opts});return {select:async fields=>{assert.match(fields,/\+profileAvatarData/);return {...active,...update.$set};}}});
 for(const role of ['client','restaurant','livreur','admin']){
  active={_id:'fixture-'+role,role,accountStatus:'active',name:'Fixture',email:role+'@example.invalid',phone:'',createdAt:date,profileAvatarData:png};
  const req={user:{id:active._id,role},body:{name:'  Nouveau nom  ',phone:'+41 (79) 123-45-67',avatarDataUrl:png,_id:'other',id:'other',role:'admin',accountStatus:'approved',isIdentityVerified:true,isWorkAuthorized:true,profileImage:'https://evil.invalid/',stripeCustomerId:'other',password:'evil'}};
  const r=res();await getMe(req,r);assert.equal(r.statusCode,200);assert.equal(r.body.user.createdAt,date);assert.equal(r.body.user.profileImage,png);assert.equal(r.body.user.profileAvatarData,undefined);assert.equal(r.headers['Cache-Control'],'no-store');
  const p=res();await updateMe(req,p);assert.equal(p.statusCode,200);assert.equal(p.body.user.name,'Nouveau nom');assert.equal(p.body.user.phone,'+41791234567');assert.equal(p.body.user.role,role);assert.equal(p.body.user.profileImage,png);
  assert.deepEqual(writes.at(-1).filter,{_id:active._id,role,accountStatus:'active'});
  assert.deepEqual(writes.at(-1).update,{$set:{name:'Nouveau nom',phone:'+41791234567',profileAvatarData:png,profileImage:''}});
  assert.equal(writes.at(-1).opts.runValidators,true);assert.equal(reads.at(-1),active._id);assert.equal(p.headers['Cache-Control'],'no-store');
 }
 assert.equal(writes.length,4);
});
test('partial updates preserve fields, reject email without mailbox proof and malformed name/phone, conflict no fake success',async t=>{
 const active={_id:'fixture',role:'client',accountStatus:'active',name:'Old',email:'self@example.invalid',phone:'123456789',profileAvatarData:png};
 t.mock.method(User,'findById',()=>({select:async()=>active}));
 const write=t.mock.method(User,'findOneAndUpdate',(_f,u)=>({select:async()=>({...active,...u.$set})}));
 for(const body of [{name:[]},{name:'x'},{name:'x\u0000y'},{phone:'abc1234567'},{phone:'++1234567'},{phone:'1234'},{email:'other@example.invalid',currentPassword:'correct'},{email:null},{avatarDataUrl:null}]){
  const r=res();await updateMe({user:{id:'fixture'},body},r);assert.ok(r.statusCode>=400);if(body.email==='other@example.invalid')assert.equal(r.body.code,'EMAIL_CHANGE_VERIFICATION_REQUIRED');
 }
 assert.equal(write.mock.callCount(),0);
 const p=res();await updateMe({user:{id:'fixture'},body:{phone:'',email:'SELF@example.invalid'}},p);
 assert.equal(p.statusCode,200);assert.deepEqual(write.mock.calls[0].arguments[1],{$set:{phone:''}});assert.equal(p.body.user.profileImage,png);assert.equal(p.body.user.name,'Old');
 const unchanged=res();await updateMe({user:{id:'fixture'},body:{role:'admin'}},unchanged);assert.equal(unchanged.statusCode,200);assert.equal(write.mock.callCount(),1);
 t.mock.restoreAll();t.mock.method(User,'findById',()=>({select:async()=>active}));t.mock.method(User,'findOneAndUpdate',()=>({select:async()=>null}));
 const conflict=res();await updateMe({user:{id:'fixture'},body:{name:'Changed'}},conflict);assert.equal(conflict.statusCode,409);
 const noDate=res();await getMe({user:{id:'fixture'}},noDate);assert.equal(noDate.body.user.createdAt,null);
});

test('admin origin uniformly enforced even outside admin namespace; valid origin and client unaffected',async t=>{
 const {protect}=require('../middleware/authMiddleware');
 const {generateToken}=require('../controllers/userController');
 const {sessionRevocations}=require('../utils/sessionRevocations');
 process.env.JWT_SECRET='synthetic-profile-test-secret-01234567890123456789';
 process.env.ADMIN_WEB_ORIGINS='https://admin.example.invalid';
 process.env.ADMIN_2FA_ENFORCE_AFTER='2000-01-01T00:00:00Z';
 const admin={_id:'a1',role:'admin',accountStatus:'active',passwordChangedAt:null,twoFactor:{enabled:true}};
 let current=admin;
 t.mock.method(sessionRevocations,'isRevoked',async()=>false);
 t.mock.method(User,'findById',()=>({select:async()=>current}));
 const run=async(origin,url='/api/orders')=>{const r=res();let passed=false;await protect({headers:{authorization:'Bearer '+generateToken(current),origin},originalUrl:url},r,()=>passed=true);return {r,passed};};
 try{
  for(const origin of [undefined,'https://public.example.invalid']){const x=await run(origin);assert.equal(x.r.statusCode,403);assert.equal(x.r.body.code,'ADMIN_ORIGIN_REQUIRED');assert.equal(x.passed,false);}
  assert.equal((await run('https://admin.example.invalid')).passed,true);
  current={...admin,twoFactor:{enabled:false}};
  assert.equal((await run('https://admin.example.invalid','/api/admin/2fa/setup')).passed,true);
  assert.equal((await run('https://admin.example.invalid','/api/orders')).r.body.code,'ADMIN_2FA_REQUIRED');
  current={...admin,_id:'c1',role:'client'};
  assert.equal((await run('https://public.example.invalid')).passed,true);
 }finally{delete process.env.ADMIN_WEB_ORIGINS;delete process.env.ADMIN_2FA_ENFORCE_AFTER;}
});
test('restaurant mutation enforces owner at write; stale ownership denied and admin scope explicit',async t=>{
 const Restaurant=require('../models/Restaurant');
 const {updateRestaurant,deleteRestaurant}=require('../controllers/restaurantController');
 const id='a'.repeat(24),owner='b'.repeat(24);
 let existing={_id:id,owner};
 t.mock.method(Restaurant,'findById',async()=>existing);
 let updateFilter,deleteFilter;
 t.mock.method(Restaurant,'findOneAndUpdate',(f)=>{updateFilter=f;return {populate(){return this},then(resolve){resolve(null)}}});
 t.mock.method(Restaurant,'findOneAndDelete',async f=>{deleteFilter=f;return null});
 const req={params:{id},user:{_id:owner,role:'restaurant'},body:{name:'New name'}};
 const r=res();await updateRestaurant(req,r);assert.equal(r.statusCode,403);assert.deepEqual(updateFilter,{_id:id,owner});
 const d=res();await deleteRestaurant(req,d);assert.equal(d.statusCode,403);assert.deepEqual(deleteFilter,{_id:id,owner,commercialActivatedAt:{$exists:false},commercialActivatedBy:{$exists:false}});
 existing={_id:id,owner:'c'.repeat(24)};updateFilter=null;deleteFilter=null;
 const denied=res();await updateRestaurant(req,denied);assert.equal(denied.statusCode,403);assert.equal(updateFilter,null);
 const deniedDelete=res();await deleteRestaurant(req,deniedDelete);assert.equal(deniedDelete.statusCode,403);assert.equal(deleteFilter,null);
 const admin=res();await deleteRestaurant({...req,user:{_id:'d'.repeat(24),role:'admin'}},admin);assert.deepEqual(deleteFilter,{_id:id,commercialActivatedAt:{$exists:false},commercialActivatedBy:{$exists:false}});
});
