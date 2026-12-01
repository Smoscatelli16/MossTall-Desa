// src/controllers/users/userProfileController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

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

export const getDashboard = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Usuario no identificado.' });

    const [
      metricsByState,
      purchases,
      sales,
      pendingQuestions,
      answersReceived,
      pendingReviews,
    ] = await Promise.all([
      prisma.transaction.groupBy({
        by: ['state'],
        where: {
          sellerId: userId,
          state: { in: ['PAID_HELD', 'DISPUTED', 'FUNDS_RELEASED'] },
        },
        _sum: { sellerFinalAmount: true },
      }),
      prisma.transaction.findMany({
        where: { buyerId: userId, deletedByBuyer: false },
        take: 20,
        include: {
          product: { select: { title: true, price: true, images: true, id: true, type: true } },
          seller: { select: { name: true, email: true } },
          review: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.transaction.findMany({
        where: { sellerId: userId, deletedBySeller: false },
        take: 20,
        include: {
          product: { select: { title: true, price: true, images: true, id: true, type: true } },
          buyer: { select: { name: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.question.findMany({
        where: { product: { store: { ownerId: userId } }, answer: null },
        take: 30,
        include: {
          product: { select: { title: true, id: true, images: true } },
          asker: { select: { name: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.question.findMany({
        where: { askerId: userId, answer: { not: null }, isReadByAsker: false },
        take: 30,
        include: {
          product: { select: { title: true, id: true, images: true } },
          asker: { select: { name: true } },
        },
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.transaction.findMany({
        where: { buyerId: userId, state: 'FUNDS_RELEASED', review: null },
        take: 15,
        include: {
          seller: { select: { id: true, name: true } },
          product: { select: { title: true } },
        },
        orderBy: { updatedAt: 'desc' },
      }),
    ]);

    let retained = 0;
    let released = 0;
    for (const row of metricsByState) {
      const amount = Number(row._sum.sellerFinalAmount || 0);
      if (row.state === 'PAID_HELD' || row.state === 'DISPUTED') {
        retained += amount;
      } else if (row.state === 'FUNDS_RELEASED') {
        released += amount;
      }
    }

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
          take: 25,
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
              take: 40,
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

export const getMyNeeds = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const needs = await prisma.needListing.findMany({
      where: { userId },
      take: 50,
      orderBy: { createdAt: 'desc' },
    });
    res.json(needs);
  } catch (error) {
    console.error('Error fetching my needs:', error);
    res.status(500).json({ error: 'Error al cargar pedidos del Mercado Inverso.' });
  }
};