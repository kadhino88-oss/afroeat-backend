const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const script = path.join(root, 'scripts', 'stripe-recette.js');
// Fausses clés construites à l'exécution : aucun texte ressemblant à une clé Stripe n'est écrit dans le dépôt.
const fakeKey = (mode) => ['sk', mode, 'FAKEKEYFORTESTSONLY1234567890'].join('_');
const LIVE = fakeKey('live');
const TEST = fakeKey('test');

// Les garde-fous s'exécutent avant tout appel réseau : on peut les vérifier sans réseau.
const run = (env) =>
  spawnSync(process.execPath, [script], {
    env: { PATH: process.env.PATH, TEST_OWNER_PASSWORD: 'x', ...env },
    encoding: 'utf8',
    timeout: 20000,
  });

test('refuse une API qui n’est pas l’API de test', () => {
  const result = run({ STRIPE_TEST_SECRET_KEY: TEST, E2E_API_URL: 'https://afroeat-api-staging.vercel.app/api' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /API de TEST/);
});

test('refuse une clé Stripe réelle sans jamais l’afficher', () => {
  const result = run({ STRIPE_TEST_SECRET_KEY: LIVE });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /RÉELLE/);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(LIVE));
});

test('refuse l’absence de clé ou une clé inconnue, sans l’afficher', () => {
  const missing = run({});
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /sk_test_/);
  const odd = run({ STRIPE_SECRET_KEY: 'pas-une-cle-stripe-secrete' });
  assert.equal(odd.status, 1);
  assert.ok(!`${odd.stdout}${odd.stderr}`.includes('pas-une-cle-stripe-secrete'));
});

test('le mot de passe de test est exigé', () => {
  const result = spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH, STRIPE_TEST_SECRET_KEY: TEST }, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TEST_OWNER_PASSWORD/);
});

test('le bouton lit les secrets du dépôt (sans environnement) et refuse une clé réelle', () => {
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'stripe-recette-test.yml'), 'utf8');
  assert.doesNotMatch(wf, /^\s+environment:/m);
  assert.doesNotMatch(wf, /inputs\.environment/);
  assert.match(wf, /sk_live_\*\|rk_live_\*\)/);
  assert.match(wf, /TEST_MONGO_URI" = "\$PLACES_MONGO_URI"/);
  assert.doesNotMatch(wf, /toJSON\(secrets\)/); // jamais tous les secrets dans une étape
  assert.match(wf, /permissions:\n\s+contents: read/);
  const src = fs.readFileSync(script, 'utf8');
  assert.match(src, /livemode === true/);
  assert.doesNotMatch(src, /console\.(log|error)\([^)]*STRIPE_KEY/);
});

test('les étapes de refus et d’annulation exigent la bonne erreur Stripe (pas n’importe laquelle)', () => {
  const src = fs.readFileSync(script, 'utf8');
  assert.match(src, /error\?\.code === 'card_declined'/);
  assert.match(src, /payment_intent_unexpected_state/);
  assert.match(src, /resource_missing/);
  assert.doesNotMatch(src, /\|\| paid\.json\?\.error,/);
});
