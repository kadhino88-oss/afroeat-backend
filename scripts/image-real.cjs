'use strict';
const mongoose=require('mongoose');const User=require('../models/User');const UploadedImage=require('../models/UploadedImage');
const {assertTestApiReady,assertTestMongoUri,assertTestDatabase}=require('../utils/testEnvironmentGuard');const {TEST_OWNER_EMAIL}=require('../utils/testRestaurantSeed');
const API='https://afroeat-api-test.vercel.app/api';
const sample=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XJqkAAAAASUVORK5CYII=','base64');
const must=(ok,code)=>{if(!ok)throw new Error(code)};
const post=async(path,body,token)=>fetch(API+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
async function main(){
 const env=process.env;must(env.TEST_OWNER_PASSWORD,'PASSWORD_REQUIRED');must(env.TEST_MONGO_URI!==env.PLACES_MONGO_URI,'DB_REFUSED');assertTestMongoUri(env.TEST_MONGO_URI);
 await assertTestApiReady(API,env.HEALTH_DETAILS_TOKEN);console.log('PASS API et base TEST attestées');
 await mongoose.connect(env.TEST_MONGO_URI,{autoCreate:false,autoIndex:false});let id;let owner;
 try{
  assertTestDatabase(mongoose.connection.name);owner=await User.findOne({email:TEST_OWNER_EMAIL,role:'restaurant'}).select('_id').lean();must(owner,'TEST_OWNER_MISSING');
  const login=await post('/users/login',{email:TEST_OWNER_EMAIL,password:env.TEST_OWNER_PASSWORD,role:'restaurant'});must(login.status===200,'LOGIN_'+login.status);const auth=await login.json();const token=auth.token||auth.data?.token;must(typeof token==='string','LOGIN_TOKEN_MISSING');console.log('PASS compte restaurant fictif');
  const res=await post('/images',{dataUrl:'data:image/png;base64,'+sample.toString('base64')},token);must(res.status===201,'UPLOAD_'+res.status);const body=await res.json();if(/^[0-9a-f]{24}$/.test(String(body.id||'')))id=body.id;must(id,'IMAGE_ID_MISSING');
  must(body.url===API+'/images/'+id,'BAD_IMAGE_ORIGIN');console.log('PASS origine canonique (un seul /api)');
  const get=await fetch(body.url,{redirect:'error',signal:AbortSignal.timeout(12000)});must(get.status===200&&get.headers.get('content-type')?.startsWith('image/png'),'IMAGE_GET_'+get.status);must(sample.equals(Buffer.from(await get.arrayBuffer())),'IMAGE_BYTES_MISMATCH');console.log('PASS téléchargement des octets exacts');
  const ret=await fetch(API+'/payments/connect/return',{redirect:'error',signal:AbortSignal.timeout(12000)});must(ret.status===200&&(await ret.text()).includes('Configuration envoyée'),'CONNECT_RETURN_FAILED');console.log('PASS route retour Connect réelle (sans création de compte ni paiement)');
 } finally{
  if(id&&owner){const doc=await UploadedImage.findOne({_id:id,owner:owner._id}).select('data size contentType').lean();must(doc&&doc.contentType==='image/png'&&doc.size===sample.length&&sample.equals((Buffer.isBuffer(doc.data)?doc.data:Buffer.from(doc.data.buffer||doc.data))),'REFUSE_CLEANUP_UNRELATED');const result=await UploadedImage.deleteOne({_id:id,owner:owner._id,contentType:'image/png',size:sample.length});must(result.deletedCount===1,'CLEANUP_FAILED');console.log('PASS unique fichier de recette retiré de la base TEST');}
  await mongoose.disconnect();
 }
}
main().catch(e=>{console.error('QA_FAILED '+(/^[A-Z_0-9]+$/.test(e.message)?e.message:'GUARD_OR_NETWORK'));process.exitCode=1;});
