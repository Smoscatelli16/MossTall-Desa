// tests/variantsAndCart.test.ts
import { describe, expect, it, vi } from 'vitest';
import { calculateCartCheckoutAmounts } from '../src/utils/checkoutCalculator';
import {
  reserveOrderItemsStockAtomic,
  reserveProductStockAtomic,
  restoreOrderItemsStock,
} from '../src/services/stockService';

describe('Brief #068 — Variantes y Carrito Multi-Producto por Tienda', () => {
  it('recalcula montos de carrito multi-ítem con un solo envío y comisión del 5%', () => {
    const result = calculateCartCheckoutAmounts(
      [
        { unitPrice: 10000, quantity: 2 }, // 20000
        { unitPrice: 5000, quantity: 1 },  // 5000
      ],
      { shippingCost: 2500, applyGatewaySurcharge: false }
    );

    expect(result.productPrice).toBe(25000);
    expect(result.shippingCost).toBe(2500);
    expect(result.sellerCommission).toBe(1250); // 5% de 25000
    expect(result.sellerNetPayout).toBe(23750);
    expect(result.buyerTotal).toBe(25000 + 2500 + result.buyerServiceTax);
    expect(result.applicationFee).toBe(1250 + result.buyerServiceTax + 2500);
  });

  it('reserva stock atómico de variante y sincroniza stock agregado del producto padre', async () => {
    const txMock: any = {
      productVariant: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        aggregate: vi.fn().mockResolvedValue({ _sum: { stock: 0 } }),
      },
      product: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };

    await reserveProductStockAtomic(txMock, 'prod-1', 2, 'var-m');

    expect(txMock.productVariant.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'var-m',
          productId: 'prod-1',
          isActive: true,
          stock: { gte: 2 },
        }),
        data: { stock: { decrement: 2 } },
      })
    );
    expect(txMock.product.updateMany).toHaveBeenCalledWith({
      where: { id: 'prod-1' },
      data: { stock: 0 },
    });
    expect(txMock.product.updateMany).toHaveBeenCalledWith({
      where: { id: 'prod-1', status: 'DISPONIBLE' },
      data: { status: 'PAUSADO' },
    });
  });

  it('rechaza con INSUFFICIENT_STOCK si la variante no tiene stock suficiente', async () => {
    const txMock: any = {
      productVariant: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        aggregate: vi.fn(),
      },
      product: {
        updateMany: vi.fn(),
      },
    };

    await expect(reserveProductStockAtomic(txMock, 'prod-1', 5, 'var-l')).rejects.toThrow(
      'INSUFFICIENT_STOCK'
    );
    expect(txMock.productVariant.aggregate).not.toHaveBeenCalled();
  });

  it('consolida ítems repetidos y ordena determinísticamente en reservas y restituciones multi-ítem', async () => {
    const reservedOrder: string[] = [];
    const txMock: any = {
      productVariant: {
        updateMany: vi.fn().mockImplementation((args: any) => {
          reservedOrder.push(`${args.where.productId}:${args.where.id}:${args.data.stock.decrement}`);
          return Promise.resolve({ count: 1 });
        }),
        aggregate: vi.fn().mockResolvedValue({ _sum: { stock: 4 } }),
      },
      product: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };

    await reserveOrderItemsStockAtomic(txMock, [
      { productId: 'prod-b', variantId: 'var-2', quantity: 1 },
      { productId: 'prod-a', variantId: 'var-1', quantity: 2 },
      { productId: 'prod-a', variantId: 'var-1', quantity: 1 },
    ]);

    expect(reservedOrder).toEqual(['prod-a:var-1:3', 'prod-b:var-2:1']);

    await restoreOrderItemsStock(
      [
        { productId: 'prod-a', variantId: 'var-1', quantity: 3 },
        { productId: 'prod-b', variantId: 'var-2', quantity: 1 },
      ],
      txMock
    );

    expect(txMock.productVariant.updateMany).toHaveBeenCalledWith({
      where: { id: 'var-1', productId: 'prod-a' },
      data: { stock: { increment: 3 } },
    });
  });
});