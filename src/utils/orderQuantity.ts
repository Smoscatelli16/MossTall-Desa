// src/utils/orderQuantity.ts
export const MAX_QUANTITY_PER_ORDER = 20;

export const parseOrderQuantity = (
  rawQuantity: unknown,
  productType: string,
  availableStock: number
): { quantity: number; error?: string } => {
  if (productType !== 'PRODUCTO') {
    return { quantity: 1 };
  }

  if (rawQuantity === undefined || rawQuantity === null || rawQuantity === '') {
    return { quantity: 1 };
  }

  const numeric = Number(rawQuantity);
  if (!Number.isInteger(numeric) || numeric < 1) {
    return {
      quantity: 1,
      error: 'La cantidad debe ser un número entero mayor o igual a 1.',
    };
  }

  const maxAllowed = Math.min(Math.max(availableStock, 0), MAX_QUANTITY_PER_ORDER);
  if (maxAllowed < 1) {
    return { quantity: 1, error: 'El producto ya no tiene stock disponible.' };
  }

  if (numeric > maxAllowed) {
    return {
      quantity: maxAllowed,
      error: `Solo podés comprar hasta ${maxAllowed} ${maxAllowed === 1 ? 'unidad' : 'unidades'} en esta operación.`,
    };
  }

  return { quantity: numeric };
};

export const inferOrderQuantityFromAmounts = (
  targetNetAmount: unknown,
  unitPrice: number
): number => {
  const numericTarget = Number(targetNetAmount);
  if (!Number.isFinite(numericTarget) || !Number.isFinite(unitPrice) || unitPrice <= 0) {
    return 1;
  }

  const inferred = Math.round(numericTarget / unitPrice);
  if (Number.isInteger(inferred) && inferred >= 1 && inferred <= MAX_QUANTITY_PER_ORDER) {
    return inferred;
  }

  return 1;
};