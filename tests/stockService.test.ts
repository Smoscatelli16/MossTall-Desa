// tests/stockService.test.ts
import { describe, expect, it, vi } from 'vitest';
import { reserveProductStockAtomic, restoreProductStock } from '../src/services/stockService';

describe('stockService (Reserva atómica y restitución multi-unidad)', () => {
  it('descuenta stock y pausa automáticamente si queda en 0', async () => {
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    const fakeTx = { product: { updateMany } } as any;

    await reserveProductStockAtomic(fakeTx, 'prod-1', 3);

    expect(updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 'prod-1', status: 'DISPONIBLE', stock: { gte: 3 } },
      data: { stock: { decrement: 3 } },
    });
    expect(updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'prod-1', status: 'DISPONIBLE', stock: { lte: 0 } },
      data: { status: 'PAUSADO' },
    });
  });

  it('lanza INSUFFICIENT_STOCK si el update condicional no afectó filas', async () => {
    const updateMany = vi.fn().mockResolvedValueOnce({ count: 0 });
    const fakeTx = { product: { updateMany } } as any;

    await expect(reserveProductStockAtomic(fakeTx, 'prod-1', 5)).rejects.toThrow(
      'INSUFFICIENT_STOCK'
    );
  });

  it('restituye unidades y reactiva únicamente si estaba PAUSADO', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const fakeDb = { product: { updateMany } } as any;

    await restoreProductStock('prod-1', 4, fakeDb);

    expect(updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 'prod-1' },
      data: { stock: { increment: 4 } },
    });
    expect(updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'prod-1', status: 'PAUSADO', stock: { gt: 0 } },
      data: { status: 'DISPONIBLE' },
    });
  });
});