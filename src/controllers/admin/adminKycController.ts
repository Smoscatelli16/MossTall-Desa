// src/controllers/admin/adminKycController.ts
import { Request, Response } from 'express';
import { NeedSentimentLabel, Prisma, ShipmentStatus, TransactionState } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { createTemporarySignedKycUrl } from '../../services/kycStorageService';

const extractClientIp = (req: Request): string | null => {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || null;
};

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
      take: 80,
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
        hasDniFront: Boolean(store.kycDniFrontUrl),
        hasDniBack: Boolean(store.kycDniBackUrl),
        hasSelfie: Boolean(store.kycSelfieUrl),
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

export const getStoreKycSignedUrls = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const storeId = String(req.params.storeId || '').trim();
    const operatorId = req.userId;

    if (!operatorId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const store = await prisma.store.findUnique({
      where: { id: storeId },
      select: {
        id: true,
        kycDniFrontUrl: true,
        kycDniBackUrl: true,
        kycSelfieUrl: true,
      },
    });

    if (!store) {
      res.status(404).json({ error: 'Comercio no encontrado.' });
      return;
    }

    const TTL_SECONDS = 300;
    const [dniFrontUrl, dniBackUrl, selfieUrl] = await Promise.all([
      createTemporarySignedKycUrl(store.kycDniFrontUrl, TTL_SECONDS),
      createTemporarySignedKycUrl(store.kycDniBackUrl, TTL_SECONDS),
      createTemporarySignedKycUrl(store.kycSelfieUrl, TTL_SECONDS),
      prisma.kycAuditLog.create({
        data: {
          storeId: store.id,
          adminId: operatorId,
          action: 'VIEW_EVIDENCE',
          reason: 'Acceso temporal a evidencia documental KYC (TTL 5 min)',
          ipAddress: extractClientIp(req),
        },
      }),
    ]);

    res.json({
      storeId: store.id,
      expiresInSeconds: TTL_SECONDS,
      expiresAt: new Date(Date.now() + TTL_SECONDS * 1000).toISOString(),
      dniFrontUrl,
      dniBackUrl,
      selfieUrl,
    });
  } catch (error) {
    console.error('❌ [AdminKycController]: Error emitiendo URLs firmadas KYC:', error);
    res.status(500).json({ error: 'Error interno al generar acceso temporal a documentos KYC.' });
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

    if (!operatorId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      res.status(400).json({ error: 'Decisión inválida. Debe ser APPROVE o REJECT.' });
      return;
    }

    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    if (decision === 'REJECT' && cleanReason.length < 5) {
      res.status(400).json({
        error: 'Debes indicar un motivo claro (mínimo 5 caracteres) para rechazar la verificación.',
      });
      return;
    }

    const store = await prisma.store.findUnique({
      where: { id: storeId },
      select: {
        id: true,
        name: true,
        ownerId: true,
      },
    });

    if (!store) {
      res.status(404).json({ error: 'Comercio no encontrado.' });
      return;
    }

    const isApproved = decision === 'APPROVE';
    const clientIp = extractClientIp(req);

    // TASK 65B.4: Se actualiza el estado KYC y la auditoría inmutable sin envío automático de correos
    const updatedStore = await prisma.$transaction(async (tx) => {
      const primary = await tx.store.update({
        where: { id: storeId },
        data: {
          isMerchantVerified: isApproved,
          ...(isApproved ? { kycFallbackReason: null } : { kycFallbackReason: cleanReason }),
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

      await tx.kycAuditLog.create({
        data: {
          storeId: store.id,
          adminId: operatorId,
          action: decision,
          reason: cleanReason || (isApproved ? 'Verificación aprobada' : null),
          ipAddress: clientIp,
        },
      });

      return primary;
    });

    res.json({
      message: isApproved
        ? 'Comercio verificado exitosamente. Su catálogo ya es visible al público.'
        : 'Observación registrada en la tienda. El titular verá el motivo en su panel.',
      store: updatedStore,
      audit: {
        operatorId,
        decision,
        reason: cleanReason || null,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('❌ [AdminKycController]: Error en reviewStoreKyc:', error);
    res.status(500).json({ error: 'Error interno al procesar la auditoría KYC.' });
  }
};