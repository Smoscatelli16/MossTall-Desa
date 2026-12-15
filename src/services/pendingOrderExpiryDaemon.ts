// src/services/pendingOrderExpiryDaemon.ts
import { MercadoPagoConfig, Payment } from 'mercadopago';
import prisma from '../lib/prisma';
import { restoreOrderItemsStock, restoreProductStock, StockLineItem } from './stockService';
import { inferOrderQuantityFromAmounts } from '../utils/orderQuantity';
import { ensureValidStoreMpAccessToken } from '../controllers/auth/mpOAuthController';

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const CHECK_INTERVAL_MS = 5 * 60 * 1000; // Cada 5 minutos
const LEGACY_PENDING_TTL_MS = 24 * 60 * 60 * 1000; // 24 h para órdenes sin reservedUntil explícito
const NEED_INACTIVITY_EXPIRY_DAYS = 30;
const READ_NOTIFICATIONS_RETENTION_DAYS = 60;

let isRunning = false;
let lastHygieneRunTs = 0;
const HYGIENE_INTERVAL_MS = 60 * 60 * 1000; // Cada 1 hora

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

export const runMarketplaceHygieneMaintenance = async (): Promise<void> => {
  const now = new Date();
  const needCutoff = new Date(now.getTime() - NEED_INACTIVITY_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
  const notificationCutoff = new Date(
    now.getTime() - READ_NOTIFICATIONS_RETENTION_DAYS * 24 * 60 * 60 * 1000
  );

  try {
    // TASK 68.4: Auto-cierre de pedidos de Mercado Inverso (/se-busca) tras 30 días sin actividad
    await prisma.needListing.updateMany({
      where: {
        status: 'OPEN',
        OR: [
          { expiresAt: { lte: now } },
          { expiresAt: null, lastActivityAt: { lte: needCutoff } },
        ],
      },
      data: {
        status: 'EXPIRED',
      },
    });

    // TASK 68.3: Purga periódica de notificaciones antiguas ya leídas
    await prisma.notification.deleteMany({
      where: {
        readAt: { not: null, lte: notificationCutoff },
      },
    });
  } catch (err) {
    console.warn('⚠️ [HygieneMaintenance]: Error en limpieza periódica:', err);
  }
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
        storeId: true,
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
        items: {
          select: {
            productId: true,
            variantId: true,
            quantity: true,
            product: { select: { type: true } },
          },
        },
      },
    });

    for (const order of expiredOrders) {
      try {
        if (order.paymentGateway === 'MERCADO_PAGO' && order.mercadoPagoId) {
          const isApproved = await checkIfApprovedInMercadoPago({
            mercadoPagoId: order.mercadoPagoId,
            storeId: order.storeId || order.product?.storeId,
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

        const multiItemsToRestore: StockLineItem[] = order.items
          .filter((i) => i.product.type === 'PRODUCTO')
          .map((i) => ({
            productId: i.productId,
            variantId: i.variantId,
            quantity: i.quantity,
          }));

        const legacyQtyToRestore =
          multiItemsToRestore.length === 0 &&
          order.product &&
          order.product.type === 'PRODUCTO' &&
          !order.isReverseMarket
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

          if (multiItemsToRestore.length > 0) {
            await restoreOrderItemsStock(multiItemsToRestore, tx);
          } else if (order.productId && legacyQtyToRestore > 0) {
            await restoreProductStock(order.productId, legacyQtyToRestore, tx);
          }
        });
      } catch (itemError) {
        console.error(`⚠️ [PendingExpiryDaemon]: Error procesando orden ${order.id}:`, itemError);
      }
    }

    if (Date.now() - lastHygieneRunTs >= HYGIENE_INTERVAL_MS) {
      lastHygieneRunTs = Date.now();
      await runMarketplaceHygieneMaintenance();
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