'use strict';
const { randomBytes, createHmac, timingSafeEqual } = require('node:crypto');
const {parseImageDataUrl}=require('./profileAvatarValidation.cjs');

const ROUTE = '/api/web-session';
const SESSION = '__Host-afroeat_session';
const CHALLENGE = '__Host-afroeat_challenge';
const CSRF = '__Host-afroeat_csrf';
const MAX_BODY = 2_000_000;
const MAX_RESPONSE = 4_000_000;
const MODES = Object.freeze({
  TEST: 'https://afroeat-api-test.vercel.app/api',
  LIVE: 'https://afroeat-api-staging.vercel.app/api',
});
const LIVE_HOSTS = new Set(['afroeat-app.vercel.app','afroeat-admin.vercel.app']);
const ID = '[0-9a-fA-F]{24}';
const INVITE = '[0-9a-f]{64}';
const PM = 'pm_[A-Za-z0-9_]{1,120}';
const rules = [];
const add = (method, path, type) => rules.push({ method, path: new RegExp('^'+path+'$'), type });
for (const path of ['/restaurants','/restaurants/nearby','/restaurants/commerce-status',
  '/places/nearby','/places/groceries/nearby','/menu','/menu/restaurant/'+ID,
  '/restaurants/'+ID,'/restaurants/'+ID+'/reviews','/menu/'+ID,
  '/partner-applications/terms','/partner-applications/invite/'+INVITE]) add('GET',path,'public');
for (const path of ['/users/forgot-password','/users/reset-password','/partner-applications','/monitoring/client-error',
  '/partner-applications/invite/'+INVITE+'/register']) add('POST',path,'public');
for (const path of ['/users/login','/users/register','/users/login/2fa']) add('POST',path,'auth');
add('POST','/users/logout','logout');
for (const path of ['/users/me','/users/drivers','/users/me/export','/users/me/referral','/users/me/addresses','/users/me/favorites',
  '/restaurants/my','/orders','/orders/delivery','/orders/'+ID,'/orders/restaurant/'+ID,
  '/orders/'+ID+'/(messages|tracking|review)','/verification/me','/support/tickets(/mine)?',
  '/payments/methods','/payments/cards','/payments/connect/status',
  '/delivery/(profile|overview|stats|earnings|available-orders|orders|current-order)','/delivery/orders/'+ID]) add('GET',path,'protected');
for (const path of ['/users/me','/users/me/password','/users/me/favorites/'+ID,'/restaurants/'+ID,'/menu/'+ID,
  '/orders/'+ID+'/(status|assign-driver|driver-location)','/delivery/(availability|location)','/delivery/orders/'+ID+'/status']) add('PUT',path,'protected');
for (const path of ['/users/me/account','/users/me/addresses/'+ID,'/users/me/favorites/'+ID,'/menu/'+ID,
  '/restaurants/'+ID,'/verification/documents/'+ID,'/payments/cards/'+PM]) add('DELETE',path,'protected');
for (const path of ['/users/me/addresses','/restaurants','/menu','/images','/verification/documents',
  '/orders','/orders/quote','/orders/'+ID+'/(messages|review)','/support/tickets',
  '/delivery/orders/'+ID+'/accept','/payments/(checkout|cash|confirm|create-payment-intent)',
  '/payments/cards/(setup-session|setup-intent)','/payments/connect/(onboarding-link|dashboard-link)']) add('POST',path,'protected');
add('PATCH','/payments/cards/'+PM+'/default','protected');
for (const path of ['/admin/(dashboard|ops|users|restaurants|drivers|orders|partner-applications|audit-logs|errors|promo-codes|verification|fleet/map|orders/live|drivers/live|cash-ledger|2fa/status)',
  '/admin/(users|restaurants|drivers|orders|audit-logs)/'+ID,'/admin/verification/'+ID+'/file','/admin/verification/requests/'+ID,
  '/payments/connect/reconciliation','/admin/ledger/summary']) add('GET',path,'admin');
