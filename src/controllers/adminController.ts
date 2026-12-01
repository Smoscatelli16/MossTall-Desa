// src/controllers/adminController.ts
import { Response } from 'express';
import {
  AnalyticsWindow,
  IvitCategory,
  NeedSentimentLabel,
  Prisma,
  ShipmentStatus,
  TransactionState,
} from '@prisma/client';
import { MercadoPagoConfig, PaymentRefund } from 'mercadopago';
import { Resend } from 'resend';
import prisma from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { bindService } from '../services/bindService';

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

// ============================================================================
// GET /api/admin/overview — Resumen ejecutivo para cabecera del Backoffice
// ============================================================================
export const getAdminOverview = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const [
      pendingStoresCount,
      verifiedStoresCount,
      heldOrdersCount,
      disputedOrdersCount,
      activeShipmentsCount,
      ivitAlertsCount,
      urgentNeedsCount,
    ] = await Promise.all([
      prisma.store.count({ where: { isMerchantVerified: false } }),
      prisma.store.count({ where: { isMerchantVerified: true } }),
      prisma.transaction.count({ where: { state: TransactionState.PAID_HELD } }),
      prisma.transaction.count({ where: { state: TransactionState.DISPUTED } }),
      prisma.shipment.count({
        where: {
          status: {
            in: [
              ShipmentStatus.PENDING,
              ShipmentStatus.PREPARING,
              ShipmentStatus.READY_FOR_PICKUP,
              ShipmentStatus.IN_TRANSIT,
            ],
          },
        },
      }),
      prisma.ivitSnapshot.count({
        where: { level: { in: ['ALERT', 'CRITICAL'] } },
      }),
      prisma.needListing.count({
        where: {
          status: 'OPEN',
          sentimentLabel: { in: [NeedSentimentLabel.URGENT, NeedSentimentLabel.FRUSTRATED] },
        },
      }),
    ]);

    res.json({
      operatorId: req.userId,
      posthogDashboardUrl: process.env.POSTHOG_DASHBOARD_URL || 'https://us.posthog.com',
      kpis: {
        pendingStoresCount,
        verifiedStoresCount,
        heldOrdersCount,
        disputedOrdersCount,
        activeShipmentsCount,
        ivitAlertsCount,
        urgentNeedsCount,
      },
    });
  } catch (error) {
    console.error('❌ [AdminController]: Error en getAdminOverview:', error);
    res.status(500).json({ error: 'Error interno al cargar el resumen operativo.' });
  }
};

// ============================================================================
// TASK 59.1 / 62A.4: AUDITORÍA KYC MANUAL Y COLA DE EXCEPCIONES (COMERCIOS)
// ============================================================================
export const getKycQueue = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const statusFilter = String(req.query.status || 'PENDING').toUpperCase();

    const whereClause: Prisma.StoreWhereInput =
      statusFilter === 'VERIFIED'
        ? { isMerchantVerified: true }
        : statusFilter === 'ALL'
          ? {}
          : { isMerchantVerified: false };

    const stores = await prisma.store.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        name: true,
        description: true,
        logoUrl: true,
        type: true,
        isMerchantVerified: true,
        kycDniFrontUrl: true,
        kycDniBackUrl: true,
        kycSelfieUrl: true,
        kycFallbackReason: true,
        kycSubmittedAt: true,
        cbu: true,
        cvu: true,
        alias: true,
        ratingAverage: true,
        totalSales: true,
        createdAt: true,
        updatedAt: true,
        owner: {
          select: {
            id: true,
            name: true,
            email: true,
            dni: true,
            phone: true,
            isEmailVerified: true,
            termsAccepted: true,
            termsVersion: true,
            createdAt: true,
          },
        },
        address: {
          select: {
            street: true,
            number: true,
            city: true,
            province: true,
            reference: true,
          },
        },
        _count: {
          select: { products: true },
        },
      },
    });

    const sanitizedStores = stores.map((store) => ({
      id: store.id,
      name: store.name,
      description: store.description,
      logoUrl: store.logoUrl,
      type: store.type,
      isMerchantVerified: store.isMerchantVerified,
      kycEvidence: {
        dniFrontUrl: store.kycDniFrontUrl || null,
        dniBackUrl: store.kycDniBackUrl || null,
        selfieUrl: store.kycSelfieUrl || null,
        fallbackReason: store.kycFallbackReason || null,
        submittedAt: store.kycSubmittedAt || null,
      },
      payoutSummary: {
        hasPayoutAccount: Boolean(store.cvu || store.cbu || store.alias),
        cvuMasked: maskAccount(store.cvu),
        cbuMasked: maskAccount(store.cbu),
        alias: store.alias || null,
      },
      metrics: {
        ratingAverage: store.ratingAverage,
        totalSales: store.totalSales,
        productsCount: store._count.products,
      },
      address: store.address,
      owner: store.owner,
      createdAt: store.createdAt,
      updatedAt: store.updatedAt,
    }));

    res.json({ data: sanitizedStores, total: sanitizedStores.length });
  } catch (error) {
    console.error('❌ [AdminController]: Error en getKycQueue:', error);
    res.status(500).json({ error: 'Error interno al consultar la cola KYC.' });
  }
};

