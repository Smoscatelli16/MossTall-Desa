// tests/orderQuantity.test.ts
import { describe, expect, it } from 'vitest';
import {
  MAX_QUANTITY_PER_ORDER,
  inferOrderQuantityFromAmounts,
  parseOrderQuantity,
} from '../src/utils/orderQuantity';

describe('orderQuantity (Límites 1..20 e inferencia de unidades)', () => {
  it('acepta cantidades enteras válidas dentro de stock y tope máximo', () => {
    expect(parseOrderQuantity(3, 'PRODUCTO', 10)).toEqual({ quantity: 3 });
    expect(parseOrderQuantity(undefined, 'PRODUCTO', 5)).toEqual({ quantity: 1 });
  });

  it('limita servicios e infoproductos a 1 unidad', () => {
    expect(parseOrderQuantity(5, 'SERVICIO', 0)).toEqual({ quantity: 1 });
    expect(parseOrderQuantity(4, 'INFOPRODUCTO', 0)).toEqual({ quantity: 1 });
  });

  it('rechaza cantidades menores a 1, decimales o superiores al stock / tope 20', () => {
    expect(parseOrderQuantity(0, 'PRODUCTO', 10).error).toBeTruthy();
    expect(parseOrderQuantity(2.5, 'PRODUCTO', 10).error).toBeTruthy();
    expect(parseOrderQuantity(MAX_QUANTITY_PER_ORDER + 1, 'PRODUCTO', 50).error).toBeTruthy();
    expect(parseOrderQuantity(6, 'PRODUCTO', 4).error).toBeTruthy();
  });

  it('infiere correctamente la cantidad de unidades desde targetNetAmount', () => {
    expect(inferOrderQuantityFromAmounts(45000, 15000)).toBe(3);
    expect(inferOrderQuantityFromAmounts(15000, 15000)).toBe(1);
    expect(inferOrderQuantityFromAmounts(0, 15000)).toBe(1);
  });
});