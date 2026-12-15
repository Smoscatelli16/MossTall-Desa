// tests/transactionState.test.ts
import { describe, expect, it } from 'vitest';
import {
  buildTransactionFinancialData,
  validateStateTransition,
} from '../src/utils/transactionState';

describe('transactionState (Máquina de estados y datos financieros Prisma)', () => {
  it('permite únicamente transiciones válidas del ciclo de vida Escrow', () => {
    expect(validateStateTransition('PENDING', 'PAID_HELD')).toBe(true);
    expect(validateStateTransition('PENDING', 'REFUNDED')).toBe(true);
    expect(validateStateTransition('PAID_HELD', 'FUNDS_RELEASED')).toBe(true);
    expect(validateStateTransition('PAID_HELD', 'DISPUTED')).toBe(true);
    expect(validateStateTransition('DISPUTED', 'REFUNDED')).toBe(true);
    expect(validateStateTransition('DISPUTED', 'FUNDS_RELEASED')).toBe(true);
  });

  it('bloquea transiciones inválidas o retrocesos desde estados terminales', () => {
    expect(validateStateTransition('PENDING', 'FUNDS_RELEASED')).toBe(false);
    expect(validateStateTransition('FUNDS_RELEASED', 'REFUNDED')).toBe(false);
    expect(validateStateTransition('REFUNDED', 'PAID_HELD')).toBe(false);
    expect(validateStateTransition('PAID_HELD', 'PENDING')).toBe(false);
  });

  it('construye Decimals consistentes para persistencia en Prisma', () => {
    const { amounts, prismaData } = buildTransactionFinancialData({
      productPrice: 40000,
      shippingCost: 2500,
      applyGatewaySurcharge: false,
    });

    expect(Number(prismaData.amount)).toBe(amounts.buyerTotal);
    expect(Number(prismaData.platformFee)).toBe(amounts.applicationFee);
    expect(Number(prismaData.sellerPayout)).toBe(amounts.sellerNetPayout);
    expect(Number(prismaData.targetNetAmount)).toBe(40000);
  });
});