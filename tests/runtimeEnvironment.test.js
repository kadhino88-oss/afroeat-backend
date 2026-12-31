'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  isProductionLocked,
  isStagingSandbox,
  isRealProduction,
  isLiveCommerceOpen,
} = require('../utils/runtimeEnvironment');

const env = (extra) => ({ NODE_ENV: 'production', ...extra });

test('production sans AFROEAT_ENV : verrous marketplace fermés (même avec une clé de test)', () => {
  assert.equal(isProductionLocked(env({ STRIPE_SECRET_KEY: 'sk_test_abc' })), true);
  assert.equal(isProductionLocked(env({})), true);
});

test('staging + clé de TEST : verrous levés (aucun paiement réel possible)', () => {
  const e = env({ AFROEAT_ENV: 'staging', STRIPE_SECRET_KEY: 'sk_test_abc' });
  assert.equal(isStagingSandbox(e), true);
  assert.equal(isProductionLocked(e), false);
  assert.equal(isProductionLocked(env({ AFROEAT_ENV: ' Staging ', STRIPE_SECRET_KEY: 'rk_test_abc' })), false);
});

test('staging + clé LIVE ou sans clé : verrous restent fermés', () => {
  assert.equal(isProductionLocked(env({ AFROEAT_ENV: 'staging', STRIPE_SECRET_KEY: 'sk_live_abc' })), true);
  assert.equal(isProductionLocked(env({ AFROEAT_ENV: 'staging' })), true);
  assert.equal(isProductionLocked(env({ AFROEAT_ENV: 'prod', STRIPE_SECRET_KEY: 'sk_test_abc' })), true);
});

test('hors production : pas de verrou', () => {
  assert.equal(isProductionLocked({ NODE_ENV: 'development' }), false);
  assert.equal(isProductionLocked({}), false);
});

test('commande, paiement et versements passent tous par le même verrou', () => {
  for (const file of ['controllers/paymentController.js', 'controllers/orderController.js', 'utils/marketplacePayouts.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(src, /NODE_ENV\s*[!=]==\s*'production'/, file);
    assert.match(src, /isProductionLocked|isRealProduction/, file);
  }
});

const live = (extra) => env({
  AFROEAT_LIVE_COMMERCE: 'open',
  STRIPE_SECRET_KEY: 'sk_live_abc',
  STRIPE_WEBHOOK_SECRET: 'whsec_abc',
  STRIPE_CONNECT_PAYOUTS_ENABLED: 'true',
  STRIPE_PLATFORM_COUNTRY: 'CH',
  STRIPE_CONNECT_COUNTRIES: 'CH,FR',
  MARKETPLACE_RATES_JSON: '{"CHF":{"commissionBps":1500,"courierPayoutBps":8000}}',
  ...extra,
});

test('vraie production : ouverte seulement avec la décision explicite ET la configuration complète', () => {
  assert.equal(isLiveCommerceOpen(live({})), true);
  assert.equal(isProductionLocked(live({})), false);
  assert.equal(isRealProduction(live({})), true);
});

test('vraie production : reste verrouillée si un seul élément manque', () => {
  assert.equal(isProductionLocked(live({ AFROEAT_LIVE_COMMERCE: '' })), true);
  assert.equal(isProductionLocked(live({ AFROEAT_LIVE_COMMERCE: 'true' })), true);
  assert.equal(isProductionLocked(live({ STRIPE_SECRET_KEY: 'sk_test_abc' })), true);
  assert.equal(isProductionLocked(live({ STRIPE_SECRET_KEY: '' })), true);
  assert.equal(isProductionLocked(live({ STRIPE_WEBHOOK_SECRET: '' })), true);
  assert.equal(isProductionLocked(live({ MARKETPLACE_RATES_JSON: '' })), true);
});

test('la décision d’ouverture ne change rien hors production réelle', () => {
  assert.equal(isLiveCommerceOpen({ NODE_ENV: 'development', AFROEAT_LIVE_COMMERCE: 'open', STRIPE_SECRET_KEY: 'sk_live_abc' }), false);
  assert.equal(isLiveCommerceOpen(live({ AFROEAT_ENV: 'staging', STRIPE_SECRET_KEY: 'sk_test_abc' })), false);
});

test('le paiement à la livraison et les versements suivent la vraie production, pas le verrou', () => {
  const pay = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'paymentController.js'), 'utf8');
  assert.match(pay, /const decision = cashDecision\(order\);\s+if \(!decision\.allowed\)/);
  assert.match(pay, /let cash = isCashEnabled\(\)/);
  assert.match(pay, /hasStripeTestSecret\(\) \|\| isLiveCommerceOpen\(\)/);
  const payouts = fs.readFileSync(path.join(__dirname, '..', 'utils', 'marketplacePayouts.js'), 'utf8');
  assert.match(payouts, /if \(isRealProduction\(\)\) \{\s+return secretKey\.startsWith\('sk_live_'\)/);
});

