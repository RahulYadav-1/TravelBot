/**
 * Reverse Geocoding using OpenStreetMap Nominatim (Free)
 */

import logger from './logger.js';

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/reverse';
const USER_AGENT = 'Amiplore/1.0';

// Cache to avoid repeated API calls for same coordinates
const geocodeCache = new Map();
const CACHE_TTL = 60 * 60 * 1000; // 1 hour

/**
 * Reverse geocode coordinates to location name
 * @param {number} latitude
 * @param {number} longitude
 * @returns {Promise<object>} Location details
 */
export async function reverseGeocode(latitude, longitude) {
  // Round to 4 decimal places for caching (roughly 11m accuracy)
  const lat = Math.round(latitude * 10000) / 10000;
  const lng = Math.round(longitude * 10000) / 10000;
  const cacheKey = `${lat},${lng}`;

  // Check cache
  const cached = geocodeCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    logger.debug('Geocode cache hit', { cacheKey });
    return cached.data;
  }

  try {
    const url = `${NOMINATIM_URL}?lat=${lat}&lon=${lng}&format=json&addressdetails=1&zoom=16`;

    // Nominatim enforces 1 req/sec. On 429 retry once after 2 s.
    let response;
    for (let attempt = 0; attempt <= 1; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      try {
        response = await fetch(url, {
          signal: controller.signal,
          headers: {
            'User-Agent': USER_AGENT,
            'Accept-Language': 'en',
          },
        });
      } finally {
        clearTimeout(timeoutId);
      }
      if (response.status !== 429) break;
      logger.warn('Nominatim rate limited, retrying after 2s');
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (!response.ok) {
      throw new Error(`Nominatim API error: ${response.status}`);
    }

    const data = await response.json();

    const result = parseNominatimResponse(data, lat, lng);

    // Cache result
    geocodeCache.set(cacheKey, {
      data: result,
      timestamp: Date.now(),
    });

    logger.info('Reverse geocoded location', {
      coordinates: cacheKey,
      city: result.city,
      area: result.areaName,
    });

    return result;
  } catch (error) {
    logger.error('Geocoding failed', { error: error.message });

    // Return fallback with just coordinates
    return {
      areaName: null,
      city: null,
      state: null,
      country: null,
      fullAddress: null,
      coordinates: { lat, lng },
      raw: null,
    };
  }
}

/**
 * Parse Nominatim response into clean structure
 */
function parseNominatimResponse(data, lat, lng) {
  const address = data.address || {};

  // City-level entity. address.town is Nominatim's equivalent of address.city for
  // smaller municipalities — treat them as peers in the same tier so address.town
  // never also populates areaName (which would produce "Springfield, Springfield").
  // address.city_district covers major Indian cities where address.city is absent.
  const city =
    address.city ||
    address.town ||
    address.municipality ||
    address.city_district ||
    address.county ||
    null;

  // Sub-city area: neighbourhood/suburb preferred. village/district only when
  // there is no city-level entity (rural areas). Guard against the case where
  // the same string would appear in both slots (e.g. a small town that is both
  // the area name and the city name).
  const rawArea =
    address.neighbourhood ||
    address.suburb ||
    address.quarter ||
    (!city ? (address.village || address.district || null) : null) ||
    null;

  const areaName = (rawArea && rawArea !== city) ? rawArea : null;

  const state = address.state || null;
  const country = address.country || null;

  // Build a readable location string with no duplicate segments
  let fullAddress = '';
  if (areaName && city) {
    fullAddress = `${areaName}, ${city}`;
  } else if (city) {
    fullAddress = city;
  } else if (rawArea) {
    fullAddress = rawArea;
  }

  if (country && fullAddress) {
    fullAddress += `, ${country}`;
  }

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

/**
 * Get a friendly location string for display
 */
export function getLocationDisplay(locationData) {
  if (!locationData) return null;

  if (locationData.areaName && locationData.city) {
    return `${locationData.areaName}, ${locationData.city}`;
  }

  if (locationData.city) {
    return locationData.city;
  }

  if (locationData.fullAddress) {
    return locationData.fullAddress;
  }

  if (locationData.coordinates) {
    return `${locationData.coordinates.lat.toFixed(4)}, ${locationData.coordinates.lng.toFixed(4)}`;
  }

  return null;
}

export default {
  reverseGeocode,
  getLocationDisplay,
};
