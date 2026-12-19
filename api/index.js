// Point d'entrée serverless (Vercel). Réutilise l'application Express existante
// et garde une connexion MongoDB en cache entre les invocations.
const mongoose = require('mongoose');
const { timingSafeEqual } = require('node:crypto');
let app;
const { assertDatabaseEnvironment } = require('../utils/databaseEnvironment');

const MONGO_URI = String(process.env.MONGO_URI || '').trim();
const DEPLOY_ENVIRONMENT = String(process.env.AFROEAT_DEPLOY_ENV || '').trim();
const EXPECTED_DATABASE_NAME = 'afroeat_test';
const previewToken = Buffer.from(String(process.env.AFROEAT_QA_TOKEN || ''));
const initialStripeTestKey = String(process.env.STRIPE_SECRET_KEY || '');
const stripeTest = /^(sk|rk)_test_[A-Za-z0-9]+$/.test(String(process.env.STRIPE_SECRET_KEY || ''));
let connecting = null;

const ensureDatabase = async () => {
  const jwtSecret = String(process.env.JWT_SECRET || '').trim();
  const isPlaceholderJwtSecret = /^(replace|change[-_ ]?me|placeholder|example)/i.test(jwtSecret);
  if (!jwtSecret || jwtSecret.length < 32 || isPlaceholderJwtSecret) {
    throw new Error('JWT_SECRET manquant, trop faible ou encore défini sur une valeur de remplacement');
  }

  const verifyDatabase = () =>
    (mongoose.connection?.name !== EXPECTED_DATABASE_NAME
      ? (() => { throw new Error('Base de test non vérifiée'); })() : assertDatabaseEnvironment({
      deployEnvironment: DEPLOY_ENVIRONMENT,
      expectedDatabaseName: EXPECTED_DATABASE_NAME,
      actualDatabaseName: mongoose.connection?.name,
    }));

  if (mongoose.connection.readyState === 1) {
    verifyDatabase();
    return;
  }

  if (!MONGO_URI) {
    throw new Error('MONGO_URI manquant');
  }

  if (!connecting) {
    connecting = mongoose
      .connect(MONGO_URI, {
        // Les index sont créés explicitement avec `npm run db:sync-indexes`.
        dbName: EXPECTED_DATABASE_NAME,
        autoIndex: false,
        maxPoolSize: 5,
        serverSelectionTimeoutMS: 10000,
        socketTimeoutMS: 45000,
      })
      .finally(() => {
        // Ne conserver que la tentative en cours : une connexion qui tombe
        // après un succès doit déclencher une nouvelle tentative.
        connecting = null;
      });
  }

  await connecting;
  if (mongoose.connection.readyState !== 1) {
    throw new Error('La connexion MongoDB n’est pas prête.');
  }
  verifyDatabase();
};


