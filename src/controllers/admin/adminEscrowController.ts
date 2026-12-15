// src/controllers/admin/adminEscrowController.ts
import { Response } from 'express';
import { ShipmentStatus, TransactionState } from '@prisma/client';
import { MercadoPagoConfig, PaymentRefund } from 'mercadopago';
import { Resend } from 'resend';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { bindService } from '../../services/bindService';
import { restoreProductStock } from '../../services/stockService';
import { inferOrderQuantityFromAmounts } from '../../utils/orderQuantity';
import { ensureValidStoreMpAccessToken } from '../auth/mpOAuthController';
import { extractRequestIp, recordAdminAuditLog } from '../../services/adminAuditService';
import { dispatchShipmentToNeoMandados } from '../../services/neoMandadosDispatchService';

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY;

const platformMpClient = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN });
const platformRefundClient = new PaymentRefund(platformMpClient);
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

const maskAccount = (value?: string | null): string | null => {
  if (!value) return null;
  const clean = value.trim();
  if (clean.length <= 4) return '****';
  return `•••• ${clean.slice(-4)}`;
};

const executeStorePayoutIfConfigured = async (params: {
  transactionId: string;
  sellerPayout: number;
  targetCvuCbu: string | null | undefined;
  operatorId: string | undefined;
  concept: string;
  tagSuffix: string;
}): Promise<{ ok: true; forensicTag: string } | { ok: false; errorMessage: string }> => {
  const { transactionId, sellerPayout, targetCvuCbu, operatorId, concept, tagSuffix } = params;

  if (targetCvuCbu && process.env.BIND_API_URL) {
    const transferResult = await bindService.transferToCVU(
      targetCvuCbu,
      sellerPayout,
      concept,
      transactionId
    );
    if (!transferResult.success) {
      console.error(`❌ [AdminEscrow]: Fallo BIND en tx ${transactionId}:`, transferResult.error);
      return {
        ok: false,
        errorMessage: 'Fallo en la pasarela bancaria al transferir los fondos al vendedor.',
      };
    }
    return { ok: true, forensicTag: `ADMIN_${operatorId}_BIND_${tagSuffix}` };
  }

  return { ok: true, forensicTag: `ADMIN_${operatorId}_MANUAL_${tagSuffix}` };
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
      take: 80,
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
        deliveryPinVerifiedAt: true,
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
            dispatchStatus: true,
            dispatchAttempts: true,
            dispatchLastError: true,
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
          take: 10,
          select: {
            id: true,
            oldState: true,
            newState: true,
            actorId: true,
            createdAt: true,
          },
        },
        chatRoom: {
          select: {
            id: true,
            messages: {
              orderBy: { createdAt: 'desc' },
              take: 5,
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

    if (!operatorId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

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
      select: {
        id: true,
        state: true,
        paymentGateway: true,
        amount: true,
        grossAmount: true,
        targetNetAmount: true,
        sellerPayout: true,
        mercadoPagoId: true,
        isReverseMarket: true,
        buyerId: true,
        productId: true,
        buyer: { select: { email: true } },
        seller: { select: { email: true } },
        product: {
          select: {
            id: true,
            type: true,
            price: true,
            store: {
              select: {
                id: true,
                cvu: true,
                cbu: true,
              },
            },
          },
        },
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
      const payoutRes = await executeStorePayoutIfConfigured({
        transactionId: transaction.id,
        sellerPayout: Number(transaction.sellerPayout),
        targetCvuCbu,
        operatorId,
        concept: 'MEDIACION_ADMIN',
        tagSuffix: 'RELEASE',
      });

      if (!payoutRes.ok) {
        res.status(502).json({ error: payoutRes.errorMessage });
        return;
      }
      forensicTag = payoutRes.forensicTag;
    }

    if (action === 'REFUNDED') {
      if (transaction.paymentGateway === 'MERCADO_PAGO' && transaction.mercadoPagoId) {
        try {
          const idempotencyKey = `admin_refund_${transaction.id}`;
          let activeRefundClient = platformRefundClient;

          if (transaction.product?.store?.id) {
            const storeToken = await ensureValidStoreMpAccessToken(transaction.product.store.id);
            if (storeToken) {
              const storeMpClient = new MercadoPagoConfig({
                accessToken: storeToken.accessToken,
              });
              activeRefundClient = new PaymentRefund(storeMpClient);
            }
          }

          if (!MP_ACCESS_TOKEN && activeRefundClient === platformRefundClient) {
            res.status(502).json({ error: 'Credenciales de Mercado Pago no disponibles para reembolso.' });
            return;
          }

          const refundResult = await activeRefundClient.create({
            payment_id: transaction.mercadoPagoId,
            requestOptions: { idempotencyKey },
          });
          forensicTag = `ADMIN_${operatorId}_MP_REFUND_${refundResult.id}`;
        } catch (mpError: any) {
          console.error(`❌ [AdminEscrow]: Error MP refund tx ${transaction.id}:`, mpError?.message);
          res.status(502).json({ error: 'Error procesando el reembolso en Mercado Pago.' });
          return;
        }
      } else if (transaction.paymentGateway === 'BIND' && process.env.BIND_API_URL) {
        const buyerStore = await prisma.store.findFirst({
          where: { ownerId: transaction.buyerId },
          select: { cvu: true, cbu: true },
        });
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
          console.error(`❌ [AdminEscrow]: Error BIND refund tx ${transaction.id}:`, transferResult.error);
          res.status(502).json({ error: 'Error procesando la devolución bancaria al comprador.' });
          return;
        }
        forensicTag = `ADMIN_${operatorId}_BIND_REFUND`;
      } else {
        forensicTag = `ADMIN_${operatorId}_MANUAL_ESCROW_REFUND`;
      }
    }

    const cleanNoteText = note ? note.trim().slice(0, 500) : null;
    const cleanNoteSuffix = cleanNoteText ? ` | Nota: ${cleanNoteText.slice(0, 140)}` : '';
    const actorAudit = `${forensicTag}${cleanNoteSuffix}`.slice(0, 240);
    const clientIp = extractRequestIp(req);

    const restoredQty =
      action === 'REFUNDED' && transaction.product
        ? inferOrderQuantityFromAmounts(transaction.targetNetAmount, transaction.product.price)
        : 1;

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
              ipAddress: clientIp,
            },
          },
        },
      });

      if (
        action === 'REFUNDED' &&
        transaction.productId &&
        transaction.product?.type === 'PRODUCTO' &&
        !transaction.isReverseMarket
      ) {
        await restoreProductStock(transaction.productId, restoredQty, tx);
      }

      await recordAdminAuditLog(
        {
          adminId: operatorId,
          action: action === 'FUNDS_RELEASED' ? 'ESCROW_RELEASE' : 'ESCROW_REFUND',
          entityType: 'TRANSACTION',
          entityId: transaction.id,
          oldState: transaction.state,
          newState: action,
          note: cleanNoteText || forensicTag,
          ipAddress: clientIp,
        },
        tx
      );

      return updated;
    });

    if (resend) {
      if (action === 'FUNDS_RELEASED' && transaction.seller?.email) {
        void resend.emails
          .send({
            from: 'Mission Vende Fideicomiso <no-reply@missionvende.com>',
            to: transaction.seller.email,
            subject: '💰 Fondos liberados por el Fideicomiso Mission Vende',
            html: `<p>El operador de cumplimiento liberó los fondos de la orden <strong>#${transaction.id.slice(-6).toUpperCase()}</strong> por $${Number(transaction.sellerPayout).toLocaleString('es-AR')}.</p>`,
          })
          .catch(console.error);
      } else if (action === 'REFUNDED' && transaction.buyer?.email) {
        void resend.emails
          .send({
            from: 'Mission Vende Fideicomiso <no-reply@missionvende.com>',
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

    if (!operatorId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    if (!confirmOperatorAction) {
      res.status(400).json({
        error: 'Debes confirmar explícitamente la recepción logística antes de ejecutar el cierre.',
      });
      return;
    }

    // TASK 66.2: Liberación asistida sin PIN solo para casos excepcionales con nota obligatoria
    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 500) : '';
    if (cleanNote.length < 10) {
      res.status(400).json({
        error:
          'Debés ingresar una nota obligatoria (mínimo 10 caracteres) justificando el cierre asistido sin PIN.',
      });
      return;
    }

    const shipment = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: {
        id: true,
        status: true,
        transactionId: true,
        transaction: {
          select: {
            id: true,
            state: true,
            sellerPayout: true,
            seller: { select: { email: true } },
            product: {
              select: {
                store: {
                  select: { cvu: true, cbu: true },
                },
              },
            },
          },
        },
      },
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

    let payoutTag = `ADMIN_${operatorId}_ASSISTED_DELIVERY`;

    if (canReleaseFunds) {
      const targetCvuCbu =
        shipment.transaction.product?.store?.cvu || shipment.transaction.product?.store?.cbu;
      const payoutRes = await executeStorePayoutIfConfigured({
        transactionId: shipment.transaction.id,
        sellerPayout: Number(shipment.transaction.sellerPayout),
        targetCvuCbu,
        operatorId,
        concept: 'ENTREGA_ASISTIDA',
        tagSuffix: 'ASSISTED_RELEASE',
      });

      if (!payoutRes.ok) {
        res.status(502).json({ error: payoutRes.errorMessage });
        return;
      }
      payoutTag = payoutRes.forensicTag;
    }

    const nextTxState = canReleaseFunds
      ? TransactionState.FUNDS_RELEASED
      : shipment.transaction.state;

    const actorAudit = `${payoutTag} | ${cleanNote.slice(0, 100)}`.slice(0, 240);
    const clientIp = extractRequestIp(req);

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
              ipAddress: clientIp,
            },
          },
        },
      });

      await recordAdminAuditLog(
        {
          adminId: operatorId,
          action: 'ASSISTED_DELIVERY',
          entityType: 'SHIPMENT',
          entityId: shipment.id,
          oldState: `${shipment.status}/${shipment.transaction.state}`,
          newState: `${ShipmentStatus.DELIVERED}/${nextTxState}`,
          note: cleanNote,
          ipAddress: clientIp,
        },
        tx
      );

      return { updatedShipment, updatedTransaction };
    });

    if (canReleaseFunds && resend && shipment.transaction.seller?.email) {
      void resend.emails
        .send({
          from: 'Mission Vende Fideicomiso <no-reply@missionvende.com>',
          to: shipment.transaction.seller.email,
          subject: '💰 Entrega confirmada y fondos liberados en Mission Vende',
          html: `<p>Confirmamos la entrega de la orden <strong>#${shipment.transaction.id.slice(-6).toUpperCase()}</strong> y liberamos $${Number(shipment.transaction.sellerPayout).toLocaleString('es-AR')} a tu cuenta.</p>`,
        })
        .catch(console.error);
    }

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

