// src/controllers/storeController.ts
import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

const EXACT_22_DIGITS = /^\d{22}$/;
const ALIAS_REGEX = /^[a-zA-Z0-9.-]{6,20}$/;

const maskDigits = (val?: string | null): string | null => {
  if (!val) return null;
  const digits = val.replace(/\D/g, '');
  if (digits.length < 4) return '••••';
  return `•••• •••• •••• •••• ${digits.slice(-4)}`;
};

// Sanitización estricta para endpoints PÚBLICOS (Brief #061B: nunca expone CBU/CVU completo ni tokens MP)
const sanitizeStorePublic = <T extends Record<string, any>>(store: T) => {
  const { mpAccessToken, mpRefreshToken, cbu, cvu, alias, ...safeStore } = store;
  return {
    ...safeStore,
    hasBankAccount: Boolean(cbu || cvu || alias),
    isMpConnected: Boolean(store.mpCollectorId && mpAccessToken),
  };
};

// Sanitización para el PROPIETARIO autenticado (nunca expone tokens cifrados MP, sí metadata bancaria)
const sanitizeStoreOwner = <T extends Record<string, any>>(store: T) => {
  const { mpAccessToken, mpRefreshToken, ...safeStore } = store;
  return {
    ...safeStore,
    maskedCbuOrCvu: maskDigits(store.cbu || store.cvu),
    hasBankAccount: Boolean(store.cbu || store.cvu || store.alias),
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

// 1. OBTENER TIENDAS PÚBLICAS
export const getStores = async (req: Request, res: Response) => {
  try {
    const stores = await prisma.store.findMany({
      include: { owner: { select: { id: true, name: true, avatarUrl: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json(stores.map(sanitizeStorePublic));
  } catch (error) {
    console.error('Error al obtener tiendas:', error);
    res.status(500).json({ error: 'Error interno al cargar tiendas.' });
  }
};

// 2. OBTENER MIS TIENDAS (PROTEGIDO)
export const getMyStores = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const stores = await prisma.store.findMany({
      where: { ownerId: userId },
      orderBy: { createdAt: 'desc' },
    });
    res.json(stores.map(sanitizeStoreOwner));
  } catch (error) {
    console.error('Error al obtener mis tiendas:', error);
    res.status(500).json({ error: 'Error interno al cargar tus tiendas.' });
  }
};

// 3. OBTENER UNA TIENDA POR ID (PÚBLICO)
export const getStoreById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const store = await prisma.store.findUnique({
      where: { id },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            avatarUrl: true,
            professionalProfile: true,
          },
        },
        products: {
          where: {
            status: 'DISPONIBLE',
            stock: { gt: 0 },
          },
          orderBy: { createdAt: 'desc' },
          include: { category: { select: { name: true } } },
        },
      },
    });

    if (!store) return res.status(404).json({ error: 'Tienda o perfil no encontrado.' });

    res.json(sanitizeStorePublic(store));
  } catch (error) {
    console.error('Error al obtener la tienda:', error);
    res.status(500).json({ error: 'Error interno al cargar la tienda.' });
  }
};

