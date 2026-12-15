// src/controllers/seo/seoController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { slugifyStoreName } from '../../services/storeHelper';

const MAX_SITEMAP_STORES = 500;
const MAX_SITEMAP_PRODUCTS = 2000;

export const getSeoSitemapFeed = async (_req: Request, res: Response) => {
  try {
    const [stores, products] = await Promise.all([
      prisma.store.findMany({
        where: { isMerchantVerified: true },
        take: MAX_SITEMAP_STORES,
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
        take: MAX_SITEMAP_PRODUCTS,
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
    console.error('❌ [SeoController]: Error generando feed SEO sitemap:', error);
    return res.status(500).json({ error: 'Error interno al generar índice SEO.' });
  }
};