// src/controllers/userController.ts
import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

const EXACT_22_DIGITS = /^\d{22}$/;
const ALIAS_REGEX = /^[a-zA-Z0-9.-]{6,20}$/;

const normalizeArgentinePhone = (rawPhone: string): string | null => {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;

  if (digits.startsWith('549') && digits.length >= 13) {
    digits = digits.slice(3);
  } else if (digits.startsWith('54') && digits.length >= 12) {
    digits = digits.slice(2);
  }
  if (digits.startsWith('0')) digits = digits.slice(1);
  if (digits.startsWith('9') && digits.length === 11) digits = digits.slice(1);

  if (digits.length < 10 || digits.length > 11) return null;
  return `+54${digits}`;
};

// 0. OBTENER PERFIL OPERATIVO DEL USUARIO AUTENTICADO (BRIEF #061B - Task 61B.1 / 61B.2)
export const getMe = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Usuario no identificado.' });

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        role: true,
        phone: true,
        dni: true,
        isEmailVerified: true,
        createdAt: true,
        addresses: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            street: true,
            number: true,
            zipCode: true,
            city: true,
            province: true,
            reference: true,
            latitude: true,
            longitude: true,
            createdAt: true,
          },
        },
      },
    });

    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });

    const isProfileComplete = Boolean(user.phone && user.dni && user.addresses.length > 0);

    return res.json({
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      role: user.role,
      phone: user.phone,
      dni: user.dni,
      isEmailVerified: user.isEmailVerified,
      isProfileComplete,
      addressesCount: user.addresses.length,
      primaryAddress: user.addresses[0] || null,
    });
  } catch (error) {
    console.error('Error en getMe:', error);
    return res.status(500).json({ error: 'Error al consultar el perfil del usuario.' });
  }
};

// 0.1 COMPLETAR PERFIL OPERATIVO POST-GOOGLE (BRIEF #061B - Task 61B.1)
export const completeOnboardingProfile = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const { phone, dni, street, number, zipCode, city, province, reference, latitude, longitude } =
      req.body;

    const currentUser = await prisma.user.findUnique({
      where: { id: userId },
      include: { addresses: { select: { id: true } } },
    });

    if (!currentUser) return res.status(404).json({ error: 'Usuario no encontrado.' });

    const phoneToSave = phone ? normalizeArgentinePhone(phone) : currentUser.phone;
    if (!phoneToSave) {
      return res.status(400).json({
        error: 'Ingresá un teléfono / WhatsApp argentino válido (código de área + número, 10 dígitos).',
      });
    }

    const cleanDni = dni ? String(dni).replace(/\D/g, '') : currentUser.dni;
    if (!cleanDni || cleanDni.length < 7 || cleanDni.length > 8) {
      return res.status(400).json({
        error: 'El DNI debe tener entre 7 y 8 dígitos numéricos (sin puntos).',
      });
    }

    const hasExistingAddress = currentUser.addresses.length > 0;
    const hasStreetInput = Boolean(street && String(street).trim());

    if (!hasExistingAddress && !hasStreetInput) {
      return res.status(400).json({
        error: 'Ingresá tu calle o barrio para guardar tu dirección principal.',
      });
    }

    const latNum =
      latitude !== undefined && latitude !== null && latitude !== '' ? Number(latitude) : null;
    const lngNum =
      longitude !== undefined && longitude !== null && longitude !== '' ? Number(longitude) : null;
    const validCoords =
      latNum !== null &&
      lngNum !== null &&
      Number.isFinite(latNum) &&
      Number.isFinite(lngNum) &&
      latNum !== 0 &&
      lngNum !== 0;

    const result = await prisma.$transaction(async (tx) => {
      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: {
          phone: phoneToSave,
          dni: cleanDni,
        },
        select: {
          id: true,
          email: true,
          name: true,
          avatarUrl: true,
          role: true,
          phone: true,
          dni: true,
          isEmailVerified: true,
        },
      });

      let savedAddress = null;
      if (hasStreetInput) {
        savedAddress = await tx.address.create({
          data: {
            userId,
            street: String(street).trim(),
            number: number ? String(number).trim() : null,
            zipCode: zipCode ? String(zipCode).trim() : null,
            city: city && String(city).trim() ? String(city).trim() : 'Posadas',
            province: province && String(province).trim() ? String(province).trim() : 'Misiones',
            reference: reference ? String(reference).trim() : null,
            latitude: validCoords ? latNum : null,
            longitude: validCoords ? lngNum : null,
          },
          select: {
            id: true,
            street: true,
            number: true,
            zipCode: true,
            city: true,
            province: true,
            reference: true,
            latitude: true,
            longitude: true,
            createdAt: true,
          },
        });
      }

      return { updatedUser, savedAddress };
    });

    return res.status(200).json({
      message: '¡Perfil completado con éxito! Ya podés operar en Mission Vende.',
      isProfileComplete: true,
      user: {
        ...result.updatedUser,
        isProfileComplete: true,
      },
      address: result.savedAddress,
    });
  } catch (error: any) {
    if (error.code === 'P2002') {
      if (error.meta?.target?.includes('phone')) {
        return res
          .status(409)
          .json({ error: 'Este número de WhatsApp ya está asociado a otra cuenta.' });
      }
      if (error.meta?.target?.includes('dni')) {
        return res.status(409).json({ error: 'Este DNI ya se encuentra registrado en otra cuenta.' });
      }
      return res.status(409).json({ error: 'Alguno de los datos ingresados ya está en uso.' });
    }
    console.error('Error en completeOnboardingProfile:', error);
    return res.status(500).json({ error: 'Error interno al guardar tu perfil operativo.' });
  }
};

