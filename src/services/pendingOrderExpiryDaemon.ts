// src/services/pendingOrderExpiryDaemon.ts
import { MercadoPagoConfig, Payment } from 'mercadopago';
import prisma from '../lib/prisma';
import { restoreProductStock } from './stockService';
import { inferOrderQuantityFromAmounts } from '../utils/orderQuantity';
import { ensureValidStoreMpAccessToken } from '../controllers/auth/mpOAuthController';

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const CHECK_INTERVAL_MS = 5 * 60 * 1000; // Cada 5 minutos
const LEGACY_PENDING_TTL_MS = 24 * 60 * 60 * 1000; // 24 h para órdenes sin reservedUntil explícito

let isRunning = false;

const checkIfApprovedInMercadoPago = async (params: {
  mercadoPagoId: string | null;
  storeId: string | undefined;
}): Promise<boolean> => {
  const { mercadoPagoId, storeId } = params;
  if (!mercadoPagoId) return false;

  if (storeId) {
    const storeToken = await ensureValidStoreMpAccessToken(storeId);
    if (storeToken) {
      try {
        const client = new MercadoPagoConfig({ accessToken: storeToken.accessToken });
        const payment = await new Payment(client).get({ id: mercadoPagoId });
        if (payment?.status === 'approved') return true;
      } catch {
        // Fallback a token plataforma
      }
    }
  }

  if (MP_ACCESS_TOKEN) {
    try {
      const client = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN });
      const payment = await new Payment(client).get({ id: mercadoPagoId });
      if (payment?.status === 'approved') return true;
    } catch {
      // No acreditado o inexistente
    }
  }

  return false;
};

export const sweepExpiredPendingOrders = async (): Promise<void> => {
  if (isRunning) return;
  isRunning = true;

  try {
    const now = new Date();
    const legacyCutoff = new Date(now.getTime() - LEGACY_PENDING_TTL_MS);

    const expiredOrders = await prisma.transaction.findMany({
      where: {
        state: 'PENDING',
        OR: [
          { reservedUntil: { lte: now } },
          { reservedUntil: null, createdAt: { lte: legacyCutoff } },
        ],
      },
      take: 50,
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        state: true,
        paymentGateway: true,
        mercadoPagoId: true,
        targetNetAmount: true,
        isReverseMarket: true,
        productId: true,
        product: {
          select: {
            id: true,
            type: true,
            price: true,
            storeId: true,
          },
        },
      },
    });

    for (const order of expiredOrders) {
      try {
        if (order.paymentGateway === 'MERCADO_PAGO' && order.mercadoPagoId) {
          const isApproved = await checkIfApprovedInMercadoPago({
            mercadoPagoId: order.mercadoPagoId,
            storeId: order.product?.storeId,
          });

          if (isApproved) {
            await prisma.transaction.updateMany({
              where: { id: order.id, state: 'PENDING' },
              data: {
                state: 'PAID_HELD',
                reservedUntil: null,
              },
            });
            continue;
          }
        }

        const qtyToRestore =
          order.product && order.product.type === 'PRODUCTO' && !order.isReverseMarket
            ? inferOrderQuantityFromAmounts(order.targetNetAmount, order.product.price)
            : 0;

        await prisma.$transaction(async (tx) => {
          const cancelled = await tx.transaction.updateMany({
            where: { id: order.id, state: 'PENDING' },
            data: {
              state: 'REFUNDED',
              reservedUntil: null,
            },
          });

          if (cancelled.count === 0) return;

          await tx.transactionHistory.create({
            data: {
              transactionId: order.id,
              oldState: 'PENDING',
              newState: 'REFUNDED',
              actorId: 'SYSTEM_PENDING_EXPIRY',
            },
          });

          if (order.productId && qtyToRestore > 0) {
            await restoreProductStock(order.productId, qtyToRestore, tx);
          }
        });
      } catch (itemError) {
        console.error(`⚠️ [PendingExpiryDaemon]: Error procesando orden ${order.id}:`, itemError);
      }
    }
  } catch (error) {
    console.error('❌ [PendingExpiryDaemon]: Error en barrido de órdenes pendientes:', error);
  } finally {
    isRunning = false;
  }
};

export const startPendingOrderExpiryDaemon = (): void => {
  setTimeout(() => {
    void sweepExpiredPendingOrders();
  }, 15_000);

  const timer = setInterval(() => {
    void sweepExpiredPendingOrders();
  }, CHECK_INTERVAL_MS);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }
};