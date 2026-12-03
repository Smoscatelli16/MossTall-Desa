// src/controllers/comms/bannerController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';

const BLOCKED_BANNER_PATHS = ['/se-busca', '/mercado-inverso'];

const sanitizeImageUrl = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^https?:\/\/.+/i.test(trimmed) || /^\/[^/]/.test(trimmed)) {
    return trimmed;
  }
  return null;
};

const sanitizeTargetUrl = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '#') return null;

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:')
  ) {
    return null;
  }

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return null;
    const pathOnly = trimmed.split('?')[0].split('#')[0].toLowerCase();
    if (BLOCKED_BANNER_PATHS.includes(pathOnly)) return null;
    return trimmed;
  }

  if (/^https?:\/\/.+/i.test(trimmed)) {
    return trimmed;
  }

  return null;
};

export const createBanner = async (req: Request, res: Response) => {
  try {
    const { title, targetUrl } = req.body;
    const files = (req as any).files;

    if (!files?.desktopImage || !files?.mobileImage) {
      return res.status(400).json({ error: 'Se requieren ambas imágenes (desktop y mobile).' });
    }

    const desktopImageUrl = sanitizeImageUrl(
      files.desktopImage[0]?.cloudinaryUrl || files.desktopImage[0]?.path
    );
    const mobileImageUrl = sanitizeImageUrl(
      files.mobileImage[0]?.cloudinaryUrl || files.mobileImage[0]?.path
    );

    if (!desktopImageUrl || !mobileImageUrl) {
      return res.status(400).json({
        error: 'Las URLs de las imágenes del banner no son válidas.',
      });
    }

    const cleanTitle =
      typeof title === 'string' && title.trim() ? title.trim().slice(0, 140) : null;
    const cleanTargetUrl = sanitizeTargetUrl(targetUrl);

    const newBanner = await prisma.banner.create({
      data: {
        title: cleanTitle,
        desktopImageUrl,
        mobileImageUrl,
        targetUrl: cleanTargetUrl,
        isActive: true,
      },
      select: {
        id: true,
        title: true,
        desktopImageUrl: true,
        mobileImageUrl: true,
        targetUrl: true,
        isActive: true,
        createdAt: true,
      },
    });

    return res.status(201).json({ message: 'Banner creado exitosamente', banner: newBanner });
  } catch (error) {
    console.error('Error al crear banner:', error);
    return res.status(500).json({ error: 'Ocurrió un error al procesar el banner.' });
  }
};

export const getActiveBanners = async (_req: Request, res: Response) => {
  try {
    const activeBanners = await prisma.banner.findMany({
      where: { isActive: true },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: {
        id: true,
        title: true,
        desktopImageUrl: true,
        mobileImageUrl: true,
        targetUrl: true,
        createdAt: true,
      },
    });

    const safeBanners = activeBanners.map((banner) => ({
      ...banner,
      targetUrl: sanitizeTargetUrl(banner.targetUrl),
    }));

    res.setHeader('Cache-Control', 'public, max-age=120, stale-while-revalidate=300');
    return res.status(200).json(safeBanners);
  } catch (error) {
    console.error('Error obteniendo banners:', error);
    return res.status(500).json({ error: 'No se pudieron recuperar los banners.' });
  }
};