// 0.2 ACTUALIZAR AVATAR DEL USUARIO (BRIEF #061B - Task 61B.2)
export const updateMyAvatar = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const { avatarUrl } = req.body as { avatarUrl?: string | null };

    if (avatarUrl !== null && avatarUrl !== undefined && avatarUrl !== '') {
      const cleaned = String(avatarUrl).trim();
      if (!/^https?:\/\/.+/i.test(cleaned)) {
        return res.status(400).json({ error: 'La URL del avatar debe ser una dirección válida.' });
      }
      const updated = await prisma.user.update({
        where: { id: userId },
        data: { avatarUrl: cleaned },
        select: { id: true, email: true, name: true, avatarUrl: true, role: true, isEmailVerified: true },
      });
      return res.json({ message: 'Foto de perfil actualizada.', user: updated });
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: { avatarUrl: null },
      select: { id: true, email: true, name: true, avatarUrl: true, role: true, isEmailVerified: true },
    });

    return res.json({ message: 'Foto de perfil eliminada.', user: updated });
  } catch (error) {
    console.error('Error en updateMyAvatar:', error);
    return res.status(500).json({ error: 'Error interno al actualizar la foto de perfil.' });
  }
};

// 1. DASHBOARD INTEGRAL (MÉTRICAS FINANCIERAS Y GESTIÓN DE ÓRDENES - BRIEF #025)
export const getDashboard = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Usuario no identificado.' });

    const retainedAggregation = await prisma.transaction.aggregate({
      where: {
        sellerId: userId,
        state: { in: ['PAID_HELD', 'DISPUTED'] },
      },
      _sum: { sellerFinalAmount: true },
    });
    const retained = Number(retainedAggregation._sum.sellerFinalAmount || 0);

    const releasedAggregation = await prisma.transaction.aggregate({
      where: {
        sellerId: userId,
        state: 'FUNDS_RELEASED',
      },
      _sum: { sellerFinalAmount: true },
    });
    const released = Number(releasedAggregation._sum.sellerFinalAmount || 0);

    const purchases = await prisma.transaction.findMany({
      where: { buyerId: userId, deletedByBuyer: false },
      take: 20,
      include: {
        product: { select: { title: true, price: true, images: true, id: true, type: true } },
        seller: { select: { name: true, email: true } },
        review: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const sales = await prisma.transaction.findMany({
      where: { sellerId: userId, deletedBySeller: false },
      take: 20,
      include: {
        product: { select: { title: true, price: true, images: true, id: true, type: true } },
        buyer: { select: { name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const pendingQuestions = await prisma.question.findMany({
      where: { product: { store: { ownerId: userId } }, answer: null },
      include: {
        product: { select: { title: true, id: true, images: true } },
        asker: { select: { name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const answersReceived = await prisma.question.findMany({
      where: { askerId: userId, answer: { not: null }, isReadByAsker: false },
      include: {
        product: { select: { title: true, id: true, images: true } },
        asker: { select: { name: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const pendingReviews = await prisma.transaction.findMany({
      where: { buyerId: userId, state: 'FUNDS_RELEASED', review: null },
      include: {
        seller: { select: { id: true, name: true } },
        product: { select: { title: true } },
      },
    });

    res.json({
      metrics: { retained, released },
      orders: { purchases, sales },
      notifications: { pendingQuestions, answersReceived, pendingReviews },
    });
  } catch (error) {
    console.error('Error en dashboard:', error);
    res.status(500).json({ error: 'Error al cargar el panel.' });
  }
};

// 2. OBTENER PERFIL PROFESIONAL (EDICIÓN)
export const getUserProfile = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const profile = await prisma.professionalProfile.findUnique({
      where: { userId },
    });
    res.json(profile || null);
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ error: 'Error al cargar perfil.' });
  }
};

// 3. GUARDAR/ACTUALIZAR PERFIL (UPSERT)
export const updateUserProfile = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const { profession, biography, experienceYears, education, portfolioImages, certifications } =
      req.body;

    const profile = await prisma.professionalProfile.upsert({
      where: { userId },
      update: {
        profession,
        biography,
        experienceYears: experienceYears ? Number(experienceYears) : null,
        education,
        portfolioImages: portfolioImages || [],
        certifications: certifications || [],
      },
      create: {
        userId: userId!,
        profession,
        biography,
        experienceYears: experienceYears ? Number(experienceYears) : null,
        education,
        portfolioImages: portfolioImages || [],
        certifications: certifications || [],
      },
    });

    res.json(profile);
  } catch (error) {
    console.error('Error saving profile:', error);
    res.status(500).json({ error: 'Error al guardar perfil.' });
  }
};

// 4. PERFIL PÚBLICO (VISTA CLIENTE — ZERO-PII / INCLUYE avatarUrl Y currency, SIN DATOS PRIVADOS)
export const getPublicProfile = async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        avatarUrl: true,
        ratingAverage: true,
        totalReviews: true,
        createdAt: true,
        professionalProfile: true,
        reviewsReceived: {
          include: { reviewer: { select: { name: true, avatarUrl: true } } },
          orderBy: { createdAt: 'desc' },
        },
        stores: {
          select: {
            id: true,
            name: true,
            description: true,
            logoUrl: true,
            type: true,
            isMerchantVerified: true,
            ratingAverage: true,
            totalReviews: true,
            totalSales: true,
            createdAt: true,
            products: {
              where: { status: 'DISPONIBLE' },
              select: {
                id: true,
                title: true,
                price: true,
                currency: true,
                type: true,
                images: true,
                category: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });
    res.json(user);
  } catch (error) {
    console.error('Error fetching public profile:', error);
    res.status(500).json({ error: 'Error al cargar perfil público.' });
  }
};

// --- SISTEMA BANCARIO LEGACY (COMPATIBILIDAD BRIEF #018 / #040) ---

export const getBankingDetails = async (req: AuthRequest, res: Response) => {
  try {
    const store = await prisma.store.findFirst({
      where: { ownerId: req.userId },
      select: { cbu: true, cvu: true, alias: true },
    });
    res.json(store || { cbu: null, cvu: null, alias: null });
  } catch (error) {
    console.error('Error fetching banking details:', error);
    res.status(500).json({ error: 'Error al cargar datos bancarios.' });
  }
};

export const updateBankingDetails = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    let { cbu, cvu, alias } = req.body;

    if (!userId) return res.status(401).json({ error: 'No autorizado' });

    if (cbu) cbu = String(cbu).replace(/\D/g, '');
    if (cvu) cvu = String(cvu).replace(/\D/g, '');

    if (cbu && !EXACT_22_DIGITS.test(cbu)) {
      return res.status(400).json({ error: 'El CBU debe tener exactamente 22 dígitos numéricos.' });
    }
    if (cvu && !EXACT_22_DIGITS.test(cvu)) {
      return res.status(400).json({ error: 'El CVU debe tener exactamente 22 dígitos numéricos.' });
    }

    let store = await prisma.store.findFirst({ where: { ownerId: userId } });

    if (!store) {
      store = await prisma.store.create({
        data: {
          name: 'Mi Tienda',
          ownerId: userId,
          type: 'PRODUCT_STORE',
          cbu: cbu || null,
          cvu: cvu || null,
          alias: alias || null,
        },
      });
    } else {
      store = await prisma.store.update({
        where: { id: store.id },
        data: {
          cbu: cbu || null,
          cvu: cvu || null,
          alias: alias || null,
        },
      });
    }

    res.json({
      message: 'Datos bancarios validados y actualizados correctamente',
      banking: { cbu: store.cbu, cvu: store.cvu, alias: store.alias },
    });
  } catch (error) {
    console.error('Error actualizando datos bancarios:', error);
    res.status(500).json({ error: 'Error interno del servidor al actualizar datos bancarios.' });
  }
};

// --- BRIEF #061B (TASK 61B.3): BILLETERA DE CUENTAS BANCARIAS GUARDADAS ---

export const getMyBankAccounts = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const accounts = await prisma.bankAccount.findMany({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });

    return res.json(accounts);
  } catch (error) {
    console.error('Error al obtener cuentas bancarias:', error);
    return res.status(500).json({ error: 'Error interno al cargar tus cuentas de cobro.' });
  }
};

export const createBankAccount = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const { label, bankOrWallet, cbuOrCvu, alias, holderName, cuitOrDni, isDefault } = req.body;

    if (!label || !String(label).trim()) {
      return res
        .status(400)
        .json({ error: 'Ingresá un nombre identificador para la cuenta (ej. Mercado Pago Principal).' });
    }

    if (!holderName || !String(holderName).trim()) {
      return res.status(400).json({ error: 'El nombre del titular de la cuenta es obligatorio.' });
    }

    const cleanCbuOrCvu = cbuOrCvu ? String(cbuOrCvu).replace(/\D/g, '') : '';
    const cleanAlias = alias ? String(alias).trim() : '';

    if (!cleanCbuOrCvu && !cleanAlias) {
      return res
        .status(400)
        .json({ error: 'Debés ingresar un CBU/CVU de 22 dígitos o un Alias válido.' });
    }

    if (cleanCbuOrCvu && !EXACT_22_DIGITS.test(cleanCbuOrCvu)) {
      return res
        .status(400)
        .json({ error: 'El CBU/CVU debe contener exactamente 22 dígitos numéricos.' });
    }

    if (cleanAlias && !ALIAS_REGEX.test(cleanAlias)) {
      return res.status(400).json({
        error: 'El Alias debe tener entre 6 y 20 caracteres alfanuméricos, puntos o guiones.',
      });
    }

    const cleanCuitOrDni = cuitOrDni ? String(cuitOrDni).replace(/\D/g, '') : null;

    const existingCount = await prisma.bankAccount.count({ where: { userId } });
    const shouldBeDefault = Boolean(isDefault) || existingCount === 0;

    const created = await prisma.$transaction(async (tx) => {
      if (shouldBeDefault) {
        await tx.bankAccount.updateMany({
          where: { userId, isDefault: true },
          data: { isDefault: false },
        });
      }

      return tx.bankAccount.create({
        data: {
          userId,
          label: String(label).trim(),
          bankOrWallet: bankOrWallet ? String(bankOrWallet).trim() : null,
          cbuOrCvu: cleanCbuOrCvu || null,
          alias: cleanAlias || null,
          holderName: String(holderName).trim(),
          cuitOrDni: cleanCuitOrDni || null,
          isDefault: shouldBeDefault,
        },
      });
    });

    return res.status(201).json(created);
  } catch (error) {
    console.error('Error al crear cuenta bancaria:', error);
    return res.status(500).json({ error: 'Error interno al guardar la cuenta de cobro.' });
  }
};

export const deleteBankAccount = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const { id } = req.params;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const existing = await prisma.bankAccount.findFirst({
      where: { id, userId },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Cuenta bancaria no encontrada.' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.bankAccount.delete({ where: { id: existing.id } });

      if (existing.isDefault) {
        const nextAccount = await tx.bankAccount.findFirst({
          where: { userId },
          orderBy: { createdAt: 'desc' },
        });
        if (nextAccount) {
          await tx.bankAccount.update({
            where: { id: nextAccount.id },
            data: { isDefault: true },
          });
        }
      }
    });

    return res.json({ message: 'Cuenta de cobro eliminada correctamente.' });
  } catch (error) {
    console.error('Error al eliminar cuenta bancaria:', error);
    return res.status(500).json({ error: 'Error interno al eliminar la cuenta de cobro.' });
  }
};

// 7. OBTENER MIS PEDIDOS (MERCADO INVERSO) PARA EL DASHBOARD
export const getMyNeeds = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const needs = await prisma.needListing.findMany({
      where: { userId: userId },
      orderBy: { createdAt: 'desc' },
    });
    res.json(needs);
  } catch (error) {
    console.error('Error fetching my needs:', error);
    res.status(500).json({ error: 'Error al cargar pedidos del Mercado Inverso.' });
  }
};