async function verifyStripeSandbox(res) {
  const key = initialStripeTestKey;
  if (!/^(?:sk|rk)_test_[A-Za-z0-9]+$/.test(key)) {
    res.status(503).json({ready:false, reason:'test_key_required'});
    return;
  }
  const read = async (path) => {
    const r = await fetch('https://api.stripe.com/v1/' + path, {
      headers: {Authorization:'Bearer '+key}, redirect:'error', signal:AbortSignal.timeout(6000),
    });
    return r.ok ? {data:await r.json()} : {status:r.status};
  };
  try {
    const balance = await read('balance');
    if (balance.data?.livemode !== false) {
      res.status(503).json({ready:false, reason:'stripe_test_mode_not_confirmed', status:balance.status || null});
      return;
    }
    const [account, partners, endpoints] = await Promise.all([
      read('account'), read('accounts?limit=100'), read('webhook_endpoints?limit=100'),
    ]);
    const provider = account.data;
    const identity = [provider?.business_profile?.name, provider?.settings?.dashboard?.display_name]
      .filter(Boolean).join(' ').toLowerCase();
    const rows = partners.data?.data;
    const webhooks = endpoints.data?.data;
    const finance = (w) => w.enabled_events?.some((event) => event === 'payment_intent.succeeded' || event === '*');
    const connect = (w) => w.enabled_events?.some((event) => event === 'account.updated' || event === '*');
    const base = 'https://afroeat-api-test.vercel.app/api/payments/webhook';
    res.setHeader('Cache-Control','no-store');
    res.status(200).json({
      mode:'test',
      projectIdentity: /afro[\s-]*eat/.test(identity) ? 'afroeat' : /sweltr/.test(identity) ? 'sweltr' : 'unconfirmed',
      partnersReadable:Array.isArray(rows), partnerCount:Array.isArray(rows)?rows.length:null,
      partnersTransferReady:Array.isArray(rows)?rows.filter(x=>x.capabilities?.transfers==='active').length:null,
      partnerListTruncated:partners.data?.has_more ?? null,
      webhooksReadable:Array.isArray(webhooks),
      paymentWebhookActive:Array.isArray(webhooks)?webhooks.some(w=>w.livemode===false&&w.status==='enabled'&&w.url===base&&finance(w)):null,
      connectWebhookActive:Array.isArray(webhooks)?webhooks.some(w=>w.livemode===false&&w.status==='enabled'&&w.url===base+'/connect'&&connect(w)):null,
      paymentWebhookSecretConfigured:Boolean(process.env.STRIPE_WEBHOOK_SECRET),
      connectWebhookSecretConfigured:Boolean(process.env.STRIPE_CONNECT_WEBHOOK_SECRET),
    });
  } catch { res.status(503).json({ready:false,reason:'stripe_probe_unavailable'}); }
}

