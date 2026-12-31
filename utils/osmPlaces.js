'use strict';

// Classify the establishment's offerings, not the owner's origin, language or religion.
// One shared positive rule serves imports, live discovery and records previously imported.
const COUNTRY_SIGNALS = [
  // North (including the Sahrawi cultural area).
  'maroc|morocc|alg[eé]r|tunis|[eé]gypt|liby|sudan|soudan|sahraw|sahraou|sahara[ _-]+occidental|western[ _-]+sahara',
  // West.
  'b[eé]nin|burkin|cap[ _-]*vert|cap[ _-]*verd|cape[ _-]+verd|cabo[ _-]+verd|ivoir|c[oô]te[ _-]+d[’\x27 _-]*ivoire|gambie|gambia|ghan|guin[eé]|guinea|lib[eé]ri|mali(?:en(?:ne)?s?|ans?)?(?![\\p{L}])|mauritan|niger|nig[eé]ri|s[eé]n[eé]gal|sierra[ _-]+leon|togo|togolais',
  // Central.
  'angola|camerou|cameroon|centrafric|central[ _-]+afric|tchad|chad[ie]|chad|congo|gabon|[eé]quatoguine|s[aã]o[ _-]+tom|saotome',
  // East and the Indian Ocean.
  'burund|comor|djibout|[eé]rythr|eritre|[eé]thiop|kenya|madagas|malgach|malaw|mauritius|maurici|[iî]le[ _-]+maurice|mozambi|ougand|ugand|rwand|seychell|somal|sud[ _-]+soudan|south[ _-]+sudan|tanzan|zambi|zimbabw',
  // South.
  'botswan|eswatin|swazi|lesoth|namib|sud[ _-]+afric|south[ _-]+afric|afrique[ _-]+du[ _-]+sud',
];
const SPECIALTY_SIGNALS = [
  'africain|african|afrique|africa|afrika|afro(?![\\p{L}])|maghr[eé]b|kabyl|berb[eè]r|amazigh|swahili|capeton',
  'abidjan|dakar|kinshasa|brazzaville|douala|accra|lagos|addis[ _-]+abeba|antananarivo|casablanca|marrakech|tombouctou|bamako',
  'poulet[ _-]+dg|garba|placali|pondu|libok[eé]|chikwangue|ugali|nyama[ _-]+choma|braai|bunny[ _-]+chow|egusi|waakye|kelewele|ban[kq]u|tchep|yassa|maf[eé]|thi[eé]b|atti[eé]k[eé]|alloco|kedjenou|ndol[eé]|foufou|fufu|foutou|injera|suya|jollof|couscous|tajine|tagine|bissap|gnamakoudji|doro[ _-]+wat|shakshouka|shakshuka|bobotie|piri[ _-]+piri|harira|koshari',
];
const AFRICAN_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...COUNTRY_SIGNALS, ...SPECIALTY_SIGNALS].join('|')})[\\p{L}]*(?![\\p{L}\\p{N}])`, 'iu');
// Prevent loose matches such as “Afrodite” or “Mali Pizza” from making a non-African offer eligible.
const NON_AFRICAN_CUISINE_RE = /(?<![\p{L}\p{N}])(?:japan|japon|thailand|thai|chinese|chinois|korean|vietnam|indian|indien|italian|italien|turkish|turque|greek|grecque|mexic|lebanes|libanais|caribbean|cara[iï]b|antill|sushi|ramen|pizza)[\p{L}]*(?![\p{L}\p{N}])/iu;
const hasAfricanSignal = (value) => AFRICAN_RE.test(String(value || ''));
// A generic/stale “pizza” tag should not override a clearly advertised African restaurant.
// A distinct foreign cuisine tag still excludes the listing, even if the name sounds African.
const AFRICAN_VENUE_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:restaurant|cuisine|sp[eé]cialit[eé]s)[ _-]+` + AFRICAN_RE.source,
  'iu'
);
const PIZZA_ONLY_RE = /^\s*pizza(?:_only)?\s*$/i;
const PLACE_EVIDENCE_FIELDS = ['name', 'cuisine', 'discoveryDescription', 'discoveryProducts'];

const hasStaleCuisineLabel = (tags) => PIZZA_ONLY_RE.test(String(tags.cuisine || '')) &&
  AFRICAN_VENUE_RE.test(String(tags.name || ''));
const isAfricanPlace = (tags) => {
  const cuisine = String(tags.cuisine || '');
  if (hasStaleCuisineLabel(tags)) return true;
  if (NON_AFRICAN_CUISINE_RE.test(cuisine)) return false;
  if (NON_AFRICAN_CUISINE_RE.test(String(tags.name || '')) && !hasAfricanSignal(cuisine)) return false;
  return [tags.name, cuisine, tags.description, tags.products, tags.produce].some(hasAfricanSignal);
};

