// src/utils/shippingCalculator.ts
const BASE_FEE = 1500;
const PER_KM_RATE = 350;
const MIN_SHIPPING_COST = 2000;
const ROUTE_MULTIPLIER = 1.3;

export const calculateHaversineShipping = (
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): { distanceKm: number; shippingCost: number } => {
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
  const distanceKm = Math.round(R * c * ROUTE_MULTIPLIER * 100) / 100;
  const shippingCost = Math.max(
    MIN_SHIPPING_COST,
    Math.round(BASE_FEE + distanceKm * PER_KM_RATE)
  );

  return { distanceKm, shippingCost };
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