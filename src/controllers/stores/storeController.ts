// src/controllers/stores/storeController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

const EXACT_22_DIGITS = /^\d{22}$/;
const ALIAS_REGEX = /^[a-zA-Z0-9.-]{6,20}$/;
const CURRENT_STORE_TERMS_VERSION = '1.0';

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

/**
 * Acepta tanto rutas relativas privadas ("kyc-private/uid/dni-front.jpg")
 * como URLs HTTPS válidas de Supabase Storage.
 */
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

  return {
    ...safeStore,
    maskedCbuOrCvu: maskDigits(store.cbu || store.cvu),
    hasBankAccount: Boolean(store.cbu || store.cvu || store.alias),
    hasKycDocuments: Boolean(kycDniFrontUrl && kycSelfieUrl),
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
    const stores = await prisma.store.findMany({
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

    const stores = await prisma.store.findMany({
      where: { ownerId: userId },
      take: 30,
      orderBy: { createdAt: 'desc' },
    });
    res.json(stores.map(sanitizeStoreOwner));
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
          store: { select: { id: true, name: true, logoUrl: true, type: true, ownerId: true } },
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

    if (!finalCbu && !finalCvu && !finalAlias) {
      return res
        .status(400)
        .json({ error: 'Debes seleccionar una cuenta guardada o ingresar un CBU/CVU o Alias.' });
    }

    const [user, priorVerifiedStore] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, dni: true, termsAccepted: true },
      }),
      prisma.store.findFirst({
        where: {
          ownerId: userId,
          isMerchantVerified: true,
        },
        select: {
          id: true,
          kycDniFrontUrl: true,
          kycDniBackUrl: true,
          kycSelfieUrl: true,
          kycSubmittedAt: true,
        },
      }),
    ]);

    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });

    const cleanDni = dni ? String(dni).replace(/\D/g, '') : null;
    if (cleanDni && (cleanDni.length < 7 || cleanDni.length > 8)) {
      return res.status(400).json({ error: 'El DNI debe tener entre 7 y 8 dígitos numéricos.' });
    }

    const validFrontRef = cleanKycStorageReference(kycDniFrontUrl);
    const validBackRef = cleanKycStorageReference(kycDniBackUrl);
    const validSelfieRef = cleanKycStorageReference(kycSelfieUrl);

    const hasNewKycBundle = Boolean(validFrontRef && validSelfieRef);
    const hasIdentityNumber = Boolean(user.dni || cleanDni);

    if (!priorVerifiedStore && (!hasNewKycBundle || !hasIdentityNumber)) {
      return res.status(403).json({
        error: 'KYC_REQUIRED',
        message:
          'Por normativas de prevención de fraude y Fideicomiso, necesitamos validar tu identidad con foto de tu DNI y una selfie antes de abrir tu tienda.',
      });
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

    const cleanedLogoUrl = cleanHttpUrl(logoUrl);

    // TASK 65.3: Nunca auto-aprobar desde flag de cliente (kycOcrPassed).
    // Solo hereda verificación si el titular ya tiene otra tienda aprobada por un operador ADMIN.
    const isVerifiedByPriorAdminApproval = Boolean(priorVerifiedStore && !hasNewKycBundle);
    const finalFrontUrl = validFrontRef || priorVerifiedStore?.kycDniFrontUrl || null;
    const finalBackUrl = validBackRef || priorVerifiedStore?.kycDniBackUrl || null;
    const finalSelfieUrl = validSelfieRef || priorVerifiedStore?.kycSelfieUrl || null;
    const finalFallbackReason = isVerifiedByPriorAdminApproval
      ? null
      : typeof kycFallbackReason === 'string' && kycFallbackReason.trim()
        ? kycFallbackReason.trim().slice(0, 240)
        : 'Pendiente de revisión documental manual por cumplimiento.';
    const finalSubmittedAt = hasNewKycBundle
      ? new Date()
      : priorVerifiedStore?.kycSubmittedAt || new Date();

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

      return tx.store.create({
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
          isMerchantVerified: isVerifiedByPriorAdminApproval,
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
    });

    return res.status(201).json({
      ...sanitizeStoreOwner(result),
      kycReviewStatus: result.isMerchantVerified ? 'VERIFIED' : 'PENDING_MANUAL_REVIEW',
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
      bankAccountId,
      saveToWallet,
      bankAccountLabel,
      bankOrWallet,
      holderName,
      cuitOrDni,
    } = req.body;

    const store = await prisma.store.findUnique({ where: { id } });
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

    const updatedStore = await prisma.$transaction(async (tx) => {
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
        },
      });
    });

    return res.json(sanitizeStoreOwner(updatedStore));
  } catch (error) {
    console.error('Error al actualizar tienda:', error);
    return res.status(500).json({ error: 'Error interno al actualizar la tienda.' });
  }
};