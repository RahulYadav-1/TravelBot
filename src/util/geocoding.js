/**
 * Reverse Geocoding
 * Primary:  BigDataCloud (free, no API key, generous limits)
 * Fallback: Nominatim / OpenStreetMap (free, 1 req/sec limit)
 */

import logger from './logger.js';

const BDC_URL  = 'https://api.bigdatacloud.net/data/reverse-geocode-client';
const NOM_URL  = 'https://nominatim.openstreetmap.org/reverse';
const USER_AGENT = 'Amiplore/1.0 (travel bot; contact: jpcapitalinvestments1@gmail.com)';

const geocodeCache = new Map();
const CACHE_TTL = 60 * 60 * 1000; // 1 hour

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function reverseGeocode(latitude, longitude) {
  const lat = Math.round(latitude * 10000) / 10000;
  const lng = Math.round(longitude * 10000) / 10000;
  const cacheKey = `${lat},${lng}`;

  const cached = geocodeCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    logger.debug('Geocode cache hit', { cacheKey });
    return cached.data;
  }

  // Try BigDataCloud first, then Nominatim as fallback.
  let result = await tryBigDataCloud(lat, lng);
  if (!result) {
    result = await tryNominatim(lat, lng);
  }

  if (!result) {
    logger.warn('All geocoding providers failed, returning coordinates only');
    return { areaName: null, city: null, state: null, country: null, fullAddress: null, coordinates: { lat, lng }, raw: null };
  }

  geocodeCache.set(cacheKey, { data: result, timestamp: Date.now() });
  logger.info('Reverse geocoded location', { coordinates: cacheKey, city: result.city, area: result.areaName });
  return result;
}

// ---------------------------------------------------------------------------
// Provider: BigDataCloud
// ---------------------------------------------------------------------------

async function tryBigDataCloud(lat, lng) {
  try {
    const url = `${BDC_URL}?latitude=${lat}&longitude=${lng}&localityLanguage=en`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    let response;
    try {
      response = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      logger.warn('BigDataCloud geocoding failed', { status: response.status });
      return null;
    }

    const data = await response.json();
    return parseBigDataCloud(data, lat, lng);
  } catch (err) {
    logger.warn('BigDataCloud geocoding error', { error: err.message });
    return null;
  }
}

function parseBigDataCloud(data, lat, lng) {
  // BigDataCloud returns city, locality, principalSubdivision, countryName
  const city =
    data.city ||
    data.locality ||
    data.localityInfo?.administrative?.find(a => a.adminLevel >= 6 && a.adminLevel <= 8)?.name ||
    null;

  const rawArea =
    (data.locality && data.locality !== data.city ? data.locality : null) ||
    null;

  const areaName = (rawArea && rawArea !== city) ? rawArea : null;
  const state    = data.principalSubdivision || null;
  const country  = data.countryName || null;

  let fullAddress = '';
  if (areaName && city)   fullAddress = `${areaName}, ${city}`;
  else if (city)          fullAddress = city;
  else if (areaName)      fullAddress = areaName;
  if (country && fullAddress) fullAddress += `, ${country}`;

  return {
    areaName,
    city,
    state,
    country,
    fullAddress: fullAddress || null,
    coordinates: { lat, lng },
    raw: data,
  };
}

// ---------------------------------------------------------------------------
// Provider: Nominatim (fallback)
// ---------------------------------------------------------------------------

async function tryNominatim(lat, lng) {
  const url = `${NOM_URL}?lat=${lat}&lon=${lng}&format=json&addressdetails=1&zoom=16`;
  try {
    let response;
    for (let attempt = 0; attempt <= 1; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      try {
        response = await fetch(url, {
          signal: controller.signal,
          headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' },
        });
      } finally {
        clearTimeout(timeoutId);
      }
      if (response.status !== 429) break;
      logger.warn('Nominatim rate limited, retrying after 3s');
      await new Promise((r) => setTimeout(r, 3000));
    }

    if (!response.ok) {
      logger.warn('Nominatim geocoding failed', { status: response.status });
      return null;
    }

    const data = await response.json();
    return parseNominatim(data, lat, lng);
  } catch (err) {
    logger.warn('Nominatim geocoding error', { error: err.message });
    return null;
  }
}

function parseNominatim(data, lat, lng) {
  const address = data.address || {};

  const city =
    address.city ||
    address.town ||
    address.municipality ||
    address.city_district ||
    address.county ||
    null;

  const rawArea =
    address.neighbourhood ||
    address.suburb ||
    address.quarter ||
    (!city ? (address.village || address.district || null) : null) ||
    null;

  const areaName = (rawArea && rawArea !== city) ? rawArea : null;
  const state    = address.state || null;
  const country  = address.country || null;

  let fullAddress = '';
  if (areaName && city)   fullAddress = `${areaName}, ${city}`;
  else if (city)          fullAddress = city;
  else if (rawArea)       fullAddress = rawArea;
  if (country && fullAddress) fullAddress += `, ${country}`;

  return {
    areaName,
    city,
    state,
    country,
    fullAddress: fullAddress || data.display_name || null,
    coordinates: { lat, lng },
    raw: address,
  };
}

// ---------------------------------------------------------------------------
// Display helper
// ---------------------------------------------------------------------------

export function getLocationDisplay(locationData) {
  if (!locationData) return null;
  if (locationData.areaName && locationData.city) return `${locationData.areaName}, ${locationData.city}`;
  if (locationData.city)        return locationData.city;
  if (locationData.fullAddress) return locationData.fullAddress;
  if (locationData.coordinates) {
    const { lat, lng } = locationData.coordinates;
    return `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  }
  return null;
}

export default { reverseGeocode, getLocationDisplay };