export const reviewStoreKyc = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { storeId } = req.params;
    const { decision, reason } = req.body as {
      decision?: 'APPROVE' | 'REJECT';
      reason?: string;
    };
    const operatorId = req.userId;

    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      res.status(400).json({ error: 'Decisión inválida. Debe ser APPROVE o REJECT.' });
      return;
    }

    if (decision === 'REJECT' && (!reason || reason.trim().length < 5)) {
      res.status(400).json({
        error: 'Debes indicar un motivo claro (mínimo 5 caracteres) para rechazar la verificación.',
      });
      return;
    }

    const store = await prisma.store.findUnique({
      where: { id: storeId },
      include: {
        owner: { select: { id: true, name: true, email: true, dni: true } },
      },
    });

    if (!store) {
      res.status(404).json({ error: 'Comercio no encontrado.' });
      return;
    }

    const isApproved = decision === 'APPROVE';

    const updatedStore = await prisma.store.update({
      where: { id: storeId },
      data: {
        isMerchantVerified: isApproved,
      },
      select: {
        id: true,
        name: true,
        isMerchantVerified: true,
        updatedAt: true,
      },
    });

    console.log(
      `🛡️ [KYC_AUDIT]: Operador=${operatorId} | Store=${store.id} (${store.name}) | ` +
        `Decision=${decision} | Motivo=${reason || 'Verificación aprobada'}`
    );

    if (resend && store.owner.email) {
      const subject = isApproved
        ? `✅ Tu tienda "${store.name}" fue verificada en Mission Vende`
        : `⚠️ Revisión requerida en la verificación de "${store.name}"`;

      const html = isApproved
        ? `
          <div style="font-family: Arial, sans-serif; color: #0f172a; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #1a237e;">¡Tu comercio ya está verificado!</h2>
            <p>Hola ${store.owner.name || store.name},</p>
            <p>Nuestro equipo de cumplimiento validó la documentación de <strong>${store.name}</strong>.</p>
            <p>Ya contás con la insignia de comercio verificado y operación habilitada dentro del Fideicomiso Mission Vende.</p>
          </div>
        `
        : `
          <div style="font-family: Arial, sans-serif; color: #0f172a; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #d50000;">Observación en tu verificación comercial</h2>
            <p>Hola ${store.owner.name || store.name},</p>
            <p>No pudimos aprobar la validación de <strong>${store.name}</strong> por el siguiente motivo:</p>
            <div style="background: #fef2f2; border-left: 4px solid #d50000; padding: 12px 16px; margin: 16px 0;">
              ${reason}
            </div>
            <p>Corregí los datos o la captura del documento desde tu panel y volvé a solicitar la verificación.</p>
          </div>
        `;

      resend.emails
        .send({
          from: 'Mission Vende Cumplimiento <onboarding@resend.dev>',
          to: store.owner.email,
          subject,
          html,
        })
        .catch((err) => console.error('Error enviando correo de auditoría KYC:', err));
    }

    res.json({
      message: isApproved
        ? 'Comercio verificado exitosamente.'
        : 'Solicitud rechazada y notificación enviada al titular.',
      store: updatedStore,
      audit: {
        operatorId,
        decision,
        reason: reason || null,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('❌ [AdminController]: Error en reviewStoreKyc:', error);
    res.status(500).json({ error: 'Error interno al procesar la auditoría KYC.' });
  }
};

// ============================================================================
// TASK 59.2: MEDIADOR FIDUCIARIO (ESCROW) Y CONFIRMACIÓN LOGÍSTICA ASISTIDA
// ============================================================================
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
    console.error('❌ [AdminController]: Error en getEscrowOperations:', error);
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
    console.error('❌ [AdminController]: Error en executeAdminEscrowAction:', error);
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
    console.error('❌ [AdminController]: Error en confirmAssistedShipmentDelivery:', error);
    res.status(500).json({ error: 'Error interno al confirmar la entrega asistida.' });
  }
};

// ============================================================================
// TASK 59.3: TABLERO DE INTELIGENCIA TERRITORIAL Y ANALÍTICA INTEGRADA
// ============================================================================
export const getIntelligenceDashboard = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const windowQuery = String(req.query.windowType || 'DAILY').toUpperCase();
    const categoryQuery = String(req.query.category || 'ALL').toUpperCase();
    const zoneQuery = String(req.query.zone || '').trim();

    const windowType =
      windowQuery === 'WEEKLY' ? AnalyticsWindow.WEEKLY : AnalyticsWindow.DAILY;

    const validCategories = Object.values(IvitCategory);
    const categoryFilter = validCategories.includes(categoryQuery as IvitCategory)
      ? (categoryQuery as IvitCategory)
      : undefined;

    const [
      ivitSnapshots,
      nlpNeeds,
      liquiditySnapshots,
      topSocialEdges,
      addressTypesGrouped,
      totalSocialEdges,
    ] = await Promise.all([
      prisma.ivitSnapshot.findMany({
        where: {
          windowType,
          ...(categoryFilter ? { category: categoryFilter } : {}),
          ...(zoneQuery ? { zone: { contains: zoneQuery, mode: 'insensitive' } } : {}),
        },
        orderBy: [{ windowStart: 'desc' }, { ivitScore: 'desc' }],
        take: 40,
      }),
      prisma.needListing.findMany({
        where: {
          sentimentLabel: { not: null },
        },
        orderBy: [{ urgencyScore: 'desc' }, { createdAt: 'desc' }],
        take: 25,
        select: {
          id: true,
          title: true,
          status: true,
          estimatedBudget: true,
          sentimentLabel: true,
          urgencyScore: true,
          detectedTopics: true,
          nlpAnalyzedAt: true,
          createdAt: true,
          user: {
            select: {
              addresses: {
                select: { city: true, reference: true },
                take: 1,
                orderBy: { createdAt: 'desc' },
              },
            },
          },
        },
      }),
      prisma.stateLiquiditySnapshot.findMany({
        orderBy: [{ windowStart: 'desc' }, { variationVsBaseline: 'desc' }],
        take: 25,
      }),
      prisma.socialEdge.findMany({
        orderBy: [{ weight: 'desc' }, { lastInteractionAt: 'desc' }],
        take: 15,
        select: {
          id: true,
          sourceUserId: true,
          targetUserId: true,
          weight: true,
          lastInteractionAt: true,
        },
      }),
      prisma.address.groupBy({
        by: ['inferredType'],
        _count: { id: true },
      }),
      prisma.socialEdge.count(),
    ]);

    const addressDistribution = {
      HOME_ADDRESS: 0,
      WORK_ADDRESS: 0,
      OTHER: 0,
      UNCLASSIFIED: 0,
    };

    for (const row of addressTypesGrouped) {
      if (row.inferredType === 'HOME_ADDRESS') addressDistribution.HOME_ADDRESS = row._count.id;
      else if (row.inferredType === 'WORK_ADDRESS') addressDistribution.WORK_ADDRESS = row._count.id;
      else if (row.inferredType === 'OTHER') addressDistribution.OTHER = row._count.id;
      else addressDistribution.UNCLASSIFIED = row._count.id;
    }

    const anonymizedEdges = topSocialEdges.map((edge) => ({
      id: edge.id,
      sourceNode: `USR-${edge.sourceUserId.slice(-6).toUpperCase()}`,
      targetNode: `USR-${edge.targetUserId.slice(-6).toUpperCase()}`,
      weight: edge.weight,
      lastInteractionAt: edge.lastInteractionAt,
    }));

    const formattedNlpNeeds = nlpNeeds.map((need) => ({
      id: need.id,
      title: need.title,
      status: need.status,
      estimatedBudget: need.estimatedBudget,
      sentimentLabel: need.sentimentLabel,
      urgencyScore: need.urgencyScore,
      detectedTopics: need.detectedTopics,
      zone: need.user.addresses[0]?.reference
        ? `${need.user.addresses[0].city} — ${need.user.addresses[0].reference}`
        : need.user.addresses[0]?.city || 'Posadas',
      nlpAnalyzedAt: need.nlpAnalyzedAt,
      createdAt: need.createdAt,
    }));

    const formattedLiquidity = liquiditySnapshots.map((item) => ({
      ...item,
      totalVolume: Number(item.totalVolume),
      avgTicket: Number(item.avgTicket),
    }));

    res.json({
      posthogDashboardUrl: process.env.POSTHOG_DASHBOARD_URL || 'https://us.posthog.com',
      ivit: {
        windowType,
        records: ivitSnapshots,
      },
      reverseMarketNlp: {
        records: formattedNlpNeeds,
      },
      stateLiquidity: {
        records: formattedLiquidity,
      },
      socialGraph: {
        totalEdges: totalSocialEdges,
        topEdges: anonymizedEdges,
      },
      spatialAddresses: addressDistribution,
    });
  } catch (error) {
    console.error('❌ [AdminController]: Error en getIntelligenceDashboard:', error);
    res.status(500).json({ error: 'Error interno al consolidar el tablero de inteligencia.' });
  }
};