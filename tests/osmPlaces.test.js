const test = require('node:test');
const assert = require('node:assert/strict');
const { featureToPlace } = require('../utils/osmPlaces');
const { toApi } = require('../utils/placeSearch');

const pt = (props, id = 'n123') => ({
  id,
  properties: props,
  geometry: { type: 'Point', coordinates: [6.14, 46.2] },
});

test('un restaurant nommé devient un lieu', () => {
  const p = featureToPlace(pt({ amenity: 'restaurant', name: 'Chez Awa', cuisine: 'senegalese' }), 'europe/switzerland');
  assert.equal(p.kind, 'restaurant');
  assert.equal(p.isAfrican, true);
  assert.deepEqual(p.location.coordinates, [6.14, 46.2]);
  assert.equal(p.region, 'europe/switzerland');
});

test('sans nom ou hors catégorie => ignoré', () => {
  assert.equal(featureToPlace(pt({ amenity: 'restaurant' })), null);
  assert.equal(featureToPlace(pt({ amenity: 'bank', name: 'X' })), null);
});

test('épicerie et polygone (centre calculé)', () => {
  const f = {
    id: 'w9',
    properties: { shop: 'convenience', name: 'Épicerie Baobab' },
    geometry: { type: 'Polygon', coordinates: [[[6, 46], [6.2, 46], [6.2, 46.2], [6, 46.2], [6, 46]]] },
  };
  const p = featureToPlace(f);
  assert.equal(p.kind, 'grocery');
  assert.ok(p.location.coordinates[0] > 6 && p.location.coordinates[0] < 6.2);
});

test('format de réponse API', () => {
  const api = toApi({
    osmKey: 'node/1', kind: 'grocery', isAfrican: true, name: 'A',
    location: { coordinates: [6.1, 46.2] }, distanceMeters: 1234,
  });
  assert.equal(api.id, 'osm-node-1');
  assert.equal(api.category, 'african-grocery');
  assert.equal(api.distanceKm, 1.2);
  assert.equal(api.latitude, 46.2);
});

test('limite de résultats : défaut 1000, plafond 3000', () => {
  const { clampLimit } = require('../utils/placeSearch');
  assert.equal(clampLimit(undefined), 1000);
  assert.equal(clampLimit('abc'), 1000);
  assert.equal(clampLimit(250), 250);
  assert.equal(clampLimit(999999), 3000);
});

test('catégories attendues par l\'appli', () => {
  const base = { osmKey: 'node/2', name: 'X', location: { coordinates: [6, 46] }, distanceMeters: 100 };
  assert.equal(toApi({ ...base, kind: 'grocery', isAfrican: true }).category, 'african-grocery');
  assert.equal(toApi({ ...base, kind: 'fast_food', isAfrican: true }).category, 'african-fast-food');
  assert.equal(toApi({ ...base, kind: 'fast_food', isAfrican: false }).category, 'restaurant');
  assert.equal(toApi({ ...base, kind: 'restaurant' }).category, 'restaurant');
});

test('une étiquette vague exotic ne suffit pas ; un commerce afro explicite est reconnu', () => {
  const p = featureToPlace({ id: 'n5', properties: { shop: 'convenience', name: 'Exotic Food Market' }, geometry: { type: 'Point', coordinates: [6, 46] } });
  assert.equal(p.isAfrican, false);
  const african = featureToPlace({ id: 'n6', properties: { shop: 'convenience', name: 'Afro Food Market' }, geometry: { type: 'Point', coordinates: [6, 46] } });
  assert.equal(african.isAfrican, true);
});

test('le workflow d\'import accepte plusieurs régions et protège la base', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'import-osm-places.yml'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'import-osm-places.js'), 'utf8');
  assert.match(wf, /regions:/);
  assert.match(wf, /african_only:/);
  assert.match(wf, /for REGION in \$LIST/);
  assert.match(script, /MAX_DB_MB/);
  assert.match(script, /AFRICAN_ONLY && !doc\.isAfrican/);
});

test('détection africaine : bons positifs, pas de faux positifs courants', () => {
  const { AFRICAN_RE } = require('../utils/osmPlaces');
  for (const t of ['Chez Awa sénégalais', 'Inside Africa Market', 'Afro Market', 'Mafé Express', "Cuisines d'Afrique", 'Gambia Corner']) {
    assert.ok(AFRICAN_RE.test(t), t);
  }
  for (const t of ['Pizzeria Gambini', 'Trattoria Maurizio', 'Afrodite Taverna', "McDonald's", 'Coop Pronto']) {
    assert.ok(!AFRICAN_RE.test(t), t);
  }
});

test('AFROEAT ne référence que des commerces africains par défaut', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const controller = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'placeController.js'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'import-osm-places.js'), 'utf8');
  const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'import-osm-places.yml'), 'utf8');
  assert.match(controller, /const africanOnly = req\.query\.all !== '1'/);
  assert.match(script, /AFRICAN_ONLY \|\| 'true'/);
  assert.match(wf, /default: true/);
});

