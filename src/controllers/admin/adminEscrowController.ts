// src/controllers/admin/adminEscrowController.ts
import { Response } from 'express';
import { ShipmentStatus, TransactionState } from '@prisma/client';
import { MercadoPagoConfig, PaymentRefund } from 'mercadopago';
import { Resend } from 'resend';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { bindService } from '../../services/bindService';

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;
const RESEND_API_KEY = process.env.RESEND_API_KEY;

const mpClient = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN || '' });
const refundClient = new PaymentRefund(mpClient);
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

const maskAccount = (value?: string | null): string | null => {
  if (!value) return null;
  const clean = value.trim();
  if (clean.length <= 4) return '****';
  return `•••• ${clean.slice(-4)}`;
};

export const getEscrowOperations = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const stateFilter = String(req.query.state || 'ACTIVE').toUpperCase();

    const allowedFilterStates: TransactionState[] =
      stateFilter === 'DISPUTED'
        ? [TransactionState.DISPUTED]
        : stateFilter === 'PAID_HELD'
          ? [TransactionState.PAID_HELD, TransactionState.DELIVERY_CONFIRMED]
          : stateFilter === 'CLOSED'
            ? [TransactionState.FUNDS_RELEASED, TransactionState.REFUNDED]
            : [
                TransactionState.PAID_HELD,
                TransactionState.DELIVERY_CONFIRMED,
                TransactionState.DISPUTED,
              ];

    const transactions = await prisma.transaction.findMany({
      where: {
        state: { in: allowedFilterStates },
      },
      orderBy: [{ updatedAt: 'desc' }],
      take: 100,
      select: {
        id: true,
        state: true,
        paymentGateway: true,
        amount: true,
        grossAmount: true,
        platformFee: true,
        sellerPayout: true,
        sellerFinalAmount: true,
        mercadoPagoId: true,
        isReverseMarket: true,
        createdAt: true,
        updatedAt: true,
        buyer: {
          select: { id: true, name: true, email: true, phone: true },
        },
        seller: {
          select: { id: true, name: true, email: true, phone: true },
        },
        product: {
          select: {
            id: true,
            title: true,
            images: true,
            store: {
              select: {
                id: true,
                name: true,
                isMerchantVerified: true,
                cvu: true,
                cbu: true,
                alias: true,
              },
            },
          },
        },
        shipment: {
          select: {
            id: true,
            status: true,
            trackingNumber: true,
            distanceKm: true,
            shippingCost: true,
            estimatedDelivery: true,
            updatedAt: true,
            originAddress: {
              select: { street: true, number: true, city: true, reference: true },
            },
            destinationAddress: {
              select: { street: true, number: true, city: true, reference: true },
            },
          },
        },
        history: {
          orderBy: { createdAt: 'desc' },
          take: 15,
        },
        chatRoom: {
          select: {
            id: true,
            messages: {
              orderBy: { createdAt: 'desc' },
              take: 8,
              select: {
                id: true,
                senderId: true,
                content: true,
                createdAt: true,
                sender: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    const formatted = transactions.map((tx) => ({
      ...tx,
      amount: Number(tx.amount),
      grossAmount: Number(tx.grossAmount || tx.amount),
      platformFee: Number(tx.platformFee),
      sellerPayout: Number(tx.sellerPayout),
      sellerFinalAmount: Number(tx.sellerFinalAmount || tx.sellerPayout),
      shipment: tx.shipment
        ? {
            ...tx.shipment,
            shippingCost: Number(tx.shipment.shippingCost),
          }
        : null,
      product: tx.product
        ? {
            ...tx.product,
            store: {
              ...tx.product.store,
              cvu: maskAccount(tx.product.store.cvu),
              cbu: maskAccount(tx.product.store.cbu),
            },
          }
        : null,
    }));

    res.json({ data: formatted, total: formatted.length });
  } catch (error) {
    console.error('❌ [AdminEscrowController]: Error en getEscrowOperations:', error);
    res.status(500).json({ error: 'Error interno al consultar las operaciones en custodia.' });
  }
};

export const executeAdminEscrowAction = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { action, note, confirmOperatorAction } = req.body as {
      action?: 'FUNDS_RELEASED' | 'REFUNDED';
      note?: string;
      confirmOperatorAction?: boolean;
    };
    const operatorId = req.userId;

    if (!confirmOperatorAction) {
      res.status(400).json({
        error: 'Confirmación explícita del operador requerida para ejecutar movimientos irreversibles.',
      });
      return;
    }

    if (action !== 'FUNDS_RELEASED' && action !== 'REFUNDED') {
      res.status(400).json({ error: 'Acción inválida. Permitido: FUNDS_RELEASED o REFUNDED.' });
      return;
    }

    const transaction = await prisma.transaction.findUnique({
      where: { id },
      include: {
        buyer: true,
        seller: true,
        shipment: true,
        product: { include: { store: true } },
      },
    });

    if (!transaction) {
      res.status(404).json({ error: 'Transacción no encontrada.' });
      return;
    }

    if (transaction.state === action) {
      res.json({
        message: `La orden ya se encontraba en estado ${action} (idempotente).`,
        transaction,
      });
      return;
    }

    const allowedStates: TransactionState[] = [
      TransactionState.PAID_HELD,
      TransactionState.DELIVERY_CONFIRMED,
      TransactionState.DISPUTED,
    ];

    if (!allowedStates.includes(transaction.state)) {
      res.status(409).json({
        error: `No se puede ejecutar ${action} desde el estado actual (${transaction.state}).`,
      });
      return;
    }

    let forensicTag = `ADMIN_OP_${operatorId}`;

    if (action === 'FUNDS_RELEASED') {
      const targetCvuCbu = transaction.product?.store?.cvu || transaction.product?.store?.cbu;
      if (targetCvuCbu && process.env.BIND_API_URL) {
        const payoutAmount = Number(transaction.sellerPayout);
        const transferResult = await bindService.transferToCVU(
          targetCvuCbu,
          payoutAmount,
          'MEDIACION_ADMIN',
          transaction.id
        );
        if (!transferResult.success) {
          res.status(502).json({
            error: 'Fallo en la pasarela bancaria al liberar fondos.',
            details: transferResult.error,
          });
          return;
        }
        forensicTag = `ADMIN_${operatorId}_BIND_RELEASE`;
      } else {
        forensicTag = `ADMIN_${operatorId}_MANUAL_ESCROW_RELEASE`;
      }
    }

    if (action === 'REFUNDED') {
      if (transaction.paymentGateway === 'MERCADO_PAGO' && transaction.mercadoPagoId && MP_ACCESS_TOKEN) {
        try {
          const idempotencyKey = `admin_refund_${transaction.id}`;
          const refundResult = await refundClient.create({
            payment_id: transaction.mercadoPagoId,
            requestOptions: { idempotencyKey },
          });
          forensicTag = `ADMIN_${operatorId}_MP_REFUND_${refundResult.id}`;
        } catch (mpError: any) {
          res.status(502).json({
            error: 'Error reembolsando en Mercado Pago.',
            details: mpError.message,
          });
          return;
        }
      } else if (transaction.paymentGateway === 'BIND' && process.env.BIND_API_URL) {
        const buyerStore = await prisma.store.findFirst({ where: { ownerId: transaction.buyerId } });
        const buyerCvu = buyerStore?.cvu || buyerStore?.cbu;
        if (!buyerCvu) {
          res.status(400).json({
            error:
              'El comprador no tiene CVU/CBU registrado para devolución automática por BIND.',
          });
          return;
        }
        const refundAmount = Number(transaction.grossAmount || transaction.amount);
        const transferResult = await bindService.transferToCVU(
          buyerCvu,
          refundAmount,
          'REEMBOLSO_ADMIN',
          transaction.id
        );
        if (!transferResult.success) {
          res.status(502).json({
            error: 'Fallo BIND en devolución al comprador.',
            details: transferResult.error,
          });
          return;
        }
        forensicTag = `ADMIN_${operatorId}_BIND_REFUND`;
      } else {
        forensicTag = `ADMIN_${operatorId}_MANUAL_ESCROW_REFUND`;
      }
    }

    const cleanNote = note ? ` | Nota: ${note.trim().slice(0, 140)}` : '';
    const actorAudit = `${forensicTag}${cleanNote}`.slice(0, 240);

    const updatedTx = await prisma.$transaction(async (tx) => {
      const updated = await tx.transaction.update({
        where: { id: transaction.id },
        data: {
          state: action,
          updatedAt: new Date(),
          history: {
            create: {
              oldState: transaction.state,
              newState: action,
              actorId: actorAudit,
            },
          },
        },
      });

      if (
        action === 'REFUNDED' &&
        transaction.productId &&
        transaction.product &&
        !transaction.isReverseMarket
      ) {
        await tx.product.update({
          where: { id: transaction.productId },
          data: {
            stock: { increment: 1 },
            status: 'DISPONIBLE',
          },
        });
      }

      return updated;
    });

    if (resend) {
      if (action === 'FUNDS_RELEASED' && transaction.seller?.email) {
        resend.emails
          .send({
            from: 'Mission Vende Fideicomiso <onboarding@resend.dev>',
            to: transaction.seller.email,
            subject: '💰 Fondos liberados por el Fideicomiso Mission Vende',
            html: `<p>El operador de cumplimiento liberó los fondos de la orden <strong>#${transaction.id.slice(-6).toUpperCase()}</strong> por $${Number(transaction.sellerPayout).toLocaleString('es-AR')}.</p>`,
          })
          .catch(console.error);
      } else if (action === 'REFUNDED' && transaction.buyer?.email) {
        resend.emails
          .send({
            from: 'Mission Vende Fideicomiso <onboarding@resend.dev>',
            to: transaction.buyer.email,
            subject: '↩️ Reembolso procesado por el Fideicomiso Mission Vende',
            html: `<p>Se procesó el reembolso correspondiente a la orden <strong>#${transaction.id.slice(-6).toUpperCase()}</strong>.</p>`,
          })
          .catch(console.error);
      }
    }

    res.json({
      message:
        action === 'FUNDS_RELEASED'
          ? 'Fondos liberados atómicamente al vendedor.'
          : 'Reembolso ejecutado atómicamente al comprador.',
      transaction: updatedTx,
    });
  } catch (error) {
    console.error('❌ [AdminEscrowController]: Error en executeAdminEscrowAction:', error);
    res.status(500).json({ error: 'Error interno ejecutando la mediación fiduciaria.' });
  }
};

export const confirmAssistedShipmentDelivery = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { shipmentId } = req.params;
    const { confirmOperatorAction, releaseEscrow = true, note } = req.body as {
      confirmOperatorAction?: boolean;
      releaseEscrow?: boolean;
      note?: string;
    };
    const operatorId = req.userId;

    if (!confirmOperatorAction) {
      res.status(400).json({
        error: 'Debes confirmar explícitamente la recepción logística antes de ejecutar el cierre.',
      });
      return;
    }

    const shipment = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { transaction: true },
    });

    if (!shipment) {
      res.status(404).json({ error: 'Envío no encontrado.' });
      return;
    }

    if (
      shipment.status === ShipmentStatus.DELIVERED &&
      (!releaseEscrow || shipment.transaction.state === TransactionState.FUNDS_RELEASED)
    ) {
      res.json({
        message: 'El envío y el fideicomiso ya estaban sincronizados (idempotente).',
        shipment,
      });
      return;
    }

    const canReleaseFunds =
      releaseEscrow &&
      (shipment.transaction.state === TransactionState.PAID_HELD ||
        shipment.transaction.state === TransactionState.DELIVERY_CONFIRMED);

    const nextTxState = canReleaseFunds
      ? TransactionState.FUNDS_RELEASED
      : shipment.transaction.state;

    const cleanNote = note ? ` | ${note.trim().slice(0, 100)}` : '';
    const actorAudit = `ADMIN_${operatorId}_ASSISTED_DELIVERY${cleanNote}`.slice(0, 240);

    const result = await prisma.$transaction(async (tx) => {
      const updatedShipment = await tx.shipment.update({
        where: { id: shipment.id },
        data: {
          status: ShipmentStatus.DELIVERED,
          updatedAt: new Date(),
        },
      });

      const updatedTransaction = await tx.transaction.update({
        where: { id: shipment.transactionId },
        data: {
          state: nextTxState,
          updatedAt: new Date(),
          history: {
            create: {
              oldState: shipment.transaction.state,
              newState: nextTxState,
              actorId: actorAudit,
            },
          },
        },
      });

      return { updatedShipment, updatedTransaction };
    });

    res.json({
      message: canReleaseFunds
        ? 'Entrega confirmada y fondos del fideicomiso liberados atómicamente.'
        : 'Entrega marcada como DELIVERED con auditoría registrada.',
      shipment: result.updatedShipment,
      transaction: result.updatedTransaction,
    });
  } catch (error) {
    console.error('❌ [AdminEscrowController]: Error en confirmAssistedShipmentDelivery:', error);
    res.status(500).json({ error: 'Error interno al confirmar la entrega asistida.' });
  }
};