for (const path of ['/admin/users/'+ID+'/(status|verification)','/admin/partner-applications/'+ID,
  '/admin/restaurants/'+ID+'/status','/admin/drivers/'+ID+'/status']) add('PUT',path,'admin');
for (const path of ['/admin/(errors/'+ID+'/resolve|promo-codes/'+ID+'|verification/'+ID+'|reviews/'+ID+')','/support/tickets/'+ID]) add('PATCH',path,'admin');
for (const path of ['/admin/verification/requests','/admin/verification/requests/revoke','/admin/(2fa/(setup|enable|disable)|promo-codes|cash-ledger/(restaurant|driver)/'+ID+'/settle)',
  '/payments/(refund|connect/reconcile/'+ID+'|connect/reconciliation/'+ID+'/resolve)']) add('POST',path,'admin');
add('DELETE','/orders/'+ID,'admin');
// Deliberately omitted: cron, webhooks, arbitrary upload, token-bearing admin invite generation,
// unknown paths/methods. Backend still decides authorization and commerce availability.

function validateSiteOrigin(value,mode) {
  if (typeof value!=='string' || !value || value.length>200) throw Error('BFF_CONFIG');
  const url=new URL(value);
  if (url.protocol!=='https:' || url.origin!==value || url.port || url.username ||
      url.password || url.pathname!=='/' || url.search || url.hash) throw Error('BFF_CONFIG');
  const host=url.hostname;
  if (mode==='LIVE' ? !LIVE_HOSTS.has(host) : LIVE_HOSTS.has(host) || !/^afroeat-(app|admin)(?:-[a-z0-9-]+)\.vercel\.app$/.test(host)) throw Error('BFF_CONFIG');
  return url.origin;
}
function getConfig(env,requestOrigin) {
  const mode=env.AFROEAT_BFF_MODE;
  if (!Object.hasOwn(MODES,mode)) throw Error('BFF_CONFIG');
  const single=env.AFROEAT_BFF_SITE_ORIGIN, multi=env.AFROEAT_BFF_SITE_ORIGINS;
  if ((single!==undefined)===(multi!==undefined)) throw Error('BFF_CONFIG');
  const candidates=multi!==undefined ? (typeof multi==='string' ? multi.split(',') : []) : [single];
  if (!candidates.length || candidates.length>8) throw Error('BFF_CONFIG');
  const origins=candidates.map(value=>validateSiteOrigin(value,mode));
  if (new Set(origins).size!==origins.length) throw Error('BFF_CONFIG');
  // Only request.url origin from the service adapter may select a configured
  // alias. No Origin, Host or X-Forwarded-Host value is used for selection.
  const selected=requestOrigin===undefined && origins.length===1 ? origins[0] : requestOrigin;
  if (typeof selected!=='string' || !origins.includes(selected)) throw Error('BFF_REQUEST_ORIGIN');
  const host=new URL(selected).hostname;
  return Object.freeze({mode, origin:selected, base:MODES[mode], admin:host.startsWith('afroeat-admin')});
}
const jwtPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const isJWT = x => typeof x==='string' && x.length<3500 && jwtPattern.test(x);
const cookie = (name,value,age) => name+'='+value+'; Path=/; Max-Age='+age+'; Secure; HttpOnly; SameSite=Lax';
const expire = name => cookie(name,'',0);
const nonce = () => randomBytes(32).toString('hex');
const validNonce = x => typeof x==='string' && /^[0-9a-f]{64}$/.test(x);
const seal = (value,secret) => secret ? value+'.'+createHmac('sha256',secret).update('afroeat-csrf-v1:'+value).digest('hex') : value;
const constantEqual = (a,b) => typeof a==='string' && typeof b==='string' && Buffer.byteLength(a)===Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));
function readCookies(request) {
  const found = Object.create(null);
  for (const part of (request.headers.get('cookie')||'').split(';')) {
    const idx=part.indexOf('=');
    if (idx<0) continue;
    const name=part.slice(0,idx).trim();
    if (![SESSION,CHALLENGE,CSRF].includes(name)) continue;
    if (Object.hasOwn(found,name)) throw Error('COOKIE_DUPLICATE');
    found[name]=part.slice(idx+1).trim();
  }
  return found;
}
const response = (status,body,cookies=[],csrf=null) => {
  const headers=new Headers({'Cache-Control':'no-store, private','CDN-Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Vary':'Cookie, Origin'});
  if (body!==null) headers.set('Content-Type','application/json; charset=utf-8');
  for (const c of cookies) headers.append('Set-Cookie',c);
  if (csrf) headers.set('X-Afroeat-CSRF',csrf);
  return new Response(body===null?null:JSON.stringify(body),{status,headers});
};
const PAYMENT_ERROR_MESSAGES = Object.freeze({
  CARD_CUSTOMER_UNVERIFIED:'La référence de paiement doit être vérifiée. Contacte le support AfroEat.',
  CARD_CUSTOMER_RELINK_REQUIRED:'Enregistre à nouveau un moyen de paiement depuis ton profil.',
  CARD_SETUP_UNAVAILABLE:'L’enregistrement de cartes est temporairement indisponible.',
  CARD_CONSENT_REQUIRED:'Ton accord est nécessaire pour enregistrer une carte.',
  STRIPE_NOT_CONFIGURED:'Le service de paiement est temporairement indisponible.',
});
const fail = (status,code,cookies=[]) => response(status,{success:false,code,message:PAYMENT_ERROR_MESSAGES[code]||{
  400:'Requête invalide.',401:'Connexion nécessaire.',403:'Accès refusé.',404:'Ressource introuvable.',
  409:'Conflit de session.',410:'Ressource expirée.',413:'Requête trop volumineuse.',429:'Trop de requêtes.',
  502:'Réponse serveur invalide.',503:'Service temporairement indisponible.',
}[status]||'Requête refusée.'},cookies);
const rotate = (secret,age) => { const value=nonce(); return {value, header:cookie(CSRF,seal(value,secret),age)}; };
const maxAge = (token,max) => {
  if (!isJWT(token)) return 0;
  try {
    const exp=JSON.parse(Buffer.from(token.split('.')[1],'base64url')).exp;
    return Number.isSafeInteger(exp) ? Math.max(0,Math.min(max,exp-Math.floor(Date.now()/1000))) : 0;
  } catch { return 0; }
};
const USER_KEYS = new Set(['_id','id','name','firstName','lastName','email','role','phone','address','country','nationality','birthDate','isIdentityVerified','isWorkAuthorized','accountStatus','onboardingStatus']);
const safeCreatedAt=value=>{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))return null;
  const d=new Date(value), canonical=value.length===20?value.replace('Z','.000Z'):value;
  return Number.isFinite(d.getTime()) && d.toISOString()===canonical ? value : null;
};
const safeProfileImage=(value,config)=>{
  if(typeof value!=='string'||!value)return '';
  if(value.startsWith('data:'))return parseImageDataUrl(value).error?'':value;
  // The new private avatar is inline data. Older stored URL references may only
  // refer to a raster on this exact origin, or the fixed API image route; never
  // send a browser to an arbitrary external origin or URL containing credentials.
  if(value.length>1200||!config)return '';
  try {
    const u=new URL(value);
    if(u.protocol!=='https:'||u.href!==value||u.username||u.password||u.port||u.search||u.hash)return '';
    if(u.origin===new URL(config.base).origin && /^\/api\/images\/[a-f0-9]{24}$/.test(u.pathname))return value;
    if(u.origin===config.origin && /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)$/i.test(u.pathname))return value;
  }catch{}
  return '';
};
const safeUser = (user,config) => {
  if (!user || typeof user!=='object' || !/^[a-fA-F0-9]{24}$/.test(user._id||user.id||'') ||
      !['client','restaurant','livreur','admin'].includes(user.role)) return null;
  const result=Object.fromEntries(Object.entries(user).filter(([k,v])=>USER_KEYS.has(k) && (v===null||['string','boolean','number'].includes(typeof v))));
  // Distinguish unavailable dates from genuine dates, and preserve removal of
  // avatar; never forward internal profileAvatarData, alternate fields or metadata.
  result.createdAt=safeCreatedAt(user.createdAt);
  result.profileImage=safeProfileImage(user.profileImage,config);
  return result;
};
const SECRET_KEY=/^(token|access_?token|refresh_?token|jwt|challenge_?token|authorization|password|passwordHash)$/i;
const jwtAnywhere=/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
function scrub(value,secrets) {
  if (Array.isArray(value)) return value.map(v=>scrub(v,secrets));
  if (value && typeof value==='object') return Object.fromEntries(Object.entries(value)
    .filter(([k])=>!SECRET_KEY.test(k)&&!['__proto__','constructor','prototype'].includes(k))
    .map(([k,v])=>[k,scrub(v,secrets)]));
  if (typeof value==='string') {
    for (const secret of secrets) if (secret && value.includes(secret)) return '[redacted]';
    return value.replace(jwtAnywhere,'[redacted]');
  }
  return value;
}
async function limitedText(stream,limit) {
  if (!stream) return '';
  const reader=stream.getReader(); const chunks=[]; let size=0;
  try {
    for (;;) { const {done,value}=await reader.read(); if(done) break;
      size+=value.length; if(size>limit) throw Error('BODY_LIMIT'); chunks.push(Buffer.from(value)); }
    return Buffer.concat(chunks).toString('utf8');
  } finally { await reader.cancel().catch(()=>{}); }
}
const parseJson = async (stream,limit) => {
  const raw=await limitedText(stream,limit); return raw ? JSON.parse(raw) : {};
};
const ERROR_CODES = new Set(['CODE_INVALID','CHALLENGE_EXPIRED','ADMIN_2FA_REQUIRED','ACCOUNT_BLOCKED',
  'ORDER_INTENT_IN_FLIGHT','COMMERCE_PAUSED','MARKETPLACE_COMMERCE_DISABLED','INVALID_CREDENTIALS','ACCOUNT_HAS_ACTIVE_ORDERS','ADMIN_ORIGIN_REQUIRED','INVITE_INVALID','INVITE_EXPIRED','INVITE_USED']);
