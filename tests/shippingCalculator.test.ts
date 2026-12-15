// tests/shippingCalculator.test.ts
import { describe, expect, it } from 'vitest';
import {
  calculateHaversineShipping,
  validateNeoMandadosCoverage,
  validateProductDeliveryMode,
} from '../src/utils/shippingCalculator';

describe('shippingCalculator (Posadas Geofence + Corrección Vial)', () => {
  it('acepta origen y destino dentro de Posadas y aplica multiplicador vial y tarifa mínima', () => {
    const coverage = validateNeoMandadosCoverage(-27.3671, -55.8961, -27.3812, -55.9154);
    expect(coverage.covered).toBe(true);

    const quote = calculateHaversineShipping(-27.3671, -55.8961, -27.3812, -55.9154);
    expect(quote.distanceKm).toBeGreaterThan(2.5);
    expect(quote.shippingCost).toBeGreaterThanOrEqual(2000);
  });

  it('bloquea destino fuera de cobertura urbana (ej. Oberá)', () => {
    const coverage = validateNeoMandadosCoverage(-27.3671, -55.8961, -27.4871, -55.1199);
    expect(coverage.covered).toBe(false);
    expect(coverage.reason).toBe('DESTINATION_OUT_OF_COVERAGE');
  });

  it('valida restricciones PICKUP_ONLY y DELIVERY_ONLY', () => {
    expect(validateProductDeliveryMode('PRODUCTO', 'PICKUP_ONLY', 'DELIVERY')).toBeTruthy();
    expect(validateProductDeliveryMode('PRODUCTO', 'DELIVERY_ONLY', 'PICKUP')).toBeTruthy();
    expect(validateProductDeliveryMode('PRODUCTO', 'BOTH', 'DELIVERY')).toBeNull();
  });
});