// Temporary release QA: a single clearly fictitious French direct-charge merchant.
async function provisionTestPartners(res, action='provision') {
  let step = 'verify';
  const call = async (path, params, idem, connectedId) => {
    const headers = {Authorization:'Bearer '+initialStripeTestKey,'Stripe-Version':'2026-11-18.endive'};
    const form = params && path.startsWith('v1/');
    if (connectedId) headers['Stripe-Account'] = connectedId;
    if (params) {
      headers['Content-Type'] = form?'application/x-www-form-urlencoded':'application/json';
      headers['Idempotency-Key'] = idem;
    }
    const response = await fetch('https://api.stripe.com/'+path,{
      headers,method:params?'POST':'GET',body:params?(form?new URLSearchParams(params):JSON.stringify(params)):undefined,
      redirect:'error', signal:AbortSignal.timeout(6000),
    });
    const data=await response.json();
    if (!response.ok) {
      const failure = new Error('Stripe rejected the request');
      failure.code=data.error?.code; failure.providerStatus=response.status;
      failure.category=data.error?.type;
      failure.param=data.error?.param;
      const message = String(data.error?.message || '');
      failure.inactiveConnect = /signed up for Connect|enable Connect|platform profile|platform.*not.*enabled/i.test(message);
      failure.countryRestriction = /cross.border|different country|not supported in|cannot create.*country/i.test(message);
      failure.notes = ['limit','account responsibilities','country','recipient','dashboard','stripe_transfers','profile','enable','organic','sandbox'].filter(part=>message.toLowerCase().includes(part));
      failure.legacyRestriction = /legacy|Accounts v2|account type.*not supported/i.test(message);
      throw failure;
    }
    return data;
  };
  const fixture = 'afroeat-qa-20261214-direct-eur';
  res.setHeader('Cache-Control','no-store');
  try {
    const [balance, platform] = await Promise.all([call('v1/balance'),call('v1/account')]);
    if (balance.livemode !== false || platform.id !== 'acct_1UUOnM2FmEO4VuXj') {
      return res.status(503).json({ready:false, reason:'sandbox_identity_mismatch'});
    }
    step='list';
    const existing = await call('v2/core/accounts');
    if (existing.has_more || existing.next_page_url) return res.status(409).json({ready:false,reason:'partner_list_not_complete'});
    const out = [];
    for (const role of ['restaurant']) {
      const matches = existing.data.filter(a => a.metadata?.qa_fixture === fixture && a.metadata?.qa_role === role);
      if (matches.length > 1) throw new Error('duplicate_fixture');
      let account = matches[0];
      step='create_'+role;
      if (!account && action!=='provision') return res.status(409).json({ready:false,reason:'test_fixture_required'});
      if (!account) account = await call('v2/core/accounts',{
        display_name:'AfroEat QA '+role+' (TEST UNIQUEMENT)', contact_email:'afroeat-qa-'+role+'@example.com',
        identity:{country:'fr'}, dashboard:'full',
        defaults:{responsibilities:{fees_collector:'stripe',losses_collector:'stripe'}},
        configuration:{merchant:{capabilities:{card_payments:{requested:true}}}},
        metadata:{qa_fixture:fixture,qa_role:role,platform:'afroeat'}, include:['identity','configuration.merchant','requirements','defaults'],
      },fixture+'-v2-'+role);
      else {
        step='retrieve_test_restaurant';
        if (!/^acct_[A-Za-z0-9]+$/.test(account.id)) throw new Error('invalid_account_id');
        account = await call('v2/core/accounts/'+account.id+'?include[0]=identity&include[1]=configuration.merchant&include[2]=requirements&include[3]=defaults');
        if (account.metadata?.qa_fixture!==fixture || account.metadata?.qa_role!==role) throw new Error('fixture_mismatch');
      }
      const config=account.configuration?.merchant;
      if (action==='onboard') {
        step='test_onboarding_link';
        const target='https://afroeat-api-test.vercel.app/health';
        const link=await call('v2/core/account_links',{account:account.id,use_case:{type:'account_onboarding',account_onboarding:{refresh_url:target,return_url:target}}},fixture+'-onboarding-'+Math.floor(Date.now()/60000));
        if (new URL(link.url).origin!=='https://connect.stripe.com') throw new Error('invalid_host');
        return res.status(200).json({mode:'test',url:link.url,expiresAt:link.expires_at});
      }
      if (action==='charge') {
        if (config?.capabilities?.card_payments?.status !== 'active') return res.status(409).json({ready:false,reason:'test_merchant_onboarding_incomplete'});
        step='assert_test_merchant';
        const merchantBalance=await call('v1/balance',null,null,account.id);
        if (merchantBalance.livemode!==false || account.defaults?.responsibilities?.fees_collector!=='stripe' || account.defaults?.responsibilities?.losses_collector!=='stripe') return res.status(503).json({ready:false,reason:'test_merchant_not_confirmed'});
        step='test_charge';
        const pi=await call('v1/payment_intents',{amount:'2450',currency:'eur',payment_method:'pm_card_visa','payment_method_types[]':'card',confirm:'true',application_fee_amount:'100','metadata[qa_fixture]':fixture},fixture+'-charge-v1',account.id);
        if(pi.livemode!==false||pi.status!=='succeeded'||pi.application_fee_amount!==100) return res.status(409).json({ready:false,reason:'test_charge_not_verified'});
        const charge=await call('v1/charges/'+pi.latest_charge,null,null,account.id);
        if(!charge?.application_fee) return res.status(409).json({ready:false,reason:'fee_not_yet_available',chargedMinor:pi.amount});
        const fee=await call('v1/application_fees/'+charge.application_fee);
        if(fee.livemode!==false||fee.amount!==100||fee.account!==account.id) return res.status(409).json({ready:false,reason:'test_fee_not_verified'});
        step='test_refund';
        const refund=await call('v1/refunds',{payment_intent:pi.id,refund_application_fee:'true'},fixture+'-refund-v1',account.id);
        const feeAfter=await call('v1/application_fees/'+charge.application_fee);
        return res.status(200).json({mode:'test',chargedMinor:pi.amount,commissionMinor:fee.amount,currency:fee.currency,restaurantChargeVerified:true,refundStatus:refund.status,refundMinor:refund.amount,commissionRefundedMinor:feeAfter.amount_refunded});
      }
      out.push({role, created:Boolean(account.id?.startsWith('acct_')),dashboard:account.dashboard,fees:account.defaults?.responsibilities?.fees_collector,losses:account.defaults?.responsibilities?.losses_collector,country:account.identity?.country || null,cardPayments:config?.capabilities?.card_payments?.status || null,requirementsDue:account.requirements?.entries?.length ?? null});
    }
    return res.status(200).json({mode:'test', accounts:out});
  } catch (e) {
    const safe = typeof e?.code==='string' && /^[a-z_]{1,64}$/.test(e.code) ? e.code : 'stripe_request_failed';
    return res.status(503).json({ready:false,reason:safe,step,providerStatus:e?.providerStatus||null,category:/^[a-z_]{1,64}$/.test(e?.category||'')?e.category:null,param:/^[a-z_\[\]]{1,64}$/.test(e?.param||'')?e.param:null,inactiveConnect:!!e?.inactiveConnect,countryRestriction:!!e?.countryRestriction,legacyRestriction:!!e?.legacyRestriction,notes:e?.notes||[]});
  }
}

