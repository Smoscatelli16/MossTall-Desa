// src/utils/checkoutCalculator.ts
export interface CheckoutCalculationInput {
  productPrice: number;
  shippingCost?: number;
  applyGatewaySurcharge?: boolean;
}

export interface CheckoutCalculationResult {
  productPrice: number;         // P
  shippingCost: number;         // E (lo recauda la plataforma para pagar Neo Mandados)
  sellerCommission: number;     // C_vendedor = round2(P * 0.05)
  buyerServiceTax: number;      // I_comprador = round2(C_vendedor * r_imp)
  gatewayFinancialFee: number;  // F_mp
  buyerTotal: number;           // T_comprador = round2(P + E + I_comprador + F_mp)
  sellerNetPayout: number;      // L_vendedor = round2(P - C_vendedor)
  applicationFee: number;       // application_fee = round2(C_vendedor + I_comprador + E + F_mp)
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

  // En Split MP el cobro entra al collector del vendedor y application_fee deriva a la plataforma:
  // comisión vendedor + impuesto servicio comprador + envío Neo Mandados + recargo financiero.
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