// 4. CREAR TIENDA CON MURO KYC, LOGO 1:1 Y BILLETERA DE CUENTAS GUARDADAS (BRIEF #061B)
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
    } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'El nombre de la tienda es obligatorio.' });
    }

    let finalCbu: string | null = cbu ? String(cbu).replace(/\D/g, '') : null;
    let finalCvu: string | null = cvu ? String(cvu).replace(/\D/g, '') : null;
    let finalAlias: string | null = alias ? String(alias).trim() : null;

    // Si seleccionó una cuenta de su billetera guardada, validamos propiedad estricta (IDOR)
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

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });

    const cleanDni = dni ? String(dni).replace(/\D/g, '') : null;
    if (!user.dni && !cleanDni) {
      return res.status(403).json({
        error: 'KYC_REQUIRED',
        message:
          'Por normativas de prevención de fraude y Fideicomiso, necesitamos validar tu identidad antes de habilitar tus cobros.',
      });
    }

    const validTypes = ['PRODUCT_STORE', 'SERVICE_PROFESSIONAL', 'DIGITAL_CREATOR'];
    const storeType = validTypes.includes(type) ? type : 'PRODUCT_STORE';

    if (storeType === 'SERVICE_PROFESSIONAL') {
      const profProfile = await prisma.professionalProfile.findUnique({
        where: { userId },
      });

      if (!profProfile || (!profProfile.certifications.length && !profProfile.education)) {
        return res.status(403).json({
          error:
            'Requisito profesional incompleto. Debes configurar tu formación o matrícula en tu Perfil Profesional antes de abrir una tienda de servicios.',
        });
      }
    }

    const cleanedLogoUrl =
      logoUrl && /^https?:\/\/.+/i.test(String(logoUrl).trim()) ? String(logoUrl).trim() : null;

    const result = await prisma.$transaction(async (tx) => {
      if (!user.dni && cleanDni) {
        await tx.user.update({
          where: { id: userId },
          data: { dni: cleanDni },
        });
      }

      // Opción "+ Cargar nueva cuenta" guardándola simultáneamente en BankAccount (Task 61B.3)
      if (!bankAccountId && saveToWallet) {
        const existingCount = await tx.bankAccount.count({ where: { userId } });
        await tx.bankAccount.create({
          data: {
            userId,
            label:
              bankAccountLabel && String(bankAccountLabel).trim()
                ? String(bankAccountLabel).trim()
                : `Cuenta ${String(name).trim()}`,
            bankOrWallet: bankOrWallet ? String(bankOrWallet).trim() : null,
            cbuOrCvu: finalCbu || finalCvu || null,
            alias: finalAlias,
            holderName:
              holderName && String(holderName).trim()
                ? String(holderName).trim()
                : user.name || 'Titular',
            cuitOrDni: cuitOrDni ? String(cuitOrDni).replace(/\D/g, '') : user.dni || cleanDni,
            isDefault: existingCount === 0,
          },
        });
      }

      const newStore = await tx.store.create({
        data: {
          name: String(name).trim(),
          description: description ? String(description).trim() : null,
          logoUrl: cleanedLogoUrl,
          type: storeType,
          cbu: finalCbu,
          cvu: finalCvu,
          alias: finalAlias,
          ownerId: userId,
          isMerchantVerified: true,
        },
      });

      return newStore;
    });

    res.status(201).json(sanitizeStoreOwner(result));
  } catch (error: any) {
    if (error.code === 'P2002' && error.meta?.target?.includes('dni')) {
      return res
        .status(409)
        .json({ error: 'El CUIT/CUIL ingresado ya se encuentra vinculado a otro perfil comercial.' });
    }
    console.error('Error al crear tienda:', error);
    res.status(500).json({ error: 'Error interno al crear la tienda.' });
  }
};

// 5. ACTUALIZAR TIENDA (PROTEGIDO — SOPORTA LOGO 1:1 Y SELECTOR DE CUENTA GUARDADA)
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
                ? String(bankAccountLabel).trim()
                : `Cuenta ${name || store.name}`,
            bankOrWallet: bankOrWallet ? String(bankOrWallet).trim() : null,
            cbuOrCvu: nextCbu || nextCvu || null,
            alias: nextAlias,
            holderName: holderName && String(holderName).trim() ? String(holderName).trim() : 'Titular',
            cuitOrDni: cuitOrDni ? String(cuitOrDni).replace(/\D/g, '') : null,
            isDefault: existingCount === 0,
          },
        });
      }

      return tx.store.update({
        where: { id },
        data: {
          name: name !== undefined ? String(name).trim() : store.name,
          description: description !== undefined ? description : store.description,
          logoUrl: logoUrl !== undefined ? logoUrl : store.logoUrl,
          type: updateType,
          cbu: nextCbu,
          cvu: nextCvu,
          alias: nextAlias,
        },
      });
    });

    res.json(sanitizeStoreOwner(updatedStore));
  } catch (error) {
    console.error('Error al actualizar tienda:', error);
    res.status(500).json({ error: 'Error interno al actualizar la tienda.' });
  }
};