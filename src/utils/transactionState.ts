// src/utils/transactionState.ts
import { Prisma } from '@prisma/client';
import { calculateCheckoutAmounts, CheckoutCalculationResult } from './checkoutCalculator';

export const FRONTEND_URL = (
  process.env.FRONTEND_URL || 'https://mosstall-frontend.vercel.app'
).replace(/\/$/, '');

export const VALID_TRANSITIONS: Record<string, string[]> = {
  PENDING: ['PAID_HELD', 'REFUNDED'],
  PAID_HELD: ['DELIVERY_CONFIRMED', 'FUNDS_RELEASED', 'DISPUTED'],
  DELIVERY_CONFIRMED: ['FUNDS_RELEASED', 'DISPUTED'],
  DISPUTED: ['REFUNDED', 'FUNDS_RELEASED'],
};

export const validateStateTransition = (currentState: string, newState: string): boolean => {
  const allowed = VALID_TRANSITIONS[currentState];
  return allowed ? allowed.includes(newState) : false;
};

export const buildTransactionFinancialData = (params: {
  productPrice: number;
  shippingCost?: number;
  applyGatewaySurcharge: boolean;
}): {
  amounts: CheckoutCalculationResult;
  prismaData: {
    amount: Prisma.Decimal;
    grossAmount: Prisma.Decimal;
    targetNetAmount: Prisma.Decimal;
    platformFee: Prisma.Decimal;
    netPlatformFeeAmount: Prisma.Decimal;
    taxFeeAmount: Prisma.Decimal;
    gatewayFeeAmount: Prisma.Decimal;
    sellerPayout: Prisma.Decimal;
    sellerFinalAmount: Prisma.Decimal;
  };
} => {
  const amounts = calculateCheckoutAmounts(params);

  return {
    amounts,
    prismaData: {
      amount: new Prisma.Decimal(amounts.buyerTotal),
      grossAmount: new Prisma.Decimal(amounts.buyerTotal),
      targetNetAmount: new Prisma.Decimal(amounts.productPrice),
      platformFee: new Prisma.Decimal(amounts.applicationFee),
      netPlatformFeeAmount: new Prisma.Decimal(amounts.sellerCommission),
      taxFeeAmount: new Prisma.Decimal(amounts.buyerServiceTax),
      gatewayFeeAmount: new Prisma.Decimal(amounts.gatewayFinancialFee),
      sellerPayout: new Prisma.Decimal(amounts.sellerNetPayout),
      sellerFinalAmount: new Prisma.Decimal(amounts.sellerNetPayout),
    },
  };
};