test('vraie production : taux invalides ou vide et secrets webhook mal formés refusés', () => {
  const invalidRates = [
    '{}', '[]', 'null', 'true', 'oops',
    '{"ch":{"commissionBps":1,"courierPayoutBps":2}}',
    '{"CHF":null}', '{"CHF":{"commissionBps":-1,"courierPayoutBps":8000}}',
    '{"CHF":{"commissionBps":10001,"courierPayoutBps":8000}}',
    '{"CHF":{"commissionBps":1500,"courierPayoutBps":"8000"}}',
    '{"CHF":{"commissionBps":1500}}',
    '{"CHF":{"commissionBps":0.5,"courierPayoutBps":8000}}',
    undefined, null, ' '
  ];
  for (const raw of invalidRates) {
    assert.equal(isLiveCommerceOpen(live({ MARKETPLACE_RATES_JSON: raw })), false, String(raw));
    assert.equal(isProductionLocked(live({ MARKETPLACE_RATES_JSON: raw })), true, String(raw));
  }
  for (const secret of ['abc', 'whsec_', 'whsec_ space']) {
    assert.equal(isProductionLocked(live({ STRIPE_WEBHOOK_SECRET: secret })), true, secret);
  }
  assert.equal(isLiveCommerceOpen(live({})), true);
  assert.equal(isLiveCommerceOpen(live({ MARKETPLACE_RATES_JSON: '{"EUR":{"commissionBps":0,"courierPayoutBps":10000}}' })), true);
  assert.equal(isProductionLocked(live({ AFROEAT_ENV:'staging', STRIPE_SECRET_KEY:'sk_test_abc', MARKETPLACE_RATES_JSON:'oops' })), false);
});

test('createOrder refuse une devise sans taux en production réelle, même si les versements Connect sont désactivés', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'orderController.js'), 'utf8');
  const start = source.indexOf('    let marketplaceRates;');
  const end = source.indexOf('    // À emporter : le commerce remet lui-même', start);
  assert.ok(start >= 0 && end > start);
  const { loadMarketplaceRates } = require('../config/marketplaceRates');
  const gate = new Function('getMarketplaceRates', 'pricing', 'res', 'isRealProduction', 'isConnectPayoutsEnabled', 'console', source.slice(start, end) + '\nreturn {status:200,rates:marketplaceRates};');
  const run = (env,currency,payouts) => gate(cur => loadMarketplaceRates(env.MARKETPLACE_RATES_JSON ?? '')[cur] || null, {currency}, {status:status=>({json:body=>({status,body})})}, () => isRealProduction(env), () => payouts, {error:()=>{}});
  const e = live({});
  const st = live({ AFROEAT_ENV:'staging', STRIPE_SECRET_KEY:'sk_test_abc' });
  const missing = run(e,'EUR',false);
  assert.equal(missing.status,503);
  assert.equal(missing.body.code,'MARKETPLACE_RATES_UNAVAILABLE');
  for (const [env,currency,payouts,expected] of [[e,'CHF',false,200],[e,'CHF',true,200],[e,'EUR',true,503],[st,'EUR',false,200],[st,'EUR',true,503],[st,'CHF',false,200],[st,'CHF',true,200],[{NODE_ENV:'development'},'EUR',false,200],[{NODE_ENV:'development'},'EUR',true,503],[live({MARKETPLACE_RATES_JSON:'oops'}),'EUR',false,503]]) {
    assert.equal(run(env,currency,payouts).status,expected,`${currency}/${payouts}/${expected}`);
  }
});