// Requalify legacy records from their evidence: the old boolean admitted halal fast food
// and generic exotic shops, so it is deliberately not an admission criterion.
const strictAfricanQuery = () => ({
  osmKey: { $ne: "curated/yamba-geneve" },
  $or: PLACE_EVIDENCE_FIELDS.map((field) => ({ [field]: { $regex: AFRICAN_RE.source, $options: 'i' } })),
  $and: [
    { $or: [
      { cuisine: { $not: { $regex: NON_AFRICAN_CUISINE_RE.source, $options: 'i' } } },
      { cuisine: { $regex: PIZZA_ONLY_RE.source, $options: 'i' }, name: { $regex: AFRICAN_VENUE_RE.source, $options: 'i' } },
    ] },
    { $or: [
      { name: { $not: { $regex: NON_AFRICAN_CUISINE_RE.source, $options: 'i' } } },
      { cuisine: { $regex: AFRICAN_RE.source, $options: 'i' } },
      { cuisine: { $regex: PIZZA_ONLY_RE.source, $options: 'i' }, name: { $regex: AFRICAN_VENUE_RE.source, $options: 'i' } },
    ] },
  ],
});

// Registered restaurants use their own explicit catalogue evidence, not OSM keys.
const strictAfricanRestaurantQuery = () => {
  const { osmKey, ...query } = strictAfricanQuery();
  return {
    ...query,
    $or: ['name', 'cuisine', 'description'].map(field => ({
      [field]: { $regex: AFRICAN_RE.source, $options: 'i' },
    })),
  };
};

const GROCERY_SHOPS = new Set(['supermarket', 'convenience', 'greengrocer', 'general', 'grocery', 'deli']);
// Autres commerces africains, quelle que soit leur taille : mode, beauté, coiffure, boucherie, boulangerie...
const SALON_SHOPS = new Set(['beauty', 'cosmetics', 'hairdresser', 'hairdresser_supply']);
const OTHER_SHOPS = new Set([
  'clothes', 'fabric', 'tailor', 'boutique', 'shoes', 'jewelry', 'beauty', 'cosmetics', 'hairdresser', 'hairdresser_supply',
  'butcher', 'bakery', 'seafood', 'variety_store', 'wholesale', 'department_store', 'mobile_phone', 'money_transfer',
  'florist', 'gift', 'art', 'books', 'music', 'electronics', 'furniture', 'kiosk', 'market', 'marketplace', 'spices', 'tea', 'coffee',
]);

const centroid = (geometry) => {
  if (!geometry) return null;
  if (geometry.type === 'Point') return geometry.coordinates;
  const ring =
    geometry.type === 'Polygon' ? geometry.coordinates?.[0]
    : geometry.type === 'MultiPolygon' ? geometry.coordinates?.[0]?.[0]
    : geometry.type === 'LineString' ? geometry.coordinates
    : null;
  if (!Array.isArray(ring) || ring.length === 0) return null;
  const sum = ring.reduce((acc, [x, y]) => [acc[0] + x, acc[1] + y], [0, 0]);
  return [sum[0] / ring.length, sum[1] / ring.length];
};

// Transforme une feature GeoJSON (osmium export) en document Place, ou null.
const featureToPlace = (feature, region = '') => {
  const tags = feature?.properties || {};
  const name = String(tags.name || '').trim();
  if (!name) return null;

  let kind = null;
  if (tags.amenity === 'restaurant') kind = 'restaurant';
  else if (tags.amenity === 'fast_food') kind = 'fast_food';
  else if (GROCERY_SHOPS.has(tags.shop)) kind = 'grocery';
  else if (OTHER_SHOPS.has(tags.shop) || tags.amenity === 'marketplace') kind = 'shop';
  if (!kind) return null;

  const point = centroid(feature.geometry);
  if (!point || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return null;

  const idRaw = String(feature.id || tags['@id'] || '');
  if (!idRaw) return null;

  const street = [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' ');
  const city = tags['addr:city'] || '';

  return {
    osmKey: idRaw,
    kind,
    name,
    subtype: tags.shop || '',
    cuisine: tags.cuisine || '',
    discoveryDescription: String(tags.description || '').slice(0, 600),
    discoveryProducts: [tags.products, tags.produce].filter(Boolean).join('; ').slice(0, 300),
    address: [street, tags['addr:postcode'], city].filter(Boolean).join(', '),
    city,
    phone: tags.phone || tags['contact:phone'] || '',
    website: tags.website || tags['contact:website'] || '',
    openingHours: tags.opening_hours || '',
    isAfrican: isAfricanPlace(tags),
    location: { type: 'Point', coordinates: [point[0], point[1]] },
    region,
  };
};

module.exports = { strictAfricanQuery, strictAfricanRestaurantQuery, hasStaleCuisineLabel, isAfricanPlace, featureToPlace, centroid, AFRICAN_RE, OTHER_SHOPS, GROCERY_SHOPS, SALON_SHOPS };
