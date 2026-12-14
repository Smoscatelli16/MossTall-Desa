// src/controllers/users/userProfileController.ts
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { fetchPublicProfileWithStoreMetrics } from '../../services/publicProfileService';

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

const sanitizeHttpUrlList = (raw: unknown, maxItems = 20): string[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((url) => /^https?:\/\/.+/i.test(url))
    .slice(0, maxItems);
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
          take: 10,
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
            street: String(street).trim().slice(0, 140),
            number: number ? String(number).trim().slice(0, 20) : null,
            zipCode: zipCode ? String(zipCode).trim().slice(0, 20) : null,
            city: city && String(city).trim() ? String(city).trim().slice(0, 80) : 'Posadas',
            province:
              province && String(province).trim()
                ? String(province).trim().slice(0, 80)
                : 'Misiones',
            reference: reference ? String(reference).trim().slice(0, 300) : null,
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
        return res
          .status(409)
          .json({ error: 'Este DNI ya se encuentra registrado en otra cuenta.' });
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
        select: {
          id: true,
          email: true,
          name: true,
          avatarUrl: true,
          role: true,
          isEmailVerified: true,
        },
      });
      return res.json({ message: 'Foto de perfil actualizada.', user: updated });
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: { avatarUrl: null },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        role: true,
        isEmailVerified: true,
      },
    });

    return res.json({ message: 'Foto de perfil eliminada.', user: updated });
  } catch (error) {
    console.error('Error en updateMyAvatar:', error);
    return res.status(500).json({ error: 'Error interno al actualizar la foto de perfil.' });
  }
};

export const getUserProfile = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const profile = await prisma.professionalProfile.findUnique({
      where: { userId },
    });
    return res.json(profile || null);
  } catch (error) {
    console.error('Error fetching user profile:', error);
    return res.status(500).json({ error: 'Error al cargar perfil.' });
  }
};

export const updateUserProfile = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const { profession, biography, experienceYears, education, portfolioImages, certifications } =
      req.body;

    const cleanProfession =
      typeof profession === 'string' && profession.trim()
        ? profession.trim().slice(0, 120)
        : null;
    const cleanBiography =
      typeof biography === 'string' && biography.trim() ? biography.trim().slice(0, 2000) : null;
    const cleanEducation =
      typeof education === 'string' && education.trim() ? education.trim().slice(0, 200) : null;

    let cleanExperience: number | null = null;
    if (experienceYears !== undefined && experienceYears !== null && experienceYears !== '') {
      const parsed = Number(experienceYears);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 80) {
        cleanExperience = Math.floor(parsed);
      }
    }

    const profile = await prisma.professionalProfile.upsert({
      where: { userId },
      update: {
        profession: cleanProfession,
        biography: cleanBiography,
        experienceYears: cleanExperience,
        education: cleanEducation,
        portfolioImages: sanitizeHttpUrlList(portfolioImages, 20),
        certifications: sanitizeHttpUrlList(certifications, 15),
      },
      create: {
        userId,
        profession: cleanProfession,
        biography: cleanBiography,
        experienceYears: cleanExperience,
        education: cleanEducation,
        portfolioImages: sanitizeHttpUrlList(portfolioImages, 20),
        certifications: sanitizeHttpUrlList(certifications, 15),
      },
    });

    return res.json(profile);
  } catch (error) {
    console.error('Error saving profile:', error);
    return res.status(500).json({ error: 'Error al guardar perfil.' });
  }
};

export const getPublicProfile = async (req: Request, res: Response) => {
  try {
    const userId = String(req.params.userId || '').trim();
    if (!userId) return res.status(400).json({ error: 'Identificador de usuario inválido.' });

    const viewerId = extractOptionalViewerId(req);
    const publicProfile = await fetchPublicProfileWithStoreMetrics(userId, viewerId);
    if (!publicProfile) return res.status(404).json({ error: 'Usuario no encontrado.' });

    if (viewerId && viewerId === userId) {
      res.setHeader('Cache-Control', 'no-store');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    }
    return res.json(publicProfile);
  } catch (error) {
    console.error('Error fetching public profile:', error);
    return res.status(500).json({ error: 'Error al cargar perfil público.' });
  }
};