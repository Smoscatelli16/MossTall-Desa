// src/controllers/users/professionalProfileController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { fetchPublicProfileWithStoreMetrics } from '../../services/publicProfileService';
import { scheduleOrphanStorageCleanup } from '../../services/storageCleanupService';
import { extractOptionalViewerId } from '../../services/storeHelper';

const sanitizeHttpUrlList = (raw: unknown, maxItems = 20): string[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((url) => /^https?:\/\/.+/i.test(url))
    .slice(0, maxItems);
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

    const existingProfile = await prisma.professionalProfile.findUnique({
      where: { userId },
      select: { portfolioImages: true, certifications: true },
    });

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

    const nextPortfolio = sanitizeHttpUrlList(portfolioImages, 20);
    const nextCertifications = sanitizeHttpUrlList(certifications, 15);

    const profile = await prisma.professionalProfile.upsert({
      where: { userId },
      update: {
        profession: cleanProfession,
        biography: cleanBiography,
        experienceYears: cleanExperience,
        education: cleanEducation,
        portfolioImages: nextPortfolio,
        certifications: nextCertifications,
      },
      create: {
        userId,
        profession: cleanProfession,
        biography: cleanBiography,
        experienceYears: cleanExperience,
        education: cleanEducation,
        portfolioImages: nextPortfolio,
        certifications: nextCertifications,
      },
    });

    if (existingProfile) {
      const removedPortfolio = existingProfile.portfolioImages.filter(
        (url) => !nextPortfolio.includes(url)
      );
      const removedCerts = existingProfile.certifications.filter(
        (url) => !nextCertifications.includes(url)
      );
      const allRemoved = [...removedPortfolio, ...removedCerts];
      if (allRemoved.length > 0) {
        scheduleOrphanStorageCleanup(allRemoved);
      }
    }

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