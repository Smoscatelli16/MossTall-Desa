// src/utils/checkoutCalculator.ts
export interface CheckoutCalculationInput {
  productPrice: number;
  shippingCost?: number;
  applyGatewaySurcharge?: boolean;
}

export interface CartLinePriceInput {
  unitPrice: number;
  quantity: number;
}

export interface CheckoutCalculationResult {
  productPrice: number;
  shippingCost: number;
  sellerCommission: number;
  buyerServiceTax: number;
  gatewayFinancialFee: number;
  buyerTotal: number;
  sellerNetPayout: number;
  applicationFee: number;
  taxRateApplied: number;
  gatewayRateApplied: number;
}

export const round2 = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;

export const calculateCheckoutAmounts = (
  input: CheckoutCalculationInput
): CheckoutCalculationResult => {
  const P = round2(Math.max(0, Number(input.productPrice) || 0));
  const E = round2(Math.max(0, Number(input.shippingCost) || 0));

  const parsedTaxRate = Number(process.env.ESCROW_SERVICE_TAX_RATE);
  const taxRate = Number.isFinite(parsedTaxRate) && parsedTaxRate >= 0 ? parsedTaxRate : 0.21;

  const parsedGatewayRate = Number(process.env.MP_FINANCIAL_SURCHARGE_RATE);
  const gatewayRate =
    input.applyGatewaySurcharge && Number.isFinite(parsedGatewayRate) && parsedGatewayRate > 0
      ? parsedGatewayRate
      : 0;

  const sellerCommission = round2(P * 0.05);
  const buyerServiceTax = round2(sellerCommission * taxRate);

  const taxableBaseForGateway = round2(P + E + buyerServiceTax);
  const gatewayFinancialFee =
    gatewayRate > 0 ? round2(taxableBaseForGateway * gatewayRate) : 0;

  const buyerTotal = round2(P + E + buyerServiceTax + gatewayFinancialFee);
  const sellerNetPayout = round2(P - sellerCommission);

  const applicationFee = round2(
    sellerCommission + buyerServiceTax + E + gatewayFinancialFee
  );

  return {
    productPrice: P,
    shippingCost: E,
    sellerCommission,
    buyerServiceTax,
    gatewayFinancialFee,
    buyerTotal,
    sellerNetPayout,
    applicationFee,
    taxRateApplied: taxRate,
    gatewayRateApplied: gatewayRate,
  };
};

export const calculateCartCheckoutAmounts = (
  items: CartLinePriceInput[],
  options?: { shippingCost?: number; applyGatewaySurcharge?: boolean }
): CheckoutCalculationResult => {
  const subtotal = round2(
    items.reduce((acc, item) => {
      const unit = Math.max(0, Number(item.unitPrice) || 0);
      const qty = Math.max(0, Math.floor(Number(item.quantity) || 0));
      return acc + round2(unit * qty);
    }, 0)
  );

  return calculateCheckoutAmounts({
    productPrice: subtotal,
    shippingCost: options?.shippingCost ?? 0,
    applyGatewaySurcharge: options?.applyGatewaySurcharge ?? false,
  });
};