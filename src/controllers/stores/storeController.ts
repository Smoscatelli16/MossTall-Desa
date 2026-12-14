// src/controllers/stores/storeController.ts
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { PRE_KYC_MAX_LISTINGS } from './productController';

const EXACT_22_DIGITS = /^\d{22}$/;
const ALIAS_REGEX = /^[a-zA-Z0-9.-]{6,20}$/;
const CURRENT_STORE_TERMS_VERSION = '1.0';

const extractOptionalViewerId = (req: Request): string | null => {
  const authHeader = req.headers.authorization;
  const secret = process.env.JWT_SECRET;
  if (!authHeader || !authHeader.startsWith('Bearer ') || !secret) return null;
  try {
    const token = authHeader.slice(7).trim();
    const decoded = jwt.verify(token, secret) as { userId?: string };
    return typeof decoded?.userId === 'string' ? decoded.userId : null;
  } catch {
    return null;
  }
};

const slugifyStoreName = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const maskDigits = (val?: string | null): string | null => {
  if (!val) return null;
  const digits = val.replace(/\D/g, '');
  if (digits.length < 4) return '••••';
  return `•••• •••• •••• •••• ${digits.slice(-4)}`;
};

const cleanHttpUrl = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^https?:\/\/.+/i.test(trimmed) ? trimmed : null;
};

const cleanKycStorageReference = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return null;
  if (/^https?:\/\/.+/i.test(trimmed)) return trimmed;
  if (/^[a-zA-Z0-9_./-]+$/.test(trimmed) && !trimmed.includes('..')) {
    return trimmed.replace(/^\/+/, '');
  }
  return null;
};

const extractClientIp = (req: Request): string | null => {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || null;
};

const sanitizeStorePublic = <T extends Record<string, any>>(store: T) => {
  const {
    mpAccessToken,
    mpRefreshToken,
    mpCollectorId,
    mpTokenExpiresAt,
    cbu,
    cvu,
    alias,
    kycDniFrontUrl,
    kycDniBackUrl,
    kycSelfieUrl,
    kycFallbackReason,
    kycSubmittedAt,
    acceptedIp,
    ...safeStore
  } = store;

  return {
    ...safeStore,
    hasBankAccount: Boolean(cbu || cvu || alias),
    isMpConnected: Boolean(mpCollectorId && mpAccessToken),
  };
};

const sanitizeStoreOwner = <T extends Record<string, any>>(store: T) => {
  const {
    mpAccessToken,
    mpRefreshToken,
    kycDniFrontUrl,
    kycDniBackUrl,
    kycSelfieUrl,
    acceptedIp,
    ...safeStore
  } = store;

  const hasSubmittedKycDocs = Boolean(kycDniFrontUrl && kycSelfieUrl);
  const kycStatus: 'VERIFIED' | 'OBSERVED' | 'PENDING_REVIEW' | 'DRAFT_PREPARING' =
    store.isMerchantVerified
      ? 'VERIFIED'
      : store.kycFallbackReason && hasSubmittedKycDocs
        ? 'OBSERVED'
        : hasSubmittedKycDocs
          ? 'PENDING_REVIEW'
          : 'DRAFT_PREPARING';

  return {
    ...safeStore,
    maskedCbuOrCvu: maskDigits(store.cbu || store.cvu),
    hasBankAccount: Boolean(store.cbu || store.cvu || store.alias),
    hasKycDocuments: hasSubmittedKycDocs,
    kycStatus,
    preKycMaxListings: PRE_KYC_MAX_LISTINGS,
    isMpConnected: Boolean(store.mpCollectorId && mpAccessToken),
  };
};

const splitCbuOrCvu = (raw?: string | null): { cbu: string | null; cvu: string | null } => {
  if (!raw) return { cbu: null, cvu: null };
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return { cbu: null, cvu: null };
  if (digits.startsWith('000')) {
    return { cbu: null, cvu: digits };
  }
  return { cbu: digits, cvu: null };
};

