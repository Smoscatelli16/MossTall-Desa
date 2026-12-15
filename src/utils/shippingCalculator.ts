// src/utils/shippingCalculator.ts

const parsePositiveEnv = (key: string, fallback: number): number => {
  const raw = Number(process.env[key]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
};

const getTariffConfig = () => ({
  baseFee: parsePositiveEnv('NEO_MANDADOS_BASE_FEE', 1500),
  perKmRate: parsePositiveEnv('NEO_MANDADOS_PER_KM_RATE', 380),
  minShippingCost: parsePositiveEnv('NEO_MANDADOS_MIN_FEE', 2000),
  routeMultiplier: parsePositiveEnv('NEO_MANDADOS_ROUTE_MULTIPLIER', 1.3),
  maxUrbanTierKm: parsePositiveEnv('NEO_MANDADOS_URBAN_TIER_KM', 6),
  extendedPerKmRate: parsePositiveEnv('NEO_MANDADOS_EXTENDED_PER_KM_RATE', 460),
});

// Geofence operativo Posadas / Gran Posadas (Villa Lanús, Itaembé Miní, Itaembé Guazú, Garupá cercano)
const getCoverageConfig = () => ({
  centerLat: Number.isFinite(Number(process.env.NEO_MANDADOS_CENTER_LAT))
    ? Number(process.env.NEO_MANDADOS_CENTER_LAT)
    : -27.3671,
  centerLon: Number.isFinite(Number(process.env.NEO_MANDADOS_CENTER_LON))
    ? Number(process.env.NEO_MANDADOS_CENTER_LON)
    : -55.8961,
  maxRadiusKm: parsePositiveEnv('NEO_MANDADOS_COVERAGE_RADIUS_KM', 18),
  maxTripDistanceKm: parsePositiveEnv('NEO_MANDADOS_MAX_TRIP_KM', 22),
});

export interface ShippingQuoteResult {
  distanceKm: number;
  shippingCost: number;
  routeSource: 'ROUTING_API' | 'HAVERSINE_VIAL';
}

export interface CoverageValidationResult {
  covered: boolean;
  reason?: 'INVALID_COORDINATES' | 'ORIGIN_OUT_OF_COVERAGE' | 'DESTINATION_OUT_OF_COVERAGE' | 'TRIP_TOO_LONG';
  message?: string;
  originDistanceFromHubKm?: number;
  destinationDistanceFromHubKm?: number;
}

export const computeRawHaversineKm = (
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number => {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

export const isValidCoordinatePair = (lat: unknown, lon: unknown): boolean => {
  const nLat = Number(lat);
  const nLon = Number(lon);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLon)) return false;
  if (nLat === 0 && nLon === 0) return false;
  return nLat >= -90 && nLat <= 90 && nLon >= -180 && nLon <= 180;
};

/**
 * Valida que tanto origen (comercio) como destino (comprador) estén dentro del radio
 * de cobertura habilitado con Neo Mandados en Posadas y alrededores.
 */
export const validateNeoMandadosCoverage = (
  originLat: number,
  originLon: number,
  destLat: number,
  destLon: number
): CoverageValidationResult => {
  if (
    !isValidCoordinatePair(originLat, originLon) ||
    !isValidCoordinatePair(destLat, destLon)
  ) {
    return {
      covered: false,
      reason: 'INVALID_COORDINATES',
      message: 'Las coordenadas de origen o destino no son válidas para cotizar envío.',
    };
  }

  const coverage = getCoverageConfig();
  const originDist = computeRawHaversineKm(
    coverage.centerLat,
    coverage.centerLon,
    originLat,
    originLon
  );
  const destDist = computeRawHaversineKm(
    coverage.centerLat,
    coverage.centerLon,
    destLat,
    destLon
  );

  if (originDist > coverage.maxRadiusKm) {
    return {
      covered: false,
      reason: 'ORIGIN_OUT_OF_COVERAGE',
      message:
        'El local vendedor se encuentra fuera de la zona de cobertura urbana de Neo Mandados.',
      originDistanceFromHubKm: Math.round(originDist * 10) / 10,
      destinationDistanceFromHubKm: Math.round(destDist * 10) / 10,
    };
  }

  if (destDist > coverage.maxRadiusKm) {
    return {
      covered: false,
      reason: 'DESTINATION_OUT_OF_COVERAGE',
      message:
        'Tu domicilio de entrega está fuera del radio operativo de Neo Mandados en Posadas.',
      originDistanceFromHubKm: Math.round(originDist * 10) / 10,
      destinationDistanceFromHubKm: Math.round(destDist * 10) / 10,
    };
  }

  const estimatedTripKm =
    computeRawHaversineKm(originLat, originLon, destLat, destLon) *
    getTariffConfig().routeMultiplier;

  if (estimatedTripKm > coverage.maxTripDistanceKm) {
    return {
      covered: false,
      reason: 'TRIP_TOO_LONG',
      message: `El recorrido supera el máximo urbano habilitado (${coverage.maxTripDistanceKm} km).`,
      originDistanceFromHubKm: Math.round(originDist * 10) / 10,
      destinationDistanceFromHubKm: Math.round(destDist * 10) / 10,
    };
  }

  return {
    covered: true,
    originDistanceFromHubKm: Math.round(originDist * 10) / 10,
    destinationDistanceFromHubKm: Math.round(destDist * 10) / 10,
  };
};

const computeTieredTariff = (distanceKm: number): number => {
  const cfg = getTariffConfig();
  if (distanceKm <= cfg.maxUrbanTierKm) {
    return Math.max(
      cfg.minShippingCost,
      Math.round(cfg.baseFee + distanceKm * cfg.perKmRate)
    );
  }
  const extraKm = distanceKm - cfg.maxUrbanTierKm;
  const rawCost =
    cfg.baseFee +
    cfg.maxUrbanTierKm * cfg.perKmRate +
    extraKm * cfg.extendedPerKmRate;
  return Math.max(cfg.minShippingCost, Math.round(rawCost));
};

/**
 * Cotización sincrónica con corrección vial urbana (~1.30x) y tramos parametrizables.
 */
export const calculateHaversineShipping = (
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): { distanceKm: number; shippingCost: number } => {
  const cfg = getTariffConfig();
  const rawKm = computeRawHaversineKm(lat1, lon1, lat2, lon2);
  const distanceKm = Math.round(rawKm * cfg.routeMultiplier * 100) / 100;
  const shippingCost = computeTieredTariff(distanceKm);

  return { distanceKm, shippingCost };
};

/**
 * Cotización vial asíncrona: consulta ROUTING_API_URL (OSRM compatible) con timeout acotado
 * de 3.5s y cae automáticamente a Haversine con corrección vial si no hay API o demora.
 */
export const calculateRoadAwareShipping = async (
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): Promise<ShippingQuoteResult> => {
  const routingApiUrl = (process.env.ROUTING_API_URL || '').trim().replace(/\/$/, '');

  if (routingApiUrl) {
    try {
      const endpoint = `${routingApiUrl}/route/v1/driving/${lon1},${lat1};${lon2},${lat2}?overview=false`;
      const response = await fetch(endpoint, {
        signal: AbortSignal.timeout(3500),
      });
      if (response.ok) {
        const data = (await response.json()) as {
          routes?: Array<{ distance?: number }>;
        };
        const meters = data?.routes?.[0]?.distance;
        if (typeof meters === 'number' && Number.isFinite(meters) && meters > 0) {
          const distanceKm = Math.round((meters / 1000) * 100) / 100;
          return {
            distanceKm,
            shippingCost: computeTieredTariff(distanceKm),
            routeSource: 'ROUTING_API',
          };
        }
      }
    } catch {
      // Respaldo automático sin penalizar latencia de checkout
    }
  }

  const fallback = calculateHaversineShipping(lat1, lon1, lat2, lon2);
  return {
    ...fallback,
    routeSource: 'HAVERSINE_VIAL',
  };
};

export const validateProductDeliveryMode = (
  productType: string,
  deliveryMode: string | null | undefined,
  requestedDeliveryType: string
): string | null => {
  if (productType !== 'PRODUCTO') return null;

  const upper = String(requestedDeliveryType || '').trim().toUpperCase();
  const isDeliveryRequest = upper === 'DELIVERY' || upper === 'SHIPPING';

  if (deliveryMode === 'PICKUP_ONLY' && isDeliveryRequest) {
    return 'Este producto solo permite retiro en local.';
  }
  if (deliveryMode === 'DELIVERY_ONLY' && !isDeliveryRequest) {
    return 'Este producto solo permite envío a domicilio.';
  }

  return null;
};