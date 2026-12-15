// tests/checkoutCalculator.test.ts
import { describe, expect, it } from 'vitest';
import { calculateCheckoutAmounts } from '../src/utils/checkoutCalculator';

describe('checkoutCalculator (Split MP + Envío Neo Mandados)', () => {
  it('calcula comisión 5%, IVA 21% sobre servicio, neto vendedor y envío dentro de applicationFee', () => {
    const result = calculateCheckoutAmounts({
      productPrice: 100000,
      shippingCost: 3000,
      applyGatewaySurcharge: false,
    });

    expect(result.sellerCommission).toBe(5000);
    expect(result.buyerServiceTax).toBe(1050);
    expect(result.sellerNetPayout).toBe(95000);
    expect(result.buyerTotal).toBe(104050);
    // Plataforma recauda comisión + impuesto comprador + envío Neo Mandados
    expect(result.applicationFee).toBe(9050);
    expect(result.buyerTotal - result.applicationFee).toBe(result.sellerNetPayout);
  });

  it('mantiene buyerTotal - applicationFee === sellerNetPayout sin envío', () => {
    const result = calculateCheckoutAmounts({
      productPrice: 25500.5,
      shippingCost: 0,
      applyGatewaySurcharge: false,
    });

    expect(result.sellerCommission).toBe(1275.03);
    expect(result.sellerNetPayout).toBe(24225.47);
    expect(Math.round((result.buyerTotal - result.applicationFee) * 100) / 100).toBe(
      result.sellerNetPayout
    );
  });

  it('sanitiza montos negativos a cero', () => {
    const result = calculateCheckoutAmounts({
      productPrice: -500,
      shippingCost: -100,
    });

    expect(result.productPrice).toBe(0);
    expect(result.shippingCost).toBe(0);
    expect(result.buyerTotal).toBe(0);
    expect(result.applicationFee).toBe(0);
  });
});