export const getStores = async (_req: Request, res: Response) => {
  try {
    // TASK 65B.2: Solo exponer tiendas verificadas KYC en listados públicos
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
        include: {
          _count: {
            select: { products: true },
          },
        },
      }),
      prisma.transaction.count({
        where: { sellerId: userId, state: 'DISPUTED' },
      }),
    ]);

    const hasVerifiedStore = stores.some((s) => s.isMerchantVerified);
    const canInheritIdentityForNewStore = hasVerifiedStore && openDisputesCount === 0;

    res.json(
      stores.map((store) => ({
        ...sanitizeStoreOwner(store),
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
      address: {
        select: {
          city: true,
          province: true,
        },
      },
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
        where: {
          status: 'DISPONIBLE',
          stock: { gt: 0 },
        },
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
        OR: [
          { id: rawIdentifier },
          { name: { equals: rawIdentifier, mode: 'insensitive' } },
        ],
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

    // TASK 65B.2: Ocultar a terceros tiendas no verificadas; permitir vista previa privada al titular
    if (!store.isMerchantVerified && !isOwner) {
      return res.status(404).json({
        error: 'Tienda no encontrada o pendiente de verificación comercial.',
      });
    }

    if (isOwner && !store.isMerchantVerified) {
      res.setHeader('Cache-Control', 'no-store');
    }

    const storeSalesCount = await prisma.transaction.count({
      where: {
        sellerId: store.ownerId,
        state: 'FUNDS_RELEASED',
      },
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

    let finalCbu: string | null = cbu ? String(cbu).replace(/\D/g, '') : null;
    let finalCvu: string | null = cvu ? String(cvu).replace(/\D/g, '') : null;
    let finalAlias: string | null = alias ? String(alias).trim() : null;

    if (bankAccountId) {
      const savedAccount = await prisma.bankAccount.findFirst({
        where: { id: String(bankAccountId), userId },
      });

      if (!savedAccount) {
        return res.status(403).json({
          error: 'La cuenta de cobro seleccionada no existe o no pertenece a tu usuario.',
        });
      }

      const split = splitCbuOrCvu(savedAccount.cbuOrCvu);
      finalCbu = split.cbu;
      finalCvu = split.cvu;
      finalAlias = savedAccount.alias || null;
    } else {
      if (finalCbu && !EXACT_22_DIGITS.test(finalCbu)) {
        return res.status(400).json({ error: 'El CBU debe tener exactamente 22 dígitos.' });
      }
      if (finalCvu && !EXACT_22_DIGITS.test(finalCvu)) {
        return res.status(400).json({ error: 'El CVU debe tener exactamente 22 dígitos.' });
      }
      if (finalAlias && !ALIAS_REGEX.test(finalAlias)) {
        return res.status(400).json({
          error: 'El Alias debe tener entre 6 y 20 caracteres alfanuméricos, puntos o guiones.',
        });
      }
    }

    // TASK 65B.3: Cada tienda debe registrar sus propios datos comerciales y cuenta de cobro
    if (!finalCbu && !finalCvu && !finalAlias) {
      return res.status(400).json({
        error: 'Debes configurar un medio o cuenta de cobro propia (CBU, CVU o Alias) para esta tienda.',
      });
    }

    const [user, priorVerifiedStore, openDisputesCount] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, dni: true, termsAccepted: true },
      }),
      prisma.store.findFirst({
        where: {
          ownerId: userId,
          isMerchantVerified: true,
        },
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
        where: {
          sellerId: userId,
          state: 'DISPUTED',
        },
      }),
    ]);

    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });

    const cleanDni = dni ? String(dni).replace(/\D/g, '') : null;
    if (cleanDni && (cleanDni.length < 7 || cleanDni.length > 8)) {
      return res.status(400).json({ error: 'El DNI debe tener entre 7 y 8 dígitos numéricos.' });
    }

    const validTypes = ['PRODUCT_STORE', 'SERVICE_PROFESSIONAL', 'DIGITAL_CREATOR'];
    const storeType = validTypes.includes(type) ? type : 'PRODUCT_STORE';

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

    // TASK 65B.3: Herencia de identidad personal solo si tiene tienda verificada previa,
    // DNI acreditado y cero disputas abiertas; nunca mediante flags de cliente.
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

    const cleanedLogoUrl = cleanHttpUrl(logoUrl);
    const now = new Date();
    const clientIp = extractClientIp(req);
    const effectiveTermsAccepted = termsAccepted === false ? false : true;
    const effectiveTermsVersion =
      typeof termsVersion === 'string' && termsVersion.trim()
        ? termsVersion.trim().slice(0, 20)
        : CURRENT_STORE_TERMS_VERSION;

    const result = await prisma.$transaction(async (tx) => {
      if (!user.dni && cleanDni) {
        await tx.user.update({
          where: { id: userId },
          data: { dni: cleanDni },
        });
      }

      if (!bankAccountId && saveToWallet) {
        const existingCount = await tx.bankAccount.count({ where: { userId } });
        await tx.bankAccount.create({
          data: {
            userId,
            label:
              bankAccountLabel && String(bankAccountLabel).trim()
                ? String(bankAccountLabel).trim().slice(0, 80)
                : `Cuenta ${cleanName}`,
            bankOrWallet: bankOrWallet ? String(bankOrWallet).trim().slice(0, 80) : null,
            cbuOrCvu: finalCbu || finalCvu || null,
            alias: finalAlias,
            holderName:
              holderName && String(holderName).trim()
                ? String(holderName).trim().slice(0, 100)
                : user.name || 'Titular',
            cuitOrDni: cuitOrDni
              ? String(cuitOrDni).replace(/\D/g, '').slice(0, 15)
              : user.dni || cleanDni,
            isDefault: existingCount === 0,
          },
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
          cbu: finalCbu,
          cvu: finalCvu,
          alias: finalAlias,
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
    });

    return res.status(201).json({
      ...sanitizeStoreOwner(result),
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

    let updateType = store.type;
    if (type) {
      const validTypes = ['PRODUCT_STORE', 'SERVICE_PROFESSIONAL', 'DIGITAL_CREATOR'];
      if (validTypes.includes(type)) updateType = type as any;
    }

    let nextCbu = cbu !== undefined ? (cbu ? String(cbu).replace(/\D/g, '') : null) : store.cbu;
    let nextCvu = cvu !== undefined ? (cvu ? String(cvu).replace(/\D/g, '') : null) : store.cvu;
    let nextAlias = alias !== undefined ? (alias ? String(alias).trim() : null) : store.alias;

    if (bankAccountId) {
      const savedAccount = await prisma.bankAccount.findFirst({
        where: { id: String(bankAccountId), userId },
      });
      if (!savedAccount) {
        return res.status(403).json({
          error: 'La cuenta de cobro seleccionada no existe o no pertenece a tu usuario.',
        });
      }
      const split = splitCbuOrCvu(savedAccount.cbuOrCvu);
      nextCbu = split.cbu;
      nextCvu = split.cvu;
      nextAlias = savedAccount.alias || null;
    } else {
      if (nextCbu && !EXACT_22_DIGITS.test(nextCbu)) {
        return res.status(400).json({ error: 'El CBU debe tener exactamente 22 dígitos.' });
      }
      if (nextCvu && !EXACT_22_DIGITS.test(nextCvu)) {
        return res.status(400).json({ error: 'El CVU debe tener exactamente 22 dígitos.' });
      }
      if (nextAlias && !ALIAS_REGEX.test(nextAlias)) {
        return res.status(400).json({
          error: 'El Alias debe tener entre 6 y 20 caracteres alfanuméricos, puntos o guiones.',
        });
      }
    }

    const cleanDni = dni ? String(dni).replace(/\D/g, '') : null;
    if (cleanDni && (cleanDni.length < 7 || cleanDni.length > 8)) {
      return res.status(400).json({ error: 'El DNI debe tener entre 7 y 8 dígitos numéricos.' });
    }

    const validFrontRef =
      kycDniFrontUrl !== undefined ? cleanKycStorageReference(kycDniFrontUrl) : store.kycDniFrontUrl;
    const validBackRef =
      kycDniBackUrl !== undefined ? cleanKycStorageReference(kycDniBackUrl) : store.kycDniBackUrl;
    const validSelfieRef =
      kycSelfieUrl !== undefined ? cleanKycStorageReference(kycSelfieUrl) : store.kycSelfieUrl;

    const isSubmittingNewKyc = Boolean(
      (kycDniFrontUrl !== undefined || kycSelfieUrl !== undefined) &&
        validFrontRef &&
        validSelfieRef
    );

    const updatedStore = await prisma.$transaction(async (tx) => {
      if (user && !user.dni && cleanDni) {
        await tx.user.update({
          where: { id: userId },
          data: { dni: cleanDni },
        });
      }

      if (!bankAccountId && saveToWallet && (nextCbu || nextCvu || nextAlias)) {
        const existingCount = await tx.bankAccount.count({ where: { userId } });
        await tx.bankAccount.create({
          data: {
            userId,
            label:
              bankAccountLabel && String(bankAccountLabel).trim()
                ? String(bankAccountLabel).trim().slice(0, 80)
                : `Cuenta ${name || store.name}`,
            bankOrWallet: bankOrWallet ? String(bankOrWallet).trim().slice(0, 80) : null,
            cbuOrCvu: nextCbu || nextCvu || null,
            alias: nextAlias,
            holderName:
              holderName && String(holderName).trim()
                ? String(holderName).trim().slice(0, 100)
                : 'Titular',
            cuitOrDni: cuitOrDni ? String(cuitOrDni).replace(/\D/g, '').slice(0, 15) : null,
            isDefault: existingCount === 0,
          },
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
          logoUrl: logoUrl !== undefined ? cleanHttpUrl(logoUrl) : store.logoUrl,
          type: updateType,
          cbu: nextCbu,
          cvu: nextCvu,
          alias: nextAlias,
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
    });

    return res.json(sanitizeStoreOwner(updatedStore));
  } catch (error) {
    console.error('Error al actualizar tienda:', error);
    return res.status(500).json({ error: 'Error interno al actualizar la tienda.' });
  }
};