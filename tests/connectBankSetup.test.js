'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {boundConnectAccount,payoutReturnUrl,supportedRole}=require('../utils/connectAccountBinding');
const {getRequiredKinds,isFullyApproved}=require('../utils/verificationRules');
const user={_id:'650000000000000000000001',role:'restaurant',countryCode:'CH',stripeConnectAccountId:'acct_fixture'};
const account={id:'acct_fixture',type:'express',country:'CH',metadata:{platform:'afroeat',userId:user._id}};
test('exact professional Connect ownership and country required',()=>{
 assert.equal(boundConnectAccount(user,account),true);
 for(const [u,a] of [[{...user,role:'client'},account],[user,{...account,metadata:{platform:'other',userId:user._id}}],[user,{...account,metadata:{platform:'afroeat',userId:'foreign'}}],[user,{...account,type:'standard'}],[user,{...account,id:'acct_foreign'}],[user,{...account,country:'FR'}],[user,{...account,metadata:{}}]]) assert.equal(boundConnectAccount(u,a),false);
 assert.equal(supportedRole({role:'livreur'}),true);
});
test('return destination pinned to configured HTTPS origin, no return parameters',()=>{
 assert.equal(payoutReturnUrl('https://afroeat-app.vercel.app/old?return=https://elsewhere.example'), 'https://afroeat-app.vercel.app/account/payouts');
 for(const v of ['',null,'http://afroeat.app','https://localhost','https://user@afroeat.app','javascript:alert(1)','https://foo.invalid','https://afroeat-app.vercel.app.evil.site','https://afroeat-app.vercel.app:444','https://example.com'])assert.equal(payoutReturnUrl(v),null,v);
});
test('identity verification requires documents by role, no nationality restriction',()=>{
 assert.deepEqual(getRequiredKinds('restaurant'),['identity','business_registration']);
 assert.deepEqual(getRequiredKinds('livreur'),['identity','work_permit']);
 for(const nationality of ['suisse','ivoirienne','indienne','brésilienne']){
  for(const role of ['restaurant','livreur']){
   assert.equal(isFullyApproved(role,getRequiredKinds(role).map(kind=>({kind,status:'approved',nationality}))),true);
  }
 }
});
test('controller return not evidence of onboarding completion, ignores untrusted request target',()=>{
 const {connectReturnPage}=require('../controllers/connectController');
 const old=process.env.PUBLIC_WEB_URL;
 try{
  process.env.PUBLIC_WEB_URL='https://afroeat-app.vercel.app';
  const response={set(h){this.headers=h;return this},redirect(code,url){this.code=code;this.url=url;return this}};
  connectReturnPage({query:{return_url:'https://foreign.invalid'}},response);
  assert.equal(response.code,303);assert.equal(response.url,'https://afroeat-app.vercel.app/account/payouts');assert.equal(response.headers['Cache-Control'],'no-store');
  delete process.env.PUBLIC_WEB_URL;
  const missing={set(){return this},status(code){this.code=code;return this},type(){return this},send(body){this.body=body;return this}};
  connectReturnPage({},missing);
  assert.equal(missing.code,200);assert.match(missing.body,/ne confirme pas la validation/);
 }finally{ if(old===undefined) delete process.env.PUBLIC_WEB_URL;else process.env.PUBLIC_WEB_URL=old; }
});

test('account ready UI does not report readiness when requirements or liability are incompatible',()=>{
 const fs=require('node:fs'),path=require('node:path');
 const source=fs.readFileSync(path.join(__dirname,'../controllers/connectController.js'),'utf8');
 assert.match(source,/account\.requirements\.currently_due\.length === 0/);
 assert.match(source,/account\.requirements\.past_due\.length === 0/);
 assert.match(source,/account\.requirements\.disabled_reason === null/);
 assert.match(source,/account\.controller\?\.losses\?\.payments === 'application'/);
});
