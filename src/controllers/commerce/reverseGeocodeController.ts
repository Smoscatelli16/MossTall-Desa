// src/controllers/commerce/reverseGeocodeController.ts
import { Request, Response } from 'express';

interface ReverseGeocodePayload {
  street: string;
  number: string;
  zipCode: string;
  city: string;
  province: string;
  formattedAddress: string;
  source: 'NOMINATIM' | 'CACHE' | 'FALLBACK';
}

interface CacheRecord {
  data: Omit<ReverseGeocodePayload, 'source'>;
  expiresAt: number;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas
const MAX_CACHE_SIZE = 500;
const NOMINATIM_TIMEOUT_MS = 3500;

const geocodeCache = new Map<string, CacheRecord>();

const setBoundedGeocodeCache = (key: string, record: CacheRecord): void => {
  if (geocodeCache.size >= MAX_CACHE_SIZE && !geocodeCache.has(key)) {
    const oldestKey = geocodeCache.keys().next().value;
    if (oldestKey) geocodeCache.delete(oldestKey);
  }
  geocodeCache.set(key, record);
};

const buildFallbackPayload = (lat: number, lon: number): ReverseGeocodePayload => ({
  street: '',
  number: '',
  zipCode: '3300',
  city: 'Posadas',
  province: 'Misiones',
  formattedAddress: `Posadas, Misiones (${lat.toFixed(4)}, ${lon.toFixed(4)})`,
  source: 'FALLBACK',
});

export const reverseGeocodeCoordinates = async (
  req: Request,
  res: Response
): Promise<void> => {
  const rawLat = req.query.lat ?? req.body?.lat;
  const rawLon = req.query.lon ?? req.query.lng ?? req.body?.lon ?? req.body?.lng;

  const lat = Number(rawLat);
  const lon = Number(rawLon);

  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180 ||
    (lat === 0 && lon === 0)
  ) {
    res.status(400).json({ error: 'Coordenadas geográficas inválidas.' });
    return;
  }

  // Redondeo a 4 decimales (~11 metros) para maximizar aciertos de caché sin perder precisión urbana
  const roundedLat = Math.round(lat * 10000) / 10000;
  const roundedLon = Math.round(lon * 10000) / 10000;
  const cacheKey = `${roundedLat.toFixed(4)}:${roundedLon.toFixed(4)}`;

  const now = Date.now();
  const cached = geocodeCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    res.setHeader('X-Geocode-Cache', 'HIT');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.json({
      ...cached.data,
      source: 'CACHE',
    });
    return;
  }

  try {
    const nominatimBase = (
      process.env.NOMINATIM_BASE_URL || 'https://nominatim.openstreetmap.org'
    )
      .trim()
      .replace(/\/$/, '');

    const url = `${nominatimBase}/reverse?format=jsonv2&lat=${encodeURIComponent(
      roundedLat
    )}&lon=${encodeURIComponent(roundedLon)}&addressdetails=1&accept-language=es`;

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'MissionVende-Marketplace/1.0 (contacto@missionvende.com)',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(NOMINATIM_TIMEOUT_MS),
    });

    if (!response.ok) {
      res.setHeader('X-Geocode-Cache', 'FALLBACK');
      res.status(200).json(buildFallbackPayload(roundedLat, roundedLon));
      return;
    }

    const raw = (await response.json()) as {
      display_name?: string;
      address?: Record<string, string | undefined>;
    };

    const addr = raw?.address || {};
    const street = String(
      addr.road || addr.pedestrian || addr.avenue || addr.suburb || addr.neighbourhood || ''
    )
      .trim()
      .slice(0, 140);
    const number = String(addr.house_number || '')
      .trim()
      .slice(0, 20);
    const zipCode = String(addr.postcode || '')
      .trim()
      .slice(0, 20);
    const city = String(
      addr.city || addr.town || addr.village || addr.municipality || 'Posadas'
    )
      .trim()
      .slice(0, 80);
    const province = String(addr.state || 'Misiones')
      .trim()
      .slice(0, 80);

    const formattedAddress =
      [street && (number ? `${street} ${number}` : street), city, province]
        .filter(Boolean)
        .join(', ') ||
      String(raw?.display_name || `${city}, ${province}`).slice(0, 240);

    const normalizedData: Omit<ReverseGeocodePayload, 'source'> = {
      street,
      number,
      zipCode,
      city,
      province,
      formattedAddress,
    };

    setBoundedGeocodeCache(cacheKey, {
      data: normalizedData,
      expiresAt: now + CACHE_TTL_MS,
    });

    res.setHeader('X-Geocode-Cache', 'MISS');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.json({
      ...normalizedData,
      source: 'NOMINATIM',
    });
  } catch {
    res.setHeader('X-Geocode-Cache', 'FALLBACK');
    res.status(200).json(buildFallbackPayload(roundedLat, roundedLon));
  }
};