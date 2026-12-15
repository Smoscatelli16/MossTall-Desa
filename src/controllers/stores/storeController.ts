// src/controllers/stores/storeController.ts
import { Request, Response } from 'express';
import { Prisma, Store, StoreType } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { PRE_KYC_MAX_LISTINGS } from './productController';
import { scheduleOrphanStorageCleanup } from '../../services/storageCleanupService';
import { getStoreLeadsAnalytics30d } from '../../services/subscriptionEntitlementService';
import {
  CURRENT_STORE_TERMS_VERSION,
  cleanHttpUrl,
  cleanKycStorageReference,
  extractClientIp,
  extractOptionalViewerId,
  persistBankAccountInWalletTx,
  resolveStoreBankCredentials,
  sanitizeStoreOwner,
  sanitizeStorePublic,
  slugifyStoreName,
} from '../../services/storeHelper';

const VALID_STORE_TYPES: StoreType[] = [
  'PRODUCT_STORE',
  'SERVICE_PROFESSIONAL',
  'DIGITAL_CREATOR',
];

// TASK 69.1: Feed liviano para sitemap.xml (exclusivamente tiendas verificadas y publicaciones activas)
export const getSeoSitemapFeed = async (_req: Request, res: Response) => {
  try {
    const [stores, products] = await Promise.all([
      prisma.store.findMany({
        where: { isMerchantVerified: true },
        take: 500,
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          name: true,
          updatedAt: true,
        },
      }),
      prisma.product.findMany({
        where: {
          status: 'DISPONIBLE',
          stock: { gt: 0 },
          store: { isMerchantVerified: true },
        },
        take: 2000,
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          updatedAt: true,
        },
      }),
    ]);

    res.setHeader('Cache-Control', 'public, max-age=1800, stale-while-revalidate=3600');
    return res.status(200).json({
      generatedAt: new Date().toISOString(),
      stores: stores.map((s) => ({
        id: s.id,
        slug: slugifyStoreName(s.name) || s.id,
        updatedAt: s.updatedAt,
      })),
      products,
    });
  } catch (error) {
    console.error('❌ [StoreController]: Error generando feed SEO sitemap:', error);
    return res.status(500).json({ error: 'Error interno al generar índice SEO.' });
  }
};

// TASK 69.3: Resumen real de clics/leads de WhatsApp (LeadEvent) en 30 días (anti-IDOR)
export const getStoreLeadsSummary = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const storeId = String(req.params.id || '').trim();
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });
    if (!storeId) return res.status(400).json({ error: 'Identificador de tienda inválido.' });

    const outcome = await getStoreLeadsAnalytics30d(storeId, userId);
    if (!outcome.ok) {
      return res.status(outcome.status).json({ error: outcome.error });
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(outcome.data);
  } catch (error) {
    console.error('❌ [StoreController]: Error en getStoreLeadsSummary:', error);
    return res.status(500).json({ error: 'Error interno al consultar métricas de leads.' });
  }
};

