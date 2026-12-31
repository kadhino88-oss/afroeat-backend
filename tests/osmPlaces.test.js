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

test('le mot exotique seul ne suffit pas', () => {
  const p = featureToPlace({ id: 'n5', properties: { shop: 'convenience', name: 'Exotic Food Market' }, geometry: { type: 'Point', coordinates: [6, 46] } });
  assert.equal(p.isAfrican, false);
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
  for (const t of ['Chez Awa sénégalais', 'Afro Market', 'Mafé Express', "Cuisines d'Afrique", 'Gambia Corner']) {
    assert.ok(AFRICAN_RE.test(t), t);
  }
  for (const t of ['Exotic Food Market', 'Pizzeria Gambini', 'Trattoria Maurizio', 'Afrodite Taverna', "McDonald's", 'Coop Pronto']) {
    assert.ok(!AFRICAN_RE.test(t), t);
  }
});

test('AFROEAT ne référence que des commerces africains par défaut', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const controller = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'placeController.js'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'import-osm-places.js'), 'utf8');
  const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'import-osm-places.yml'), 'utf8');
  assert.match(controller, /const africanOnly = true/);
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
  assert.equal(featureToPlace(pt3({ amenity: 'fast_food', name: 'Chez la Famille', cuisine: 'pizza;french_tacos;tunisian' })).isAfrican, false);
});

test('halal et tropical ne sont pas des preuves : les offres africaines explicites le sont', () => {
  const { isAfricanPlace } = require('../utils/osmPlaces');
  for (const tags of [
    { name: 'Kebab du Port', cuisine: 'kebab', 'diet:halal': 'yes' },
    { name: 'Sushi Africa', cuisine: 'japanese' },
    { name: 'Mali Pizza' },
    { name: 'Boucherie Halal Centrale' },
    { name: 'Tropical Market' },
    { name: 'Épicerie des Antilles' },
    { name: 'Afrodite Taverna' },
    { name: 'Salon Moderne', operator: 'Afro Holdings' },
    { name: 'Pizzeria de Dakar', cuisine: 'italian' },
    { name: 'Nomades', cuisine: 'lebanese;moroccan' },
    { name: 'Restaurant africain', cuisine: 'japanese' },
  ]) assert.equal(isAfricanPlace(tags), false, tags.name);
  for (const tags of [
    { name: 'Chez Ali', cuisine: 'moroccan', 'diet:halal': 'yes' },
    { name: 'Épicerie du Centre', products: 'produits congolais' },
    { name: 'Tissage Studio', description: 'Coiffures afro et tresses' },
    { name: 'O’Saveurs d’Afrique' },
    { name: 'La Gazelle d’Or (Restaurant Érythréen)', cuisine: 'pizza' },
    { name: 'Afrikana' },
  ]) assert.equal(isAfricanPlace(tags), true, tags.name);
});

test('aucun pays africain n’est écarté du vocabulaire de détection', () => {
  const { isAfricanPlace } = require('../utils/osmPlaces');
  const countries = [
    'Algeria','Egypt','Libya','Morocco','Sudan','Tunisia',
    'Benin','Burkina Faso','Cabo Verde','Côte d’Ivoire','Gambia','Ghana','Guinea','Guinea-Bissau','Liberia','Mali','Mauritania','Niger','Nigeria','Senegal','Sierra Leone','Togo',
    'Angola','Cameroon','Central African Republic','Chad','Congo','DR Congo','Equatorial Guinea','Gabon','São Tomé and Príncipe',
    'Burundi','Comoros','Djibouti','Eritrea','Ethiopia','Kenya','Madagascar','Malawi','Mauritius','Mozambique','Rwanda','Seychelles','Somalia','South Sudan','Tanzania','Uganda','Zambia','Zimbabwe',
    'Botswana','Eswatini','Lesotho','Namibia','South Africa',
  ];
  assert.equal(countries.length, 54);
  for (const cuisine of countries) assert.equal(isAfricanPlace({ name: 'Table QA', cuisine }), true, cuisine);
  for (const cuisine of ['sahraouie','tunisienne','marocaine','algérienne','libyenne','égyptienne','soudanaise','rwandaise','malgache','centrafricaine','ivoirienne','afrique_australe','érythréenne']) {
    assert.equal(isAfricanPlace({ name:'Table QA', cuisine }), true, cuisine);
  }
});

test('le filtre des anciennes fiches repose sur des preuves, pas sur l’ancien statut', () => {
  const { strictAfricanQuery } = require('../utils/osmPlaces');
  assert.deepEqual(strictAfricanQuery().$or.map(x=>Object.keys(x)[0]), ['name','cuisine','discoveryDescription','discoveryProducts']);
  assert.equal('isAfrican' in strictAfricanQuery(), false);
});

test('Mali est un pays ou gentilé complet et non un préfixe de Malibu ou Malik', () => {
  const { isAfricanPlace, AFRICAN_RE, strictAfricanQuery } = require('../utils/osmPlaces');
  const source = strictAfricanQuery().$or[0].name.$regex;
  assert.equal(source, AFRICAN_RE.source);
  const queryRegex = new RegExp(source, 'iu');
  for (const name of ['Malibu Bar', 'Malik Food']) {
    assert.equal(isAfricanPlace({ name, cuisine: 'Fast food' }), false, name);
    assert.equal(AFRICAN_RE.test(name), false, name);
    assert.equal(queryRegex.test(name), false, name);
  }
  for (const cuisine of ['Mali', 'Malien', 'Malienne', 'Maliens', 'Maliennes', 'Malian', 'Malians']) {
    assert.equal(isAfricanPlace({ name: 'Table QA', cuisine }), true, cuisine);
    assert.equal(queryRegex.test(cuisine), true, cuisine);
  }
  assert.equal(isAfricanPlace({ name: 'Malibu', cuisine: 'Marocaine' }), true);
});
