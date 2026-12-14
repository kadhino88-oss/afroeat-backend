'use strict';

// Découverte de lieux réels via OpenStreetMap (Overpass API).
// Serveurs publics en parallèle : le premier qui répond gagne. Quand l'un est saturé (502, délai dépassé), les
// autres prennent le relais ; la liste peut être remplacée sans redéploiement de code par OVERPASS_ENDPOINTS
// (adresses https séparées par des virgules).
const DEFAULT_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.osm.ch/api/interpreter',
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];
const MAX_ENDPOINTS = 8;

const resolveEndpoints = (env = process.env) => {
  const custom = String(env.OVERPASS_ENDPOINTS || '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password;
      } catch {
        return false;
      }
    })
    .slice(0, MAX_ENDPOINTS);
  return custom.length > 0 ? custom : DEFAULT_ENDPOINTS;
};
const ENDPOINTS = resolveEndpoints();
const USER_AGENT = 'AfroEat/1.0 (https://github.com/kadhino88-oss/afroeat-backend)';
const MAX_RADIUS_KM = 100;
const MAX_RESULTS = 500;
const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map();

const { isAfricanPlace, hasStaleCuisineLabel, GROCERY_SHOPS, SALON_SHOPS } = require('./osmPlaces');

const toRad = (d) => (d * Math.PI) / 180;
const distanceKm = (lat1, lon1, lat2, lon2) => {
  const a =
    Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
};

const clampRadiusKm = (value, fallback = 10) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, MAX_RADIUS_KM);
};

const buildQuery = (kind, lat, lng, radiusKm) => {
  const around = `(around:${Math.round(radiusKm * 1000)},${lat},${lng})`;
  const selectors =
    kind === 'groceries'
      ? [
          'shop~"^(supermarket|convenience|greengrocer|general|grocery|deli|clothes|fabric|tailor|boutique|shoes|jewelry|beauty|cosmetics|hairdresser|hairdresser_supply|butcher|bakery|seafood|variety_store|wholesale|spices|market)$"',
          'amenity=marketplace',
        ]
      : ['amenity~"^(restaurant|fast_food)$"'];
  const body = selectors
    .map((s) => `nwr[${s}]${around};`)
    .join('');
  return `[out:json][timeout:25];(${body});out center tags ${MAX_RESULTS * 4};`;
};

const normalizeElement = (el, kind, lat, lng) => {
  const tags = el.tags || {};
  const pLat = el.lat ?? el.center?.lat;
  const pLng = el.lon ?? el.center?.lon;
  if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) return null;
  const street = [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' ');
  const city = tags['addr:city'] || '';
  const isAfrican = isAfricanPlace(tags);
  return {
    id: `osm-${el.type}-${el.id}`,
    source: 'openstreetmap',
    category:
      kind === 'groceries'
        ? (GROCERY_SHOPS.has(tags.shop) ? 'african-grocery' : SALON_SHOPS.has(tags.shop) ? 'african-salon' : 'african-business')
        : tags.amenity === 'fast_food' && isAfrican ? 'african-fast-food' : 'restaurant',
    amenity: tags.amenity || tags.shop || null,
    name: tags.name || '',
    cuisine: hasStaleCuisineLabel(tags) ? '' : (tags.cuisine || ''),
    address: [street, tags['addr:postcode'], city].filter(Boolean).join(', '),
    city,
    phone: tags.phone || tags['contact:phone'] || '',
    website: tags.website || tags['contact:website'] || '',
    openingHours: tags.opening_hours || '',
    isAfrican,
    latitude: pLat,
    longitude: pLng,
    distanceKm: Math.round(distanceKm(lat, lng, pLat, pLng) * 10) / 10,
  };
};

const fetchOne = async (url, query) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    },
    body: `data=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(24000),
  });
  if (!res.ok) throw new Error(`Overpass ${res.status}`);
  return res.json();
};

// Tous les miroirs en parallèle : le premier qui répond gagne.
const fetchOverpass = async (query) => {
  try {
    return await Promise.any(ENDPOINTS.map((url) => fetchOne(url, query)));
  } catch (error) {
    const detail = (error?.errors || [error])
      .map((e, i) => `${new URL(ENDPOINTS[i] || ENDPOINTS[0]).host}: ${e?.cause?.code || e?.name || ''} ${e?.message || ''}`.trim())
      .join(' | ');
    const failure = new Error(detail || 'Overpass indisponible');
    failure.detail = detail;
    throw failure;
  }
};

const findPlaces = async ({ kind, lat, lng, radiusKm, africanOnly = true }) => {
  const key = `${kind}:${africanOnly}:${lat.toFixed(2)}:${lng.toFixed(2)}:${Math.ceil(radiusKm)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.items;

  let data;
  try {
    data = await fetchOverpass(buildQuery(kind, lat, lng, radiusKm));
  } catch (error) {
    if (hit) return hit.items; // dernière réponse connue plutôt qu'une erreur
    throw error;
  }
  const seen = new Set();
  const items = (Array.isArray(data?.elements) ? data.elements : [])
    .map((el) => normalizeElement(el, kind, lat, lng))
    .filter((p) => p && p.name && (!africanOnly || p.isAfrican) && p.distanceKm <= radiusKm && !seen.has(p.id) && seen.add(p.id))
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, MAX_RESULTS);

  if (cache.size > 200) cache.clear();
  cache.set(key, { at: Date.now(), items });
  return items;
};

module.exports = { resolveEndpoints, DEFAULT_ENDPOINTS, findPlaces, clampRadiusKm, distanceKm, MAX_RADIUS_KM, MAX_RESULTS };
