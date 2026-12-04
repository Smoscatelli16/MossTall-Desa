// src/controllers/stores/categoryController.ts
import { Request, Response } from 'express';
import { ListingType } from '@prisma/client';
import prisma from '../../lib/prisma';
import { MASTER_CATEGORY_SLUGS } from '../../services/categorySeedService';

const ALLOWED_LISTING_TYPES: ListingType[] = ['PRODUCTO', 'SERVICIO', 'INFOPRODUCTO'];

// Caché liviano en memoria (TTL 2 min) para resolver ramas descendentes sin consultar toda la tabla en cada filtro
let cachedCategoryGraph: {
  expiresAt: number;
  rows: Array<{ id: string; slug: string; parentId: string | null }>;
} | null = null;

export const resolveCategoryBranchIds = async (categoryIdentifier: string): Promise<string[]> => {
  const now = Date.now();
  let allCategories: Array<{ id: string; slug: string; parentId: string | null }>;

  if (cachedCategoryGraph && cachedCategoryGraph.expiresAt > now) {
    allCategories = cachedCategoryGraph.rows;
  } else {
    allCategories = await prisma.category.findMany({
      select: { id: true, slug: true, parentId: true },
    });
    cachedCategoryGraph = { expiresAt: now + 120_000, rows: allCategories };
  }

  const target = allCategories.find(
    (c) => c.id === categoryIdentifier || c.slug === categoryIdentifier
  );
  if (!target) return [categoryIdentifier];

  const childrenByParent = new Map<string, string[]>();
  for (const cat of allCategories) {
    if (!cat.parentId) continue;
    const list = childrenByParent.get(cat.parentId) || [];
    list.push(cat.id);
    childrenByParent.set(cat.parentId, list);
  }

  const collected = new Set<string>([target.id]);
  const queue = [target.id];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const children = childrenByParent.get(currentId) || [];
    for (const childId of children) {
      if (!collected.has(childId)) {
        collected.add(childId);
        queue.push(childId);
      }
    }
  }

  return Array.from(collected);
};

export const getCategories = async (req: Request, res: Response) => {
  try {
    const rawStoreType = String(req.query.storeType || '').trim().toUpperCase();
    const storeTypeFilter = ALLOWED_LISTING_TYPES.includes(rawStoreType as ListingType)
      ? (rawStoreType as ListingType)
      : undefined;

    const officialSlugs = Array.from(MASTER_CATEGORY_SLUGS);

    const categories = await prisma.category.findMany({
      where: {
        parentId: null,
        slug: { in: officialSlugs },
        ...(storeTypeFilter ? { storeType: storeTypeFilter } : {}),
      },
      include: {
        children: {
          where: { slug: { in: officialSlugs } },
          orderBy: { name: 'asc' },
          include: {
            children: {
              where: { slug: { in: officialSlugs } },
              orderBy: { name: 'asc' },
            },
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    res.setHeader('Cache-Control', 'public, max-age=120, stale-while-revalidate=300');
    return res.status(200).json(categories);
  } catch (error) {
    console.error('Error al obtener categorías:', error);
    return res.status(500).json({ error: 'Error interno al obtener categorías.' });
  }
};