test('sandbox UI commerce is enabled only with exact connected test database and Stripe TEST, never live', () => {
  const { getMarketplaceCommerceStatus } = require('../utils/runtimeEnvironment');
  const safe = env({AFROEAT_ENV:'staging',STRIPE_SECRET_KEY:'sk_test_abc'});
  const connection = {readyState:1,name:'afroeat_test'};
  assert.deepEqual(getMarketplaceCommerceStatus(safe,connection), {marketplaceCommerceEnabled:false,marketplaceTestCommerceEnabled:true});
  for(const db of [null,{}, {readyState:0,name:'afroeat_test'},{readyState:1,name:'afroeatDB'},{readyState:1,name:'afroeat_staging'},{readyState:1,name:'afroeat-test'}]){
    assert.deepEqual(getMarketplaceCommerceStatus(safe,db), {marketplaceCommerceEnabled:false,marketplaceTestCommerceEnabled:false});
  }
  assert.equal(getMarketplaceCommerceStatus({...safe,STRIPE_SECRET_KEY:'sk_live_abc'},connection).marketplaceTestCommerceEnabled,false);
  assert.equal(getMarketplaceCommerceStatus({...safe,AFROEAT_ENV:'production'},connection).marketplaceTestCommerceEnabled,false);
  assert.deepEqual(getMarketplaceCommerceStatus(live({AFROEAT_LIVE_RESTAURANT_IDS:'6afd85d73dfb3ecddcef3bf8'}),{readyState:1,name:'afroeatDB'}),{marketplaceCommerceEnabled:true,marketplaceTestCommerceEnabled:false});
});

test('pilot allowlist refuses missing/malformed/live nonpartner IDs and requires verified owner',()=>{
 const {liveRestaurantIds,isLiveRestaurantListed,isRestaurantOnlineOrderingEligible,isVerifiedRestaurantOwner,getMarketplaceCommerceStatus}=require('../utils/runtimeEnvironment');
 const id='6afd85d73dfb3ecddcef3bf8', unrelated='6b099880046072242ae861f6';
 for (const invalid of [undefined,'','*','everything',id+',oops',id+',']){
  const e=live({AFROEAT_LIVE_RESTAURANT_IDS:invalid});
  assert.deepEqual(liveRestaurantIds(e),[]);
  assert.equal(getMarketplaceCommerceStatus(e).marketplaceCommerceEnabled,false);
  assert.equal(isRestaurantOnlineOrderingEligible({_id:id,owner:'owner',isActive:true},e),false);
 }
 const e=live({AFROEAT_LIVE_RESTAURANT_IDS:id});
 assert.equal(getMarketplaceCommerceStatus(e).marketplaceCommerceEnabled,true);
 assert.equal(isLiveRestaurantListed(id,e),true);
 assert.equal(isLiveRestaurantListed(unrelated,e),false);
 assert.equal(isRestaurantOnlineOrderingEligible({_id:id,owner:'owner',isActive:true},e),false);
 assert.equal(isRestaurantOnlineOrderingEligible({_id:id,owner:'owner',isActive:true,commercialActivatedAt:new Date()},e),true);
 assert.equal(isRestaurantOnlineOrderingEligible({_id:unrelated,owner:'owner',isActive:true},e),false);
 assert.equal(isRestaurantOnlineOrderingEligible({_id:id,owner:null,isActive:true},e),false);
 assert.equal(isRestaurantOnlineOrderingEligible({_id:id,owner:'owner',isActive:false},e),false);
 const owner={role:'restaurant',accountStatus:'active',isIdentityVerified:true,isWorkAuthorized:true};
 assert.equal(isVerifiedRestaurantOwner(owner),true);
 for(const bad of [{role:'admin'},{accountStatus:'pending_verification'},{accountStatus:'suspended'},{isIdentityVerified:false},{isWorkAuthorized:false}])assert.equal(isVerifiedRestaurantOwner({...owner,...bad}),false);
 const sandbox=env({AFROEAT_ENV:'staging',STRIPE_SECRET_KEY:'sk_test_ok'});
 assert.equal(isRestaurantOnlineOrderingEligible({_id:id,owner:'owner',isActive:true},sandbox),true);
});

test('commerce live remains closed when automatic settlement configuration is incomplete',()=>{
 for (const override of [{STRIPE_CONNECT_PAYOUTS_ENABLED:'false'},{STRIPE_CONNECT_PAYOUTS_ENABLED:''},{STRIPE_PLATFORM_COUNTRY:''},{STRIPE_PLATFORM_COUNTRY:'CHE'},{STRIPE_CONNECT_COUNTRIES:''},{STRIPE_CONNECT_COUNTRIES:'CH,invalid'},{STRIPE_SECRET_KEY:'rk_live_fixture'}]) {
  assert.equal(isLiveCommerceOpen(live(override)),false,JSON.stringify(override));
 }
});