// 8. GESTIÓN DE DOMICILIOS DEL COMPRADOR (FLUJO CHECKOUT MERCADO LIBRE - BRIEF #060)
export const getMyAddresses = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const addresses = await prisma.address.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        street: true,
        number: true,
        zipCode: true,
        city: true,
        province: true,
        reference: true,
        latitude: true,
        longitude: true,
        createdAt: true,
      },
    });

    res.json(addresses);
  } catch (error) {
    console.error('Error al obtener domicilios:', error);
    res.status(500).json({ error: 'Error interno al cargar tus domicilios.' });
  }
};

export const createMyAddress = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const { street, number, zipCode, city, province, reference, latitude, longitude } = req.body;

    if (!street || !String(street).trim()) {
      return res.status(400).json({ error: 'La calle o barrio es obligatorio.' });
    }

    const lat = Number(latitude);
    const lng = Number(longitude);

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) {
      return res.status(400).json({
        error: 'Se requieren coordenadas GPS válidas para cotizar el envío con Neo Mandados.',
      });
    }

    const address = await prisma.address.create({
      data: {
        userId,
        street: String(street).trim(),
        number: number ? String(number).trim() : null,
        zipCode: zipCode ? String(zipCode).trim() : null,
        city: city && String(city).trim() ? String(city).trim() : 'Posadas',
        province: province && String(province).trim() ? String(province).trim() : 'Misiones',
        reference: reference ? String(reference).trim() : null,
        latitude: lat,
        longitude: lng,
      },
      select: {
        id: true,
        street: true,
        number: true,
        zipCode: true,
        city: true,
        province: true,
        reference: true,
        latitude: true,
        longitude: true,
        createdAt: true,
      },
    });

    res.status(201).json(address);
  } catch (error) {
    console.error('Error al guardar domicilio:', error);
    res.status(500).json({ error: 'Error interno al guardar el domicilio.' });
  }
};

export const deleteMyAddress = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const { id } = req.params;

    const address = await prisma.address.findFirst({ where: { id, userId } });
    if (!address) return res.status(404).json({ error: 'Domicilio no encontrado.' });

    await prisma.address.delete({ where: { id } });
    res.json({ message: 'Domicilio eliminado.' });
  } catch (error) {
    console.error('Error al eliminar domicilio:', error);
    res
      .status(400)
      .json({ error: 'No se puede eliminar un domicilio asociado a envíos existentes.' });
  }
};