test('commerces africains de toute taille : boutique de mode, coiffure, plats et pays variés', () => {
  const pt2 = (tags) => ({ id: 'node/9', properties: tags, geometry: { type: 'Point', coordinates: [6.1, 46.2] } });
  const shop = featureToPlace(pt2({ shop: 'hairdresser', name: 'Salon Afro Beauté' }));
  assert.equal(shop.kind, 'shop');
  assert.equal(shop.isAfrican, true);
  assert.equal(featureToPlace(pt2({ shop: 'clothes', name: 'Wax & Pagnes Kinshasa' })).isAfrican, true);
  assert.equal(featureToPlace(pt2({ amenity: 'fast_food', name: 'Chez Mama', cuisine: 'nyama choma' })).isAfrican, true);
  assert.equal(featureToPlace(pt2({ amenity: 'restaurant', name: 'Le Namibia Grill' })).isAfrican, true);
  assert.equal(featureToPlace(pt2({ shop: 'clothes', name: 'Zara' })).isAfrican, false);
});

test('sous-type du commerce conservé pour distinguer salons et autres commerces', () => {
  const f = { id: 'node/10', properties: { shop: 'hairdresser', name: 'Afro Hair' }, geometry: { type: 'Point', coordinates: [6.1, 46.2] } };
  assert.equal(featureToPlace(f).subtype, 'hairdresser');
});

test('faux africains écartés, vrais fast-foods africains conservés', () => {
  const pt3 = (tags) => ({ id: 'node/11', properties: tags, geometry: { type: 'Point', coordinates: [6.1, 46.2] } });
  assert.equal(featureToPlace(pt3({ amenity: 'fast_food', name: 'Mali Pizza & Kebap', cuisine: 'pizza;turkish' })).isAfrican, false);
  assert.equal(featureToPlace(pt3({ amenity: 'restaurant', name: 'Wakara', cuisine: 'japanese' })).isAfrican, false);
  assert.equal(featureToPlace(pt3({ amenity: 'fast_food', name: 'La Frite Vagabonde', cuisine: 'burger' })).isAfrican, false);
  assert.equal(featureToPlace(pt3({ amenity: 'fast_food', name: 'PouletoGo', cuisine: 'chicken' })).isAfrican, false);
  assert.equal(featureToPlace(pt3({ amenity: 'fast_food', name: 'Tacos Dakar', cuisine: 'tacos' })).isAfrican, true);
  assert.equal(featureToPlace(pt3({ amenity: 'fast_food', name: 'Burger Africain', cuisine: 'burger' })).isAfrican, true);
  assert.equal(featureToPlace(pt3({ amenity: 'fast_food', name: 'Chez Mama', cuisine: 'poulet braisé' })).isAfrican, false);
  assert.equal(featureToPlace(pt3({ amenity: 'fast_food', name: 'Chez Mama', cuisine: 'poulet braisé sénégalais' })).isAfrican, true);
  assert.equal(featureToPlace(pt3({ amenity: 'fast_food', name: 'Chez la Famille', cuisine: 'pizza;french_tacos;tunisian' })).isAfrican, true);
});

test('halal seul et restauration rapide générique ne prouvent pas une origine africaine', () => {
  const pt4 = (tags) => ({ id: 'node/12', properties: tags, geometry: { type: 'Point', coordinates: [6.1, 46.2] } });
  assert.equal(featureToPlace(pt4({ amenity: 'fast_food', name: 'Kebab du Port', cuisine: 'kebab', 'diet:halal': 'yes' })).isAfrican, false);
  assert.equal(featureToPlace(pt4({ amenity: 'fast_food', name: 'Chez Samir', cuisine: 'french_tacos;burger', 'diet:halal': 'only' })).isAfrican, false);
  assert.equal(featureToPlace(pt4({ amenity: 'fast_food', name: 'Halal Burger House', cuisine: 'burger' })).isAfrican, false);
  assert.equal(featureToPlace(pt4({ amenity: 'fast_food', name: 'Burger Palace', cuisine: 'burger' })).isAfrican, false);
  assert.equal(featureToPlace(pt4({ amenity: 'fast_food', name: 'McDonald\'s', cuisine: 'burger' })).isAfrican, false);
  assert.equal(featureToPlace(pt4({ amenity: 'fast_food', name: 'Kebab sénégalais', cuisine: 'senegalese;kebab', 'diet:halal': 'yes' })).isAfrican, true);
  // halal mais pas de la restauration rapide (boucherie, épicerie…) : inchangé
  assert.equal(featureToPlace(pt4({ shop: 'butcher', name: 'Boucherie Halal Centrale' })).isAfrican, false);
});
