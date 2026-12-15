// src/controllers/commerce/disputeController.ts
import { Response } from 'express';
import { MercadoPagoConfig, PaymentRefund } from 'mercadopago';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { bindService } from '../../services/bindService';
import { validateStateTransition } from '../../utils/transactionState';
import { extractRequestIp, recordAdminAuditLog } from '../../services/adminAuditService';
import { restoreProductStock } from '../../services/stockService';
import { inferOrderQuantityFromAmounts } from '../../utils/orderQuantity';
import { ensureValidStoreMpAccessToken } from '../auth/mpOAuthController';

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const platformMpClient = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN });
const platformRefundClient = new PaymentRefund(platformMpClient);

export const disputeTransaction = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId as string;

  try {
    const transaction = await prisma.transaction.findUnique({
      where: { id },
      select: { id: true, buyerId: true, sellerId: true, state: true },
    });
    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.buyerId !== userId && transaction.sellerId !== userId) {
      return res.status(403).json({ error: 'Sin permiso.' });
    }
    if (!validateStateTransition(transaction.state, 'DISPUTED')) {
      return res.status(409).json({ error: 'Estado inválido.' });
    }

    const disputedTx = await prisma.transaction.update({
      where: { id },
      data: {
        state: 'DISPUTED',
        history: {
          create: { oldState: transaction.state, newState: 'DISPUTED', actorId: userId },
        },
      },
    });

    return res.json({ message: 'Transacción congelada.', transaction: disputedTx });
  } catch (error) {
    console.error('Error abriendo disputa:', error);
    return res.status(500).json({ error: 'Error al abrir disputa.' });
  }
};

