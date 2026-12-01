// src/controllers/admin/adminKycController.ts
import { Response } from 'express';
import { NeedSentimentLabel, Prisma, ShipmentStatus, TransactionState } from '@prisma/client';
import { Resend } from 'resend';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

const maskAccount = (value?: string | null): string | null => {
  if (!value) return null;
  const clean = value.trim();
  if (clean.length <= 4) return '****';
  return `•••• ${clean.slice(-4)}`;
};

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
    console.error('❌ [AdminKycController]: Error en getAdminOverview:', error);
    res.status(500).json({ error: 'Error interno al cargar el resumen operativo.' });
  }
};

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
    console.error('❌ [AdminKycController]: Error en getKycQueue:', error);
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

    const updatedStore = await prisma.$transaction(async (tx) => {
      const primary = await tx.store.update({
        where: { id: storeId },
        data: {
          isMerchantVerified: isApproved,
          ...(isApproved ? { kycFallbackReason: null } : {}),
        },
        select: {
          id: true,
          name: true,
          isMerchantVerified: true,
          updatedAt: true,
        },
      });

      if (isApproved) {
        await tx.store.updateMany({
          where: {
            ownerId: store.ownerId,
            isMerchantVerified: false,
          },
          data: {
            isMerchantVerified: true,
            kycFallbackReason: null,
          },
        });
      }

      return primary;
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
    console.error('❌ [AdminKycController]: Error en reviewStoreKyc:', error);
    res.status(500).json({ error: 'Error interno al procesar la auditoría KYC.' });
  }
};