module.exports = async (req, res) => {
  const isHealthCheck = String(req.url || '').split('?')[0] === '/health';

  const supplied = Buffer.from(String(req.headers['x-afroeat-qa-token'] || ''));
  if (process.env.VERCEL_ENV !== 'preview' || previewToken.length < 32 || supplied.length !== previewToken.length || !timingSafeEqual(supplied, previewToken)) {
    res.statusCode = 404;
    res.end();
    return;
  }
  const pathname = String(req.url || '').split('?')[0];
  if (!['/health','/qa-fixtures','/qa-stripe-readiness','/qa-stripe-partners','/qa-stripe-direct-onboard','/qa-stripe-direct-charge'].includes(pathname) && !/^\/api\/(orders|admin\/orders|delivery)(\/|$)/.test(pathname)) {
    res.statusCode = 404;
    res.end();
    return;
  }
  try {
    if (!stripeTest || DEPLOY_ENVIRONMENT === 'production' || process.env.AFROEAT_ENV !== 'staging') throw new Error('Configuration de test non vérifiée');
    await ensureDatabase();
  } catch (error) {
    console.error('MongoDB indisponible =>', error?.message);

    // Toute erreur de disponibilité ou d'identité de base doit rester fail-closed,
    // y compris sur /health (ne jamais déclarer prête une API sur la mauvaise base).
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        success: false,
        message: isHealthCheck
          ? 'API non prête : vérifier la connexion et la base MongoDB configurée.'
          : 'Base de données indisponible.',
      })
    );
    return;
  }

  if (['/qa-stripe-partners','/qa-stripe-direct-onboard','/qa-stripe-direct-charge'].includes(pathname)) {
    if (req.method !== 'POST' || Date.now() > Date.parse('2026-12-14T17:00:00Z')) return res.status(404).end();
    return provisionTestPartners(res, pathname.endsWith('-onboard') ? 'onboard' : pathname.endsWith('-charge') ? 'charge' : 'provision');
  }
  if (pathname === '/qa-stripe-readiness') {
    if (req.method !== 'GET') return res.status(404).end();
    return verifyStripeSandbox(res);
  }
  if (!app) {
    delete process.env.RESEND_API_KEY;
    delete process.env.CRON_SECRET;
    process.env.STRIPE_CONNECT_PAYOUTS_ENABLED = 'false';
    process.env.STRIPE_SECRET_KEY = '';
    process.env.HEALTH_DETAILS_TOKEN = previewToken.toString();
    app = require('../server');
  }
  if (pathname === '/qa-fixtures') return require('../utils/qaFixtures')(req,res,previewToken.toString());
  req.headers['x-health-token'] = previewToken.toString();
  return app(req, res);
};