// TASK 66.1: Reintento administrativo explícito de despacho hacia Neo Mandados
export const retryShipmentDispatch = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { shipmentId } = req.params;
    const operatorId = req.userId;

    if (!operatorId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const shipment = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: {
        id: true,
        transactionId: true,
        dispatchStatus: true,
        transaction: { select: { state: true } },
      },
    });

    if (!shipment) {
      res.status(404).json({ error: 'Envío no encontrado.' });
      return;
    }

    if (
      shipment.transaction.state !== TransactionState.PAID_HELD &&
      shipment.transaction.state !== TransactionState.DELIVERY_CONFIRMED
    ) {
      res.status(409).json({
        error: `Solo se puede reintentar despacho en órdenes acreditadas (estado actual: ${shipment.transaction.state}).`,
      });
      return;
    }

    const outcome = await dispatchShipmentToNeoMandados(shipment.transactionId);

    await recordAdminAuditLog({
      adminId: operatorId,
      action: 'DISPATCH_RETRY',
      entityType: 'SHIPMENT',
      entityId: shipment.id,
      oldState: shipment.dispatchStatus,
      newState: outcome.dispatchStatus,
      note: outcome.ok
        ? `Despacho confirmado. Tracking: ${outcome.trackingNumber || 'N/A'}`
        : `Reintento fallido: ${outcome.errorMessage || 'Error desconocido'}`,
      ipAddress: extractRequestIp(req),
    });

    if (!outcome.ok) {
      res.status(502).json({
        error: 'El reintento de despacho a Neo Mandados falló nuevamente.',
        dispatchStatus: outcome.dispatchStatus,
      });
      return;
    }

    res.json({
      message: 'Despacho a Neo Mandados procesado con éxito.',
      dispatchStatus: outcome.dispatchStatus,
      trackingNumber: outcome.trackingNumber,
    });
  } catch (error) {
    console.error('❌ [AdminEscrowController]: Error en retryShipmentDispatch:', error);
    res.status(500).json({ error: 'Error interno al reintentar el despacho logístico.' });
  }
};