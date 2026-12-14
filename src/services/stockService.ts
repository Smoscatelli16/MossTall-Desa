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

  // Pausa atómica sin lectura adicional únicamente si el stock quedó en 0 o menos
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
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<void> => {
  if (!productId || !Number.isInteger(quantity) || quantity <= 0) return;

  // updateMany evita errores P2025 si la publicación fue eliminada/archivada durante una disputa
  await db.product.updateMany({
    where: { id: productId },
    data: {
      stock: { increment: quantity },
    },
  });

  // Reactiva a DISPONIBLE únicamente si estaba pausada por falta de stock (respeta ARCHIVADO/ELIMINADO)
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