export const resolveDispute = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const { resolution, note } = req.body as {
    resolution?: 'REFUNDED' | 'FUNDS_RELEASED';
    note?: string;
  };
  const adminId = req.userId;

  try {
    if (!adminId) return res.status(401).json({ error: 'No autorizado.' });

    if (resolution !== 'REFUNDED' && resolution !== 'FUNDS_RELEASED') {
      return res.status(400).json({ error: 'Resolución inválida.' });
    }

    const transaction = await prisma.transaction.findUnique({
      where: { id },
      select: {
        id: true,
        state: true,
        buyerId: true,
        paymentGateway: true,
        mercadoPagoId: true,
        grossAmount: true,
        targetNetAmount: true,
        sellerPayout: true,
        isReverseMarket: true,
        productId: true,
        product: {
          select: {
            type: true,
            price: true,
            store: { select: { id: true, cvu: true, cbu: true } },
          },
        },
      },
    });

    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.state !== 'DISPUTED') {
      return res.status(409).json({ error: 'No está en disputa.' });
    }

    let forensicLogId: string | null = null;

    if (resolution === 'FUNDS_RELEASED') {
      const targetCvuCbu = transaction.product?.store?.cvu || transaction.product?.store?.cbu;
      if (!targetCvuCbu) {
        return res
          .status(400)
          .json({ error: 'La tienda del vendedor no tiene CVU/CBU configurado.' });
      }

      if (process.env.BIND_API_URL) {
        const payoutAmount = new Prisma.Decimal(transaction.sellerPayout).toNumber();
        const transferResult = await bindService.transferToCVU(
          targetCvuCbu,
          payoutAmount,
          'RESOLUCION_DISPUTA',
          transaction.id
        );
        if (!transferResult.success) {
          console.error(`❌ [DisputeController]: Fallo BIND tx ${transaction.id}:`, transferResult.error);
          return res.status(502).json({ error: 'Error al transferir fondos al vendedor.' });
        }
        forensicLogId = 'BIND_RELEASE';
      } else {
        forensicLogId = 'MANUAL_RELEASE';
      }
    }

    if (resolution === 'REFUNDED') {
      const refundAmount = new Prisma.Decimal(transaction.grossAmount).toNumber();

      if (transaction.paymentGateway === 'MERCADO_PAGO') {
        if (!transaction.mercadoPagoId) {
          return res.status(400).json({ error: 'Sin ID de Mercado Pago para reembolsar.' });
        }
        try {
          let activeRefundClient = platformRefundClient;
          if (transaction.product?.store?.id) {
            const storeToken = await ensureValidStoreMpAccessToken(transaction.product.store.id);
            if (storeToken) {
              activeRefundClient = new PaymentRefund(
                new MercadoPagoConfig({ accessToken: storeToken.accessToken })
              );
            }
          }

          const idempotencyKey = `refund_dispute_${transaction.id}`;
          const refundResult = await activeRefundClient.create({
            payment_id: transaction.mercadoPagoId,
            requestOptions: { idempotencyKey },
          });
          forensicLogId = `MP_REFUND_${refundResult.id}`;
        } catch (mpError: any) {
          console.error(`❌ [DisputeController]: Fallo MP refund tx ${transaction.id}:`, mpError?.message);
          return res.status(502).json({ error: 'Fallo al reembolsar vía Mercado Pago.' });
        }
      } else if (transaction.paymentGateway === 'BIND' && process.env.BIND_API_URL) {
        const buyerStore = await prisma.store.findFirst({
          where: { ownerId: transaction.buyerId },
          select: { cvu: true, cbu: true },
        });
        const buyerCvu = buyerStore?.cvu || buyerStore?.cbu;

        if (!buyerCvu) {
          return res.status(400).json({
            error:
              'El comprador no tiene configurado un Perfil Comercial/CBU para recibir la devolución por BIND. Requiere intervención manual.',
          });
        }

        const transferResult = await bindService.transferToCVU(
          buyerCvu,
          refundAmount,
          'DEVOLUCION_DISPUTA',
          transaction.id
        );
        if (!transferResult.success) {
          console.error(`❌ [DisputeController]: Fallo BIND devolución tx ${transaction.id}:`, transferResult.error);
          return res.status(502).json({ error: 'Error al procesar devolución bancaria.' });
        }

        forensicLogId = 'BIND_REFUND';
      } else {
        forensicLogId = 'MANUAL_REFUND';
      }
    }

    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : null;
    const actorIdLog = `ADMIN_${adminId}_${forensicLogId}`;
    const clientIp = extractRequestIp(req);

    const restoredQty =
      resolution === 'REFUNDED' && transaction.product
        ? inferOrderQuantityFromAmounts(transaction.targetNetAmount, transaction.product.price)
        : 0;

    const resolvedTx = await prisma.$transaction(async (tx) => {
      const updated = await tx.transaction.update({
        where: { id },
        data: {
          state: resolution,
          updatedAt: new Date(),
          history: {
            create: {
              oldState: transaction.state,
              newState: resolution,
              actorId: actorIdLog,
              ipAddress: clientIp,
            },
          },
        },
      });

      if (
        resolution === 'REFUNDED' &&
        transaction.productId &&
        transaction.product?.type === 'PRODUCTO' &&
        !transaction.isReverseMarket &&
        restoredQty > 0
      ) {
        await restoreProductStock(transaction.productId, restoredQty, tx);
      }

      await recordAdminAuditLog(
        {
          adminId,
          action: 'DISPUTE_RESOLVE',
          entityType: 'DISPUTE',
          entityId: transaction.id,
          oldState: transaction.state,
          newState: resolution,
          note: cleanNote || `Resolución de disputa (${forensicLogId})`,
          ipAddress: clientIp,
        },
        tx
      );

      return updated;
    });

    return res.json({ message: 'Disputa resuelta.', transaction: resolvedTx });
  } catch (error) {
    console.error('Error resolviendo disputa:', error);
    return res.status(500).json({ error: 'Error interno.' });
  }
};

export const getDisputes = async (req: AuthRequest, res: Response) => {
  try {
    const rawPage = parseInt(req.query.page as string, 10);
    const rawLimit = parseInt(req.query.limit as string, 10);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 100) : 50;
    const skip = (page - 1) * limit;

    const [disputes, total] = await Promise.all([
      prisma.transaction.findMany({
        where: { state: 'DISPUTED' },
        skip,
        take: limit,
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          state: true,
          grossAmount: true,
          sellerFinalAmount: true,
          createdAt: true,
          updatedAt: true,
          buyer: { select: { name: true, email: true } },
          seller: { select: { name: true, email: true } },
          product: { select: { title: true, images: true } },
          history: { orderBy: { createdAt: 'desc' }, take: 20 },
        },
      }),
      prisma.transaction.count({ where: { state: 'DISPUTED' } }),
    ]);

    return res.json({
      data: disputes,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('Error obteniendo disputas:', error);
    return res
      .status(500)
      .json({ error: 'Error interno al consultar el tribunal de resoluciones.' });
  }
};