export const getStores = async (_req: Request, res: Response) => {
  try {
    const stores = await prisma.store.findMany({
      where: { isMerchantVerified: true },
      take: 100,
      include: { owner: { select: { id: true, name: true, avatarUrl: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json(stores.map(sanitizeStorePublic));
  } catch (error) {
    console.error('Error al obtener tiendas:', error);
    res.status(500).json({ error: 'Error interno al cargar tiendas.' });
  }
};

export const getMyStores = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const [stores, openDisputesCount] = await Promise.all([
      prisma.store.findMany({
        where: { ownerId: userId },
        take: 30,
        orderBy: { createdAt: 'desc' },
        include: { _count: { select: { products: true } } },
      }),
      prisma.transaction.count({
        where: { sellerId: userId, state: 'DISPUTED' },
      }),
    ]);

    const hasVerifiedStore = stores.some((s) => s.isMerchantVerified);
    const canInheritIdentityForNewStore = hasVerifiedStore && openDisputesCount === 0;

    res.json(
      stores.map((store) => ({
        ...sanitizeStoreOwner(store, PRE_KYC_MAX_LISTINGS),
        productsCount: store._count.products,
        canInheritIdentityForNewStore,
      }))
    );
  } catch (error) {
    console.error('Error al obtener mis tiendas:', error);
    res.status(500).json({ error: 'Error interno al cargar tus tiendas.' });
  }
};

export const getStoreById = async (req: Request, res: Response) => {
  try {
    const rawIdentifier = decodeURIComponent(String(req.params.id || '')).trim();
    if (!rawIdentifier) {
      return res.status(400).json({ error: 'Identificador de tienda inválido.' });
    }

    const viewerId = extractOptionalViewerId(req);

    const storeInclude = {
      address: { select: { city: true, province: true } },
      owner: {
        select: {
          id: true,
          name: true,
          avatarUrl: true,
          ratingAverage: true,
          totalReviews: true,
          createdAt: true,
          professionalProfile: true,
          reviewsReceived: {
            take: 10,
            orderBy: { createdAt: 'desc' as const },
            select: {
              id: true,
              rating: true,
              comment: true,
              createdAt: true,
              reviewer: { select: { name: true, avatarUrl: true } },
            },
          },
        },
      },
      products: {
        where: { status: 'DISPONIBLE', stock: { gt: 0 } },
        take: 60,
        orderBy: { createdAt: 'desc' as const },
        include: {
          category: { select: { id: true, name: true, slug: true } },
          store: {
            select: {
              id: true,
              name: true,
              logoUrl: true,
              type: true,
              ownerId: true,
              isMerchantVerified: true,
            },
          },
        },
      },
    };

    let store = await prisma.store.findFirst({
      where: {
        OR: [{ id: rawIdentifier }, { name: { equals: rawIdentifier, mode: 'insensitive' } }],
      },
      include: storeInclude,
    });

    if (!store) {
      const normalizedTarget = slugifyStoreName(rawIdentifier);
      if (normalizedTarget) {
        const candidates = await prisma.store.findMany({
          take: 500,
          select: { id: true, name: true },
        });
        const matched = candidates.find((c) => slugifyStoreName(c.name) === normalizedTarget);
        if (matched) {
          store = await prisma.store.findUnique({
            where: { id: matched.id },
            include: storeInclude,
          });
        }
      }
    }

    if (!store) {
      return res.status(404).json({ error: 'Tienda o perfil no encontrado.' });
    }

    const isOwner = Boolean(viewerId && store.ownerId === viewerId);

    if (!store.isMerchantVerified && !isOwner) {
      return res.status(404).json({
        error: 'Tienda no encontrada o pendiente de verificación comercial.',
      });
    }

    if (isOwner && !store.isMerchantVerified) {
      res.setHeader('Cache-Control', 'no-store');
    }

    const storeSalesCount = await prisma.transaction.count({
      where: { sellerId: store.ownerId, state: 'FUNDS_RELEASED' },
    });

    const effectiveRatingAverage =
      Number(store.ratingAverage) > 0
        ? Number(store.ratingAverage)
        : Number(store.owner.ratingAverage || 0);

    const effectiveTotalReviews =
      store.totalReviews > 0 ? store.totalReviews : store.owner.totalReviews || 0;

    const effectiveTotalSales = Math.max(store.totalSales || 0, storeSalesCount);

    return res.status(200).json({
      ...sanitizeStorePublic(store),
      isOwnerPreview: isOwner && !store.isMerchantVerified,
      effectiveRatingAverage,
      effectiveTotalReviews,
      effectiveTotalSales,
    });
  } catch (error) {
    console.error('Error al obtener la tienda:', error);
    return res.status(500).json({ error: 'Error interno al cargar la tienda.' });
  }
};

export const createStore = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const {
      name,
      description,
      logoUrl,
      type,
      cbu,
      cvu,
      alias,
      dni,
      bankAccountId,
      saveToWallet,
      bankAccountLabel,
      bankOrWallet,
      holderName,
      cuitOrDni,
      kycDniFrontUrl,
      kycDniBackUrl,
      kycSelfieUrl,
      kycFallbackReason,
      termsAccepted,
      termsVersion,
    } = req.body;

    const cleanName = typeof name === 'string' ? name.trim().slice(0, 120) : '';
    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({ error: 'El nombre de la tienda es obligatorio.' });
    }

    const bankCreds = await resolveStoreBankCredentials({
      userId,
      bankAccountId,
      cbu,
      cvu,
      alias,
    });
    if (!bankCreds.ok) {
      return res.status(bankCreds.status).json({ error: bankCreds.error });
    }

    if (!bankCreds.cbu && !bankCreds.cvu && !bankCreds.alias) {
      return res.status(400).json({
        error:
          'Debes configurar un medio o cuenta de cobro propia (CBU, CVU o Alias) para esta tienda.',
      });
    }

    const [user, priorVerifiedStore, openDisputesCount] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, dni: true, termsAccepted: true },
      }),
      prisma.store.findFirst({
        where: { ownerId: userId, isMerchantVerified: true },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          kycDniFrontUrl: true,
          kycDniBackUrl: true,
          kycSelfieUrl: true,
          kycSubmittedAt: true,
        },
      }),
      prisma.transaction.count({
        where: { sellerId: userId, state: 'DISPUTED' },
      }),
    ]);

    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });

    const cleanDni = dni ? String(dni).replace(/\D/g, '') : null;
    if (cleanDni && (cleanDni.length < 7 || cleanDni.length > 8)) {
      return res.status(400).json({ error: 'El DNI debe tener entre 7 y 8 dígitos numéricos.' });
    }

    const storeType: StoreType = VALID_STORE_TYPES.includes(type as StoreType)
      ? (type as StoreType)
      : 'PRODUCT_STORE';

    if (storeType === 'SERVICE_PROFESSIONAL') {
      const profProfile = await prisma.professionalProfile.findUnique({
        where: { userId },
        select: { certifications: true, education: true },
      });

      if (!profProfile || (!profProfile.certifications.length && !profProfile.education)) {
        return res.status(403).json({
          error:
            'Requisito profesional incompleto. Debes configurar tu formación o matrícula en tu Perfil Profesional antes de abrir una tienda de servicios.',
        });
      }
    }

    const validFrontRef = cleanKycStorageReference(kycDniFrontUrl);
    const validBackRef = cleanKycStorageReference(kycDniBackUrl);
    const validSelfieRef = cleanKycStorageReference(kycSelfieUrl);

    const hasNewKycBundle = Boolean(validFrontRef && validSelfieRef);
    const hasVerifiedIdentityOnAccount = Boolean(user.dni || cleanDni);

    const canInheritVerification = Boolean(
      priorVerifiedStore &&
        hasVerifiedIdentityOnAccount &&
        openDisputesCount === 0 &&
        !hasNewKycBundle
    );

    const finalFrontUrl = validFrontRef || priorVerifiedStore?.kycDniFrontUrl || null;
    const finalBackUrl = validBackRef || priorVerifiedStore?.kycDniBackUrl || null;
    const finalSelfieUrl = validSelfieRef || priorVerifiedStore?.kycSelfieUrl || null;

    const finalFallbackReason = canInheritVerification
      ? null
      : hasNewKycBundle
        ? typeof kycFallbackReason === 'string' && kycFallbackReason.trim()
          ? kycFallbackReason.trim().slice(0, 240)
          : null
        : 'En preparación: cargá tu DNI y selfie para habilitar la visibilidad pública.';

    const finalSubmittedAt = hasNewKycBundle
      ? new Date()
      : priorVerifiedStore?.kycSubmittedAt || null;

    const cleanedLogoUrl: string | null = cleanHttpUrl(logoUrl);
    const now = new Date();
    const clientIp = extractClientIp(req);
    const effectiveTermsAccepted = termsAccepted === false ? false : true;
    const effectiveTermsVersion =
      typeof termsVersion === 'string' && termsVersion.trim()
        ? termsVersion.trim().slice(0, 20)
        : CURRENT_STORE_TERMS_VERSION;

    const result: Store = await prisma.$transaction(
      async (tx: Prisma.TransactionClient): Promise<Store> => {
        if (!user.dni && cleanDni) {
          await tx.user.update({ where: { id: userId }, data: { dni: cleanDni } });
        }

        if (!bankAccountId && saveToWallet) {
          await persistBankAccountInWalletTx(tx, {
            userId,
            storeName: cleanName,
            bankAccountLabel,
            bankOrWallet,
            cbu: bankCreds.cbu,
            cvu: bankCreds.cvu,
            alias: bankCreds.alias,
            holderName,
            defaultHolderName: user.name,
            cuitOrDni,
            fallbackDni: user.dni || cleanDni,
          });
        }

        const createdStore = await tx.store.create({
          data: {
            name: cleanName,
            description:
              typeof description === 'string' && description.trim()
                ? description.trim().slice(0, 2000)
                : null,
            logoUrl: cleanedLogoUrl,
            type: storeType,
            cbu: bankCreds.cbu,
            cvu: bankCreds.cvu,
            alias: bankCreds.alias,
            ownerId: userId,
            isMerchantVerified: canInheritVerification,
            kycDniFrontUrl: finalFrontUrl,
            kycDniBackUrl: finalBackUrl,
            kycSelfieUrl: finalSelfieUrl,
            kycFallbackReason: finalFallbackReason,
            kycSubmittedAt: finalSubmittedAt,
            termsAccepted: effectiveTermsAccepted,
            termsAcceptedAt: effectiveTermsAccepted ? now : null,
            termsVersion: effectiveTermsVersion,
            acceptedIp: clientIp,
          },
        });

        if (canInheritVerification && priorVerifiedStore) {
          await tx.kycAuditLog.create({
            data: {
              storeId: createdStore.id,
              adminId: 'SYSTEM_KYC_INHERITANCE',
              action: 'INHERITED_VERIFICATION',
              reason: `Identidad verificada heredada de tienda activa previa (${priorVerifiedStore.id}).`,
              ipAddress: clientIp,
            },
          });
        }

        return createdStore;
      }
    );

    return res.status(201).json({
      ...sanitizeStoreOwner(result, PRE_KYC_MAX_LISTINGS),
      inheritedIdentity: canInheritVerification,
      kycReviewStatus: result.isMerchantVerified
        ? 'VERIFIED'
        : hasNewKycBundle
          ? 'PENDING_MANUAL_REVIEW'
          : 'DRAFT_PREPARING',
    });
  } catch (error: any) {
    if (error?.code === 'P2002' && error?.meta?.target?.includes('dni')) {
      return res
        .status(409)
        .json({ error: 'El DNI/CUIT ingresado ya se encuentra vinculado a otro perfil comercial.' });
    }
    console.error('Error al crear tienda:', error);
    return res.status(500).json({ error: 'Error interno al crear la tienda.' });
  }
};

export const updateStore = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const {
      name,
      description,
      logoUrl,
      type,
      cbu,
      cvu,
      alias,
      dni,
      bankAccountId,
      saveToWallet,
      bankAccountLabel,
      bankOrWallet,
      holderName,
      cuitOrDni,
      kycDniFrontUrl,
      kycDniBackUrl,
      kycSelfieUrl,
    } = req.body;

    const [store, user] = await Promise.all([
      prisma.store.findUnique({ where: { id } }),
      prisma.user.findUnique({ where: { id: userId }, select: { id: true, dni: true } }),
    ]);

    if (!store) return res.status(404).json({ error: 'Tienda no encontrada.' });
    if (store.ownerId !== userId) {
      return res.status(403).json({ error: 'No tienes permiso para editar esta tienda.' });
    }

    let updateType: StoreType = store.type;
    if (type && VALID_STORE_TYPES.includes(type as StoreType)) {
      updateType = type as StoreType;
    }

    const bankCreds = await resolveStoreBankCredentials({
      userId,
      bankAccountId,
      cbu,
      cvu,
      alias,
      fallback: { cbu: store.cbu, cvu: store.cvu, alias: store.alias },
    });
    if (!bankCreds.ok) {
      return res.status(bankCreds.status).json({ error: bankCreds.error });
    }

    const cleanDni = dni ? String(dni).replace(/\D/g, '') : null;
    if (cleanDni && (cleanDni.length < 7 || cleanDni.length > 8)) {
      return res.status(400).json({ error: 'El DNI debe tener entre 7 y 8 dígitos numéricos.' });
    }

    const validFrontRef: string | null =
      kycDniFrontUrl !== undefined ? cleanKycStorageReference(kycDniFrontUrl) : store.kycDniFrontUrl;
    const validBackRef: string | null =
      kycDniBackUrl !== undefined ? cleanKycStorageReference(kycDniBackUrl) : store.kycDniBackUrl;
    const validSelfieRef: string | null =
      kycSelfieUrl !== undefined ? cleanKycStorageReference(kycSelfieUrl) : store.kycSelfieUrl;

    const isSubmittingNewKyc = Boolean(
      (kycDniFrontUrl !== undefined || kycSelfieUrl !== undefined) &&
        validFrontRef &&
        validSelfieRef
    );

    const nextLogoUrl: string | null =
      logoUrl !== undefined ? cleanHttpUrl(logoUrl) : store.logoUrl;

    const updatedStore: Store = await prisma.$transaction(
      async (tx: Prisma.TransactionClient): Promise<Store> => {
        if (user && !user.dni && cleanDni) {
          await tx.user.update({ where: { id: userId }, data: { dni: cleanDni } });
        }

        if (!bankAccountId && saveToWallet && (bankCreds.cbu || bankCreds.cvu || bankCreds.alias)) {
          await persistBankAccountInWalletTx(tx, {
            userId,
            storeName: name ? String(name).trim() : store.name,
            bankAccountLabel,
            bankOrWallet,
            cbu: bankCreds.cbu,
            cvu: bankCreds.cvu,
            alias: bankCreds.alias,
            holderName,
            cuitOrDni,
          });
        }

        return tx.store.update({
          where: { id },
          data: {
            name: name !== undefined ? String(name).trim().slice(0, 120) : store.name,
            description:
              description !== undefined
                ? typeof description === 'string'
                  ? description.trim().slice(0, 2000)
                  : null
                : store.description,
            logoUrl: nextLogoUrl,
            type: updateType,
            cbu: bankCreds.cbu,
            cvu: bankCreds.cvu,
            alias: bankCreds.alias,
            kycDniFrontUrl: validFrontRef,
            kycDniBackUrl: validBackRef,
            kycSelfieUrl: validSelfieRef,
            ...(isSubmittingNewKyc
              ? {
                  kycSubmittedAt: new Date(),
                  kycFallbackReason: null,
                }
              : {}),
          },
        });
      }
    );

    if (logoUrl !== undefined && store.logoUrl && store.logoUrl !== nextLogoUrl) {
      scheduleOrphanStorageCleanup([store.logoUrl]);
    }

    return res.json(sanitizeStoreOwner(updatedStore, PRE_KYC_MAX_LISTINGS));
  } catch (error) {
    console.error('Error al actualizar tienda:', error);
    return res.status(500).json({ error: 'Error interno al actualizar la tienda.' });
  }
};