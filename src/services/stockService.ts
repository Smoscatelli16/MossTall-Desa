// src/services/stockService.ts
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';

export const reserveProductStockAtomic = async (
  tx: Prisma.TransactionClient,
  productId: string,
  quantity: number
): Promise<void> => {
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

  const refreshed = await tx.product.findUnique({
    where: { id: productId },
    select: { stock: true },
  });

  if (refreshed && refreshed.stock <= 0) {
    await tx.product.update({
      where: { id: productId },
      data: { status: 'PAUSADO' },
    });
  }
};

export const restoreProductStock = async (
  productId: string,
  quantity: number,
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<void> => {
  if (!productId || !Number.isInteger(quantity) || quantity <= 0) return;

  await db.product.update({
    where: { id: productId },
    data: {
      stock: { increment: quantity },
      status: 'DISPONIBLE',
    },
  });
};