const CARD_CODES = new Set(['CARD_CUSTOMER_UNVERIFIED','CARD_CUSTOMER_RELINK_REQUIRED','CARD_SETUP_UNAVAILABLE','CARD_CONSENT_REQUIRED','STRIPE_NOT_CONFIGURED']);
function createGateway({config, fetchUpstream=fetch}) {
 return async function gateway(request) {
  try {
    const url=new URL(request.url), method=request.method.toUpperCase();
    if (url.origin!==config.origin || url.pathname!==ROUTE || url.hash) return fail(404,'BFF_PATH');
    if (request.headers.get('x-afroeat-web')!=='1' || request.headers.has('authorization') ||
        request.headers.get('sec-fetch-site')==='cross-site' ||
        (request.headers.has('origin') && request.headers.get('origin')!==config.origin)) return fail(403,'BFF_ORIGIN');
    const readOnly=method==='GET';
    if (!readOnly && request.headers.get('origin')!==config.origin) return fail(403,'BFF_ORIGIN');
    const path=url.searchParams.get('route');
    if (url.searchParams.getAll('route').length!==1 || !path || !/^\/[A-Za-z0-9/_-]+$/.test(path)||path.includes('//')) return fail(400,'BFF_ROUTE');
    url.searchParams.delete('route');
    for (const key of url.searchParams.keys()) if (!/^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(key) || /token|auth|secret|password/i.test(key)) return fail(400,'BFF_QUERY');
    if (url.search.length>4096) return fail(400,'BFF_QUERY');
    const cookies=readCookies(request);
    const session=cookies[SESSION]||'', challenge=cookies[CHALLENGE]||'';
    if ((session&&!isJWT(session))||(challenge&&!isJWT(challenge))||(session&&challenge)) return fail(401,'BFF_INVALID_COOKIE',[expire(SESSION),expire(CHALLENGE),expire(CSRF)]);
    const bound=session||challenge;
    const csrfCookie=cookies[CSRF]||'', currentNonce=csrfCookie.split('.')[0];
    const csrfValid=validNonce(currentNonce)&&constantEqual(csrfCookie,seal(currentNonce,bound));
    if (path==='/session/csrf') {
      if(!readOnly||url.search) return fail(400,'BFF_ROUTE');
      if(csrfValid) return response(200,{success:true,csrf:currentNonce});
      // Missing or invalid binding with an authenticated cookie must not rebind silently.
      if(bound) return fail(401,'BFF_CSRF_SESSION',[expire(SESSION),expire(CHALLENGE),expire(CSRF)]);
      const next=rotate('',3600); return response(200,{success:true,csrf:next.value},[next.header]);
    }
    let rule=rules.find(r=>r.method===method&&r.path.test(path));
    if (!rule || (rule.type==='admin'&&!config.admin)) return fail(404,'BFF_ROUTE');
    // Existing partner dashboard sends includeUnavailable=true with its session.
    // Only these exact read modes receive bearer credentials; the API verifies owner/role.
    if (readOnly && rule.type==='public' && /^\/menu(?:\/restaurant\/[a-fA-F0-9]{24}|\/[a-fA-F0-9]{24})?$/.test(path)) {
      if (['available','includeUnavailable'].some(key=>url.searchParams.getAll(key).length>1)) return fail(400,'BFF_QUERY');
      if (url.searchParams.get('includeUnavailable')==='true'||url.searchParams.get('available')==='false') rule={...rule,type:'protected'};
    }
    const needsSession=['protected','admin'].includes(rule.type);
    if (needsSession && (!session || request.headers.get('x-afroeat-session')!=='1')) return fail(401,'BFF_SESSION');
    if ((!readOnly||needsSession) && (!csrfValid||!constantEqual(request.headers.get('x-afroeat-csrf'),currentNonce))) return fail(403,'BFF_CSRF');
    if (['auth','logout'].includes(rule.type) && url.search) return fail(400,'BFF_QUERY');
    let body;
    if (!readOnly && (method!=='DELETE' || path==='/users/me/account')) {
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||'')) return fail(400,'BFF_CONTENT_TYPE');
      try { body=await parseJson(request.body,MAX_BODY); }
      catch(e) { return fail(e.message==='BODY_LIMIT'?413:400,'BFF_BODY'); }
      if(!body||typeof body!=='object'||Array.isArray(body)) return fail(400,'BFF_BODY');
    }
    if(rule.type==='auth') {
      if(session) return fail(409,'BFF_LOGOUT_FIRST');
      if(path==='/users/login/2fa') {
        if(!config.admin||!challenge||!maxAge(challenge,300)) return fail(401,'CHALLENGE_EXPIRED',[expire(CHALLENGE),expire(CSRF)]);
        if(typeof body.code!=='string'||body.code.length>20) return fail(400,'BFF_BODY');
        body={code:body.code,challengeToken:challenge};
      } else if(path==='/users/login') {
        if(!['client','restaurant','livreur','admin'].includes(body.role) || (body.role==='admin')!==config.admin) return fail(403,'BFF_ROLE');
        body={email:body.email,password:body.password,role:body.role};
      } else if(config.admin || !['client','restaurant','livreur'].includes(body.role)) return fail(403,'BFF_ROLE');
    }
    if(rule.type==='logout' && !session) {
      const next=rotate('',3600);
      return response(204,null,[expire(SESSION),expire(CHALLENGE),next.header],next.value);
    }
    const forwarded=new Headers({Accept:'application/json',Origin:config.origin});
    if(body!==undefined) forwarded.set('Content-Type','application/json');
    if(needsSession||rule.type==='logout') forwarded.set('Authorization','Bearer '+session);
    const key=request.headers.get('idempotency-key');
    if(key) {
      if(!/^[A-Za-z0-9_.:-]{1,160}$/.test(key)||path!=='/orders'||method!=='POST') return fail(400,'BFF_IDEMPOTENCY');
      forwarded.set('Idempotency-Key',key);
    }
    let upstream;
    try { upstream=await fetchUpstream(config.base+path+url.search,{method,headers:forwarded,
      body:body===undefined?undefined:JSON.stringify(body),redirect:'error',cache:'no-store',signal:readOnly&&rule.type==='public' ? AbortSignal.any([request.signal,AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000)}); }
    catch { return rule.type==='logout' ? fail(503,'BFF_LOGOUT_UNCONFIRMED',[expire(SESSION),expire(CHALLENGE),expire(CSRF)]) : fail(503,'BFF_UPSTREAM'); }
    if(rule.type==='logout') {
      // A non-204 or ambiguous transport failure is NOT a confirmed logout.
      const next=rotate('',3600);
      return upstream.status===204
        ? response(204,null,[expire(SESSION),expire(CHALLENGE),next.header],next.value)
        : fail(503,'BFF_LOGOUT_UNCONFIRMED',[expire(SESSION),expire(CHALLENGE),expire(CSRF)]);
    }
    let data;
    if(upstream.status===204) return response(204,null);
    try { if(!/application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(upstream.headers.get('content-type')||'')) throw Error();
      data=await parseJson(upstream.body,MAX_RESPONSE); }
    catch { return fail(502,'BFF_UPSTREAM_RESPONSE'); }
    if(!upstream.ok) {
      const status=[400,401,403,404,409,410,413,422,429].includes(upstream.status)?upstream.status:503;
      const cardRoute=/^\/payments\/(?:cards(?:\/|$)|checkout$|create-payment-intent$)/.test(path);
      const code=(ERROR_CODES.has(data?.code)||(cardRoute&&CARD_CODES.has(data?.code)))?data.code:'BFF_UPSTREAM_REJECTED';
      // Don't expose upstream error messages, payloads, diagnostic headers or tokens.
      const clear=(status===401&&needsSession&&!['/users/me/password'].includes(path)) || (code==='CHALLENGE_EXPIRED');
      return fail(status,code,clear?[expire(SESSION),expire(CHALLENGE),expire(CSRF)]:[]);
    }
    if(rule.type==='auth') {
      if(data?.requires2FA===true) {
        const age=maxAge(data.challengeToken,300);
        if(path!=='/users/login'||!config.admin||!age) return fail(502,'BFF_AUTH_RESPONSE');
        const next=rotate(data.challengeToken,age);
        return response(200,{success:true,requires2FA:true},[expire(SESSION),cookie(CHALLENGE,data.challengeToken,age),next.header],next.value);
      }
      const user=safeUser(data?.user,config), token=data?.token, age=maxAge(token,config.admin?8*3600:7*24*3600);
      if(!user||!age||(user.role==='admin')!==config.admin ||
        (['/users/login','/users/register'].includes(path)&&user.role!==body.role) || (path==='/users/login/2fa'&&user.role!=='admin')) return fail(502,'BFF_AUTH_RESPONSE');
      // An admin session can only be issued after the independent MFA step.
      if(config.admin&&path!=='/users/login/2fa') return fail(403,'BFF_ADMIN_MFA_REQUIRED');
      const next=rotate(token,age);
      return response(upstream.status,{success:true,sessionAuthenticated:true,user:scrub(user,[token,challenge])},
        [cookie(SESSION,token,age),expire(CHALLENGE),next.header],next.value);
    }
    if(path==='/users/me'&&['GET','PUT'].includes(method)) {
      const user=safeUser(data?.user,config);
      if(!user||(user.role==='admin')!==config.admin) return fail(401,'BFF_PROFILE',[expire(SESSION),expire(CHALLENGE),expire(CSRF)]);
      return response(200,{success:true,sessionAuthenticated:true,user:scrub(user,[session,challenge])});
    }
    return response(upstream.status,scrub(data,[session,challenge]));
  } catch { return fail(400,'BFF_REQUEST'); }
 };
}
module.exports={createGateway,getConfig,ROUTE,SESSION,CHALLENGE,CSRF};
