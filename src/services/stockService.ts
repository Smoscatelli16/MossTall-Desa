// src/services/stockService.ts
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';

export interface StockLineItem {
  productId: string;
  variantId?: string | null;
  quantity: number;
}

const syncParentStockFromVariants = async (
  db: Prisma.TransactionClient | typeof prisma,
  productId: string
): Promise<void> => {
  const agg = await db.productVariant.aggregate({
    where: { productId, isActive: true },
    _sum: { stock: true },
  });

  const totalVariantStock = Math.max(0, agg._sum.stock ?? 0);

  await db.product.updateMany({
    where: { id: productId },
    data: { stock: totalVariantStock },
  });

  if (totalVariantStock <= 0) {
    await db.product.updateMany({
      where: { id: productId, status: 'DISPONIBLE' },
      data: { status: 'PAUSADO' },
    });
  } else {
    await db.product.updateMany({
      where: { id: productId, status: 'PAUSADO' },
      data: { status: 'DISPONIBLE' },
    });
  }
};

export const reserveProductStockAtomic = async (
  tx: Prisma.TransactionClient,
  productId: string,
  quantity: number,
  variantId?: string | null
): Promise<void> => {
  if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
    throw new Error('INSUFFICIENT_STOCK');
  }

  if (variantId) {
    const variantReservation = await tx.productVariant.updateMany({
      where: {
        id: variantId,
        productId,
        isActive: true,
        stock: { gte: quantity },
        product: { status: 'DISPONIBLE' },
      },
      data: {
        stock: { decrement: quantity },
      },
    });

    if (variantReservation.count === 0) {
      throw new Error('INSUFFICIENT_STOCK');
    }

    await syncParentStockFromVariants(tx, productId);
    return;
  }

  const reservation = await tx.product.updateMany({
    where: {
      id: productId,
      status: 'DISPONIBLE',
      stock: { gte: quantity },
    },
    data: {
      stock: { decrement: quantity },
    },
  });

  if (reservation.count === 0) {
    throw new Error('INSUFFICIENT_STOCK');
  }

  await tx.product.updateMany({
    where: {
      id: productId,
      status: 'DISPONIBLE',
      stock: { lte: 0 },
    },
    data: {
      status: 'PAUSADO',
    },
  });
};

export const restoreProductStock = async (
  productId: string,
  quantity: number,
  db: Prisma.TransactionClient | typeof prisma = prisma,
  variantId?: string | null
): Promise<void> => {
  if (!productId || !Number.isInteger(quantity) || quantity <= 0) return;

  if (variantId) {
    const updatedVariant = await db.productVariant.updateMany({
      where: { id: variantId, productId },
      data: { stock: { increment: quantity } },
    });

    if (updatedVariant.count > 0) {
      await syncParentStockFromVariants(db, productId);
      return;
    }
  }

  await db.product.updateMany({
    where: { id: productId },
    data: {
      stock: { increment: quantity },
    },
  });

  await db.product.updateMany({
    where: {
      id: productId,
      status: 'PAUSADO',
      stock: { gt: 0 },
    },
    data: {
      status: 'DISPONIBLE',
    },
  });
};

const consolidateAndSortItems = (items: StockLineItem[]): StockLineItem[] => {
  const merged = new Map<string, StockLineItem>();
  for (const raw of items) {
    if (!raw.productId || !Number.isInteger(raw.quantity) || raw.quantity <= 0) continue;
    const normalizedVariantId = raw.variantId || null;
    const key = `${raw.productId}::${normalizedVariantId || ''}`;
    const existing = merged.get(key);
    if (existing) {
      existing.quantity += raw.quantity;
    } else {
      merged.set(key, {
        productId: raw.productId,
        variantId: normalizedVariantId,
        quantity: raw.quantity,
      });
    }
  }

  return Array.from(merged.values()).sort((a, b) => {
    const prodCmp = a.productId.localeCompare(b.productId);
    if (prodCmp !== 0) return prodCmp;
    return (a.variantId || '').localeCompare(b.variantId || '');
  });
};

export const reserveOrderItemsStockAtomic = async (
  tx: Prisma.TransactionClient,
  items: StockLineItem[]
): Promise<void> => {
  const ordered = consolidateAndSortItems(items);
  if (ordered.length === 0) {
    throw new Error('INSUFFICIENT_STOCK');
  }

  for (const item of ordered) {
    await reserveProductStockAtomic(tx, item.productId, item.quantity, item.variantId);
  }
};

export const restoreOrderItemsStock = async (
  items: StockLineItem[],
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<void> => {
  const ordered = consolidateAndSortItems(items);
  for (const item of ordered) {
    await restoreProductStock(item.productId, item.quantity, db, item.variantId);
  }
};