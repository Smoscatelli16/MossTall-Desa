// src/controllers/stores/productController.ts
import { Request, Response } from 'express';
import { DeliveryMode, ListingType, Prisma, ProductCondition } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { MASTER_CATEGORY_SLUGS } from '../../services/categorySeedService';

const ALLOWED_CURRENCIES = ['ARS', 'USD'] as const;
type ProductCurrency = (typeof ALLOWED_CURRENCIES)[number];

const ALLOWED_DELIVERY_MODES: DeliveryMode[] = ['BOTH', 'DELIVERY_ONLY', 'PICKUP_ONLY'];
const ALLOWED_LISTING_TYPES: ListingType[] = ['PRODUCTO', 'SERVICIO', 'INFOPRODUCTO'];
const ALLOWED_CONDITIONS: ProductCondition[] = ['NUEVO', 'USADO', 'REACONDICIONADO'];

const normalizeCurrency = (rawCurrency: unknown): ProductCurrency | null => {
  if (rawCurrency === undefined || rawCurrency === null || rawCurrency === '') {
    return 'ARS';
  }
  const upper = String(rawCurrency).trim().toUpperCase();
  if (upper === 'ARS' || upper === 'USD') {
    return upper;
  }
  return null;
};

const normalizeDeliveryMode = (rawMode: unknown): DeliveryMode | null => {
  if (rawMode === undefined || rawMode === null || rawMode === '') {
    return 'BOTH';
  }
  const upper = String(rawMode).trim().toUpperCase() as DeliveryMode;
  return ALLOWED_DELIVERY_MODES.includes(upper) ? upper : null;
};

const normalizeCondition = (rawCond: unknown): ProductCondition | null => {
  if (!rawCond) return null;
  const upper = String(rawCond).trim().toUpperCase() as ProductCondition;
  return ALLOWED_CONDITIONS.includes(upper) ? upper : null;
};

const normalizeImagesArray = (rawImages: unknown): string[] => {
  if (!Array.isArray(rawImages)) return [];
  return rawImages
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((url) => /^https?:\/\/.+/i.test(url))
    .slice(0, 12);
};

// --- UTILIDADES DE BÚSQUEDA TOLERANTE A ERRORES DE TIPEO (Task 64B.4) ---

const normalizeSearchText = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const phoneticNormalize = (token: string): string =>
  normalizeSearchText(token)
    .replace(/ph/g, 'f')
    .replace(/qu/g, 'k')
    .replace(/c(?=[ei])/g, 's')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    .replace(/y/g, 'i')
    .replace(/ll/g, 'i')
    .replace(/w/g, 'u')
    .replace(/k/g, 'c')
    .replace(/h/g, '')
    .replace(/(.)\1+/g, '$1');

const buildTrigrams = (value: string): Set<string> => {
  const padded = `  ${value} `;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
};

const trigramSimilarity = (a: string, b: string): number => {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = buildTrigrams(a);
  const setB = buildTrigrams(b);
  let intersection = 0;
  for (const tri of setA) {
    if (setB.has(tri)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
};

const boundedLevenshtein = (a: string, b: string, maxDist = 2): number => {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;

  const dp = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) dp[j] = j;

  for (let i = 1; i <= a.length; i++) {
    let prevDiag = dp[0];
    dp[0] = i;
    let rowMin = dp[0];

    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prevDiag + cost);
      prevDiag = temp;
      if (dp[j] < rowMin) rowMin = dp[j];
    }

    if (rowMin > maxDist) return maxDist + 1;
  }

  return dp[b.length];
};

const scoreFuzzyTermAgainstWords = (term: string, candidateWords: string[]): number => {
  const normTerm = normalizeSearchText(term);
  if (!normTerm) return 0;
  const phonTerm = phoneticNormalize(normTerm);

  let best = 0;
  for (const rawWord of candidateWords) {
    if (!rawWord) continue;
    if (rawWord === normTerm) return 1;
    if (rawWord.includes(normTerm) || (normTerm.length >= 4 && normTerm.includes(rawWord))) {
      best = Math.max(best, 0.92);
      continue;
    }

    const phonWord = phoneticNormalize(rawWord);
    if (phonTerm.length >= 3 && phonWord === phonTerm) {
      best = Math.max(best, 0.94);
      continue;
    }
    if (phonTerm.length >= 4 && phonWord.includes(phonTerm)) {
      best = Math.max(best, 0.85);
      continue;
    }

    const maxAllowedDist = normTerm.length >= 6 ? 2 : 1;
    const rawDist = boundedLevenshtein(normTerm, rawWord, maxAllowedDist);
    if (rawDist <= maxAllowedDist) {
      best = Math.max(best, rawDist === 1 ? 0.82 : 0.72);
    } else if (phonTerm.length >= 3) {
      const phonDist = boundedLevenshtein(phonTerm, phonWord, maxAllowedDist);
      if (phonDist <= maxAllowedDist) {
        best = Math.max(best, phonDist === 1 ? 0.8 : 0.7);
      }
    }

    if (normTerm.length >= 4) {
      const triRaw = trigramSimilarity(normTerm, rawWord);
      const triPhon = trigramSimilarity(phonTerm, phonWord);
      const triScore = Math.max(triRaw, triPhon);
      if (triScore >= 0.42) {
        best = Math.max(best, triScore);
      }
    }
  }

  return best;
};

// Caché liviano en memoria (TTL 2 min) para evitar consultar todo el árbol en cada filtro por categoría
let cachedCategoryGraph: {
  expiresAt: number;
  rows: Array<{ id: string; slug: string; parentId: string | null }>;
} | null = null;

const resolveCategoryBranchIds = async (categoryIdentifier: string): Promise<string[]> => {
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

// --- CATEGORÍAS JERÁRQUICAS MULTINIVEL (GET /api/categories y GET /api/categories/tree) ---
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

const PUBLIC_PRODUCT_INCLUDE = {
  store: {
    select: {
      id: true,
      name: true,
      logoUrl: true,
      type: true,
      ownerId: true,
    },
  },
  category: {
    select: {
      id: true,
      name: true,
      slug: true,
      level: true,
      parent: {
        select: {
          id: true,
          name: true,
          slug: true,
          level: true,
          parent: {
            select: {
              id: true,
              name: true,
              slug: true,
              level: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.ProductInclude;

// --- PRODUCTOS PÚBLICOS (BÚSQUEDA CON TOLERANCIA A TIPEO, FILTROS Y PAGINACIÓN) ---
export const getPublicProducts = async (req: Request, res: Response) => {
  try {
    const {
      search,
      categoryId,
      minPrice,
      maxPrice,
      sort,
      condition,
      brand,
      minYear,
      maxYear,
      maxKm,
      page,
      type,
      currency,
    } = req.query;

    const baseWhere: Prisma.ProductWhereInput = {
      status: 'DISPONIBLE',
      stock: { gt: 0 },
    };

    if (categoryId && String(categoryId).trim() !== '') {
      const branchIds = await resolveCategoryBranchIds(String(categoryId).trim());
      baseWhere.categoryId = { in: branchIds };
    }

    if (type) {
      const parsedTypes = String(type)
        .split(',')
        .map((t) => t.trim().toUpperCase() as ListingType)
        .filter((t) => ALLOWED_LISTING_TYPES.includes(t));
      if (parsedTypes.length > 0) {
        baseWhere.type = { in: parsedTypes };
      }
    }

    if (currency) {
      const upperCurrency = String(currency).trim().toUpperCase();
      if (upperCurrency === 'ARS' || upperCurrency === 'USD') {
        baseWhere.currency = upperCurrency;
      }
    }

    const parsedMinPrice = minPrice !== undefined && minPrice !== '' ? Number(minPrice) : null;
    const parsedMaxPrice = maxPrice !== undefined && maxPrice !== '' ? Number(maxPrice) : null;
    if (
      (parsedMinPrice !== null && Number.isFinite(parsedMinPrice) && parsedMinPrice >= 0) ||
      (parsedMaxPrice !== null && Number.isFinite(parsedMaxPrice) && parsedMaxPrice >= 0)
    ) {
      baseWhere.price = {};
      if (parsedMinPrice !== null && Number.isFinite(parsedMinPrice) && parsedMinPrice >= 0) {
        baseWhere.price.gte = parsedMinPrice;
      }
      if (parsedMaxPrice !== null && Number.isFinite(parsedMaxPrice) && parsedMaxPrice >= 0) {
        baseWhere.price.lte = parsedMaxPrice;
      }
    }

    const validCond = normalizeCondition(condition);
    if (validCond) baseWhere.condition = validCond;

    if (brand && String(brand).trim()) {
      baseWhere.brand = { contains: String(brand).trim().slice(0, 60), mode: 'insensitive' };
    }

    const parsedMinYear = minYear !== undefined && minYear !== '' ? Number(minYear) : null;
    const parsedMaxYear = maxYear !== undefined && maxYear !== '' ? Number(maxYear) : null;
    if (
      (parsedMinYear !== null && Number.isFinite(parsedMinYear)) ||
      (parsedMaxYear !== null && Number.isFinite(parsedMaxYear))
    ) {
      baseWhere.year = {};
      if (parsedMinYear !== null && Number.isFinite(parsedMinYear)) {
        baseWhere.year.gte = Math.floor(parsedMinYear);
      }
      if (parsedMaxYear !== null && Number.isFinite(parsedMaxYear)) {
        baseWhere.year.lte = Math.floor(parsedMaxYear);
      }
    }

    const parsedMaxKm = maxKm !== undefined && maxKm !== '' ? Number(maxKm) : null;
    if (parsedMaxKm !== null && Number.isFinite(parsedMaxKm) && parsedMaxKm >= 0) {
      baseWhere.mileage = { lte: Math.floor(parsedMaxKm) };
    }

    let orderBy: Prisma.ProductOrderByWithRelationInput = { createdAt: 'desc' };
    if (sort === 'price_asc') orderBy = { price: 'asc' };
    if (sort === 'price_desc') orderBy = { price: 'desc' };
    if (sort === 'oldest') orderBy = { createdAt: 'asc' };

    const rawPage = Number(page);
    const currentPage = Number.isFinite(rawPage) && rawPage >= 1 ? Math.min(Math.floor(rawPage), 500) : 1;
    const take = 20;
    const skip = (currentPage - 1) * take;

    const rawSearch = typeof search === 'string' ? search.trim().slice(0, 100) : '';
    const terms = rawSearch ? rawSearch.split(/\s+/).filter(Boolean).slice(0, 6) : [];

    const exactWhere: Prisma.ProductWhereInput = { ...baseWhere };
    if (terms.length > 0) {
      exactWhere.AND = terms.map((term) => ({
        OR: [
          { title: { contains: term, mode: 'insensitive' } },
          { description: { contains: term, mode: 'insensitive' } },
          { brand: { contains: term, mode: 'insensitive' } },
          { model: { contains: term, mode: 'insensitive' } },
          { category: { name: { contains: term, mode: 'insensitive' } } },
        ],
      }));
    }

    const [exactProducts, exactTotal] = await Promise.all([
      prisma.product.findMany({
        where: exactWhere,
        orderBy,
        take,
        skip,
        include: PUBLIC_PRODUCT_INCLUDE,
      }),
      prisma.product.count({ where: exactWhere }),
    ]);

    // Respaldo tolerante a errores de tipeo (Task 64B.4) cuando hay búsqueda con pocos/cero resultados
    if (terms.length > 0 && exactTotal < 5) {
      const candidates = await prisma.product.findMany({
        where: baseWhere,
        orderBy: { createdAt: 'desc' },
        take: 400,
        select: {
          id: true,
          title: true,
          brand: true,
          model: true,
          category: { select: { name: true } },
        },
      });

      const fuzzyScored: Array<{ id: string; score: number }> = [];
      for (const candidate of candidates) {
        const corpus = normalizeSearchText(
          `${candidate.title} ${candidate.brand || ''} ${candidate.model || ''} ${candidate.category?.name || ''}`
        );
        const words = corpus.split(' ').filter(Boolean);
        if (words.length === 0) continue;

        let totalScore = 0;
        let matchedAll = true;
        for (const term of terms) {
          const termScore = scoreFuzzyTermAgainstWords(term, words);
          if (termScore < 0.55) {
            matchedAll = false;
            break;
          }
          totalScore += termScore;
        }

        if (matchedAll) {
          fuzzyScored.push({ id: candidate.id, score: totalScore / terms.length });
        }
      }

      if (fuzzyScored.length > exactTotal) {
        fuzzyScored.sort((a, b) => b.score - a.score);
        const matchedIds = fuzzyScored.map((item) => item.id);
        const fuzzyTotal = matchedIds.length;

        const isExplicitSort =
          sort === 'price_asc' || sort === 'price_desc' || sort === 'oldest';

        if (isExplicitSort) {
          const sortedFuzzyProducts = await prisma.product.findMany({
            where: { id: { in: matchedIds } },
            orderBy,
            take,
            skip,
            include: PUBLIC_PRODUCT_INCLUDE,
          });

          return res.status(200).json({
            products: sortedFuzzyProducts,
            pagination: {
              currentPage,
              totalPages: Math.ceil(fuzzyTotal / take),
              totalItems: fuzzyTotal,
            },
          });
        }

        const pageIds = matchedIds.slice(skip, skip + take);
        const fetched = pageIds.length
          ? await prisma.product.findMany({
              where: { id: { in: pageIds } },
              include: PUBLIC_PRODUCT_INCLUDE,
            })
          : [];
        const byId = new Map(fetched.map((p) => [p.id, p]));
        const orderedProducts = pageIds.map((id) => byId.get(id)).filter(Boolean);

        return res.status(200).json({
          products: orderedProducts,
          pagination: {
            currentPage,
            totalPages: Math.ceil(fuzzyTotal / take),
            totalItems: fuzzyTotal,
          },
        });
      }
    }

    const totalPages = Math.ceil(exactTotal / take);
    return res.status(200).json({
      products: exactProducts,
      pagination: {
        currentPage,
        totalPages,
        totalItems: exactTotal,
      },
    });
  } catch (error) {
    console.error('❌ Error crítico en búsqueda:', error);
    return res.status(500).json({ error: 'Error interno al obtener los productos.' });
  }
};

export const getProductDetail = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const product = await prisma.product.findUnique({
      where: { id },
      include: {
        store: {
          select: {
            id: true,
            name: true,
            logoUrl: true,
            type: true,
            isMerchantVerified: true,
            ratingAverage: true,
            totalReviews: true,
            totalSales: true,
            mpCollectorId: true,
            mpAccessToken: true,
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
                phone: true,
                avatarUrl: true,
                ratingAverage: true,
                totalReviews: true,
                reviewsReceived: {
                  take: 10,
                  orderBy: { createdAt: 'desc' },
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
          },
        },
        category: {
          select: {
            id: true,
            name: true,
            slug: true,
            level: true,
            parent: {
              select: {
                id: true,
                name: true,
                slug: true,
                level: true,
                parent: {
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    level: true,
                  },
                },
              },
            },
          },
        },
        questions: {
          take: 40,
          orderBy: { createdAt: 'desc' },
          include: {
            asker: { select: { name: true } },
          },
        },
      },
    });

    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });

    const [productSalesCount, storeSalesCount] = await Promise.all([
      prisma.transaction.count({
        where: {
          productId: product.id,
          state: 'FUNDS_RELEASED',
        },
      }),
      prisma.transaction.count({
        where: {
          sellerId: product.store.owner.id,
          state: 'FUNDS_RELEASED',
        },
      }),
    ]);

    const categoryBreadcrumb: Array<{ id: string; name: string; slug: string; level: number }> = [];
    if (product.category) {
      if (product.category.parent?.parent) {
        categoryBreadcrumb.push(product.category.parent.parent);
      }
      if (product.category.parent) {
        categoryBreadcrumb.push({
          id: product.category.parent.id,
          name: product.category.parent.name,
          slug: product.category.parent.slug,
          level: product.category.parent.level,
        });
      }
      categoryBreadcrumb.push({
        id: product.category.id,
        name: product.category.name,
        slug: product.category.slug,
        level: product.category.level,
      });
    }

    const { mpAccessToken, mpCollectorId, ...safeStore } = product.store;
    const { phone: ownerContactPhone, ...safeOwner } = product.store.owner;

    const effectiveRatingAverage =
      Number(product.store.ratingAverage) > 0
        ? Number(product.store.ratingAverage)
        : Number(product.store.owner.ratingAverage || 0);

    const effectiveTotalReviews =
      product.store.totalReviews > 0
        ? product.store.totalReviews
        : product.store.owner.totalReviews || 0;

    const effectiveTotalSales = Math.max(product.store.totalSales || 0, storeSalesCount);

    return res.status(200).json({
      ...product,
      categoryBreadcrumb,
      soldCount: productSalesCount,
      store: {
        ...safeStore,
        owner: safeOwner,
        contactPhone: ownerContactPhone || null,
        ratingAverage: effectiveRatingAverage,
        totalReviews: effectiveTotalReviews,
        totalSales: effectiveTotalSales,
        isMpConnected: Boolean(mpCollectorId && mpAccessToken),
      },
    });
  } catch (error) {
    console.error('Error al obtener el producto:', error);
    return res.status(500).json({ error: 'Error interno al obtener el producto.' });
  }
};

// --- GESTIÓN DE INVENTARIO (PROTEGIDO) ---

export const getUserInventory = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const products = await prisma.product.findMany({
      where: {
        store: { ownerId: userId },
      },
      take: 100,
      orderBy: { createdAt: 'desc' },
      include: { store: { select: { name: true, type: true, logoUrl: true } } },
    });
    return res.json(products);
  } catch (error) {
    console.error('Error cargando inventario:', error);
    return res.status(500).json({ error: 'Error al cargar tus productos.' });
  }
};

export const createProduct = async (req: AuthRequest, res: Response) => {
  try {
    const {
      storeId,
      title,
      description,
      price,
      currency,
      deliveryMode,
      images,
      categoryId,
      type,
      condition,
      brand,
      model,
      year,
      mileage,
      stock,
      suggestedCategory,
    } = req.body;

    const userId = req.userId;

    if (!title || !description || !categoryId || !type || !storeId) {
      return res.status(400).json({ error: 'Faltan campos obligatorios.' });
    }
    if (!userId) {
      return res.status(401).json({ error: 'No se pudo identificar al usuario.' });
    }

    const validCurrency = normalizeCurrency(currency);
    if (!validCurrency) {
      return res.status(400).json({ error: 'Moneda no válida. Seleccioná ARS o USD.' });
    }

    const validDeliveryMode = normalizeDeliveryMode(deliveryMode);
    if (!validDeliveryMode) {
      return res.status(400).json({ error: 'Modalidad de entrega no válida.' });
    }

    const store = await prisma.store.findUnique({
      where: { id: String(storeId) },
    });

    if (!store) {
      return res.status(404).json({ error: 'La tienda seleccionada no existe.' });
    }

    if (store.ownerId !== userId) {
      return res.status(403).json({ error: 'No tienes permisos para publicar en esta tienda.' });
    }

    if (store.type === 'PRODUCT_STORE' && type !== 'PRODUCTO') {
      return res
        .status(400)
        .json({ error: 'Las Tiendas de Productos solo pueden publicar PRODUCTOS físicos.' });
    }
    if (store.type === 'SERVICE_PROFESSIONAL' && type !== 'SERVICIO') {
      return res
        .status(400)
        .json({ error: 'Los Perfiles Profesionales solo pueden publicar SERVICIOS.' });
    }
    if (store.type === 'DIGITAL_CREATOR' && type !== 'INFOPRODUCTO') {
      return res
        .status(400)
        .json({ error: 'Los Creadores Digitales solo pueden publicar INFOPRODUCTOS.' });
    }

    let finalPrice = 0;
    if (price !== undefined && price !== null && price !== '') {
      finalPrice = Number(price);
    }

    if (!Number.isFinite(finalPrice) || finalPrice < 0) {
      return res.status(400).json({ error: 'El precio ingresado no es válido.' });
    }

    if (type === 'PRODUCTO' && finalPrice <= 0) {
      return res
        .status(400)
        .json({ error: 'Para vender un Producto Físico, debes colocar un precio válido.' });
    }

    const parsedYear = year ? parseInt(String(year), 10) : null;
    const parsedMileage = mileage ? parseInt(String(mileage), 10) : null;
    const parsedStock = stock ? Math.max(1, parseInt(String(stock), 10) || 1) : 1;
    const orderedImages = normalizeImagesArray(images);

    const newProduct = await prisma.product.create({
      data: {
        title: String(title).trim().slice(0, 180),
        description: String(description).trim().slice(0, 4000),
        price: finalPrice,
        currency: validCurrency,
        deliveryMode: type === 'PRODUCTO' ? validDeliveryMode : 'BOTH',
        images: orderedImages,
        storeId: store.id,
        categoryId: String(categoryId),
        type,
        condition: normalizeCondition(condition),
        brand: brand ? String(brand).trim().slice(0, 80) : null,
        model: model ? String(model).trim().slice(0, 80) : null,
        year: parsedYear && Number.isFinite(parsedYear) ? parsedYear : null,
        mileage: parsedMileage !== null && Number.isFinite(parsedMileage) ? parsedMileage : null,
        stock: parsedStock,
        suggestedCategory: suggestedCategory
          ? String(suggestedCategory).trim().slice(0, 100)
          : null,
      },
    });

    return res.status(201).json(newProduct);
  } catch (error) {
    console.error('Error al crear producto:', error);
    return res.status(500).json({ error: 'Error interno al crear el producto.' });
  }
};

export const deleteProduct = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId;

    const product = await prisma.product.findUnique({
      where: { id },
      include: { store: { select: { ownerId: true } } },
    });
    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
    if (product.store.ownerId !== userId)
      return res.status(403).json({ error: 'No tienes permiso.' });

    const activeTransactions = await prisma.transaction.count({
      where: {
        productId: id,
        state: { in: ['PENDING', 'PAID_HELD', 'DELIVERY_CONFIRMED', 'DISPUTED'] },
      },
    });

    if (activeTransactions > 0) {
      return res
        .status(400)
        .json({ error: 'No puedes eliminar un producto con ventas/trabajos en curso.' });
    }

    await prisma.product.delete({ where: { id } });
    return res.json({ message: 'Producto eliminado.' });
  } catch (error) {
    console.error('Error eliminando producto:', error);
    return res.status(500).json({ error: 'Error al eliminar producto.' });
  }
};

export const updateProduct = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId;
    const {
      status,
      stock,
      title,
      description,
      price,
      currency,
      deliveryMode,
      images,
      categoryId,
      condition,
      brand,
      model,
      year,
      mileage,
      suggestedCategory,
    } = req.body;

    const product = await prisma.product.findUnique({
      where: { id },
      include: { store: { select: { ownerId: true } } },
    });
    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
    if (product.store.ownerId !== userId)
      return res.status(403).json({ error: 'No tienes permiso.' });

    const updateData: Prisma.ProductUpdateInput = {};

    if (status !== undefined) {
      const upperStatus = String(status).trim().toUpperCase();
      if (upperStatus === 'DISPONIBLE' || upperStatus === 'PAUSADO') {
        updateData.status = upperStatus;
      }
    }
    if (stock !== undefined) {
      const parsed = Number(stock);
      if (Number.isFinite(parsed)) {
        updateData.stock = Math.max(0, Math.floor(parsed));
      }
    }
    if (title !== undefined && String(title).trim()) {
      updateData.title = String(title).trim().slice(0, 180);
    }
    if (description !== undefined && String(description).trim()) {
      updateData.description = String(description).trim().slice(0, 4000);
    }

    if (price !== undefined && price !== null && price !== '') {
      const parsedPrice = Number(price);
      if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
        return res.status(400).json({ error: 'El precio ingresado no es válido.' });
      }
      if (product.type === 'PRODUCTO' && parsedPrice <= 0) {
        return res.status(400).json({ error: 'El precio del producto debe ser mayor a 0.' });
      }
      updateData.price = parsedPrice;
    }

    if (currency !== undefined) {
      const validCurrency = normalizeCurrency(currency);
      if (!validCurrency) {
        return res.status(400).json({ error: 'Moneda no válida. Seleccioná ARS o USD.' });
      }
      updateData.currency = validCurrency;
    }

    if (deliveryMode !== undefined) {
      const validDeliveryMode = normalizeDeliveryMode(deliveryMode);
      if (!validDeliveryMode) {
        return res.status(400).json({ error: 'Modalidad de entrega no válida.' });
      }
      updateData.deliveryMode = validDeliveryMode;
    }

    if (images !== undefined) {
      updateData.images = normalizeImagesArray(images);
    }

    if (categoryId !== undefined && categoryId) {
      updateData.category = { connect: { id: String(categoryId) } };
    }

    if (condition !== undefined) updateData.condition = normalizeCondition(condition);
    if (brand !== undefined) updateData.brand = brand ? String(brand).trim().slice(0, 80) : null;
    if (model !== undefined) updateData.model = model ? String(model).trim().slice(0, 80) : null;
    if (year !== undefined) {
      const parsed = year ? parseInt(String(year), 10) : null;
      updateData.year = parsed && Number.isFinite(parsed) ? parsed : null;
    }
    if (mileage !== undefined) {
      const parsed = mileage !== null && mileage !== '' ? parseInt(String(mileage), 10) : null;
      updateData.mileage = parsed !== null && Number.isFinite(parsed) ? parsed : null;
    }
    if (suggestedCategory !== undefined) {
      updateData.suggestedCategory = suggestedCategory
        ? String(suggestedCategory).trim().slice(0, 100)
        : null;
    }

    const updatedProduct = await prisma.product.update({
      where: { id },
      data: updateData,
    });

    return res.json(updatedProduct);
  } catch (error) {
    console.error('Error actualizando producto:', error);
    return res.status(500).json({ error: 'Error al actualizar producto.' });
  }
};

// --- MÓDULO DE PREGUNTAS Y RESPUESTAS (Q&A) ---

export const askQuestion = async (req: AuthRequest, res: Response) => {
  try {
    const { id: productId } = req.params;
    const { content } = req.body;
    const askerId = req.userId;

    if (!askerId) return res.status(401).json({ error: 'Debes iniciar sesión para preguntar.' });
    if (!content || String(content).trim().length < 5)
      return res.status(400).json({ error: 'La pregunta es muy corta.' });

    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { store: { select: { ownerId: true } } },
    });
    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
    if (product.store.ownerId === askerId)
      return res.status(400).json({ error: 'No puedes preguntarte a ti mismo.' });

    const newQuestion = await prisma.question.create({
      data: {
        content: String(content).trim().slice(0, 800),
        productId,
        askerId,
      },
      include: { asker: { select: { name: true } } },
    });

    return res.status(201).json(newQuestion);
  } catch (error) {
    console.error('Error creando pregunta:', error);
    return res.status(500).json({ error: 'Error al enviar la pregunta.' });
  }
};

export const answerQuestion = async (req: AuthRequest, res: Response) => {
  try {
    const { id: questionId } = req.params;
    const { answer } = req.body;
    const userId = req.userId;

    if (!answer || String(answer).trim().length < 2)
      return res.status(400).json({ error: 'La respuesta es inválida.' });

    const question = await prisma.question.findUnique({
      where: { id: questionId },
      include: { product: { include: { store: { select: { ownerId: true } } } } },
    });

    if (!question) return res.status(404).json({ error: 'Pregunta no encontrada.' });
    if (question.product.store.ownerId !== userId)
      return res.status(403).json({ error: 'Solo el dueño de la tienda puede responder.' });
    if (question.answer) return res.status(400).json({ error: 'Esta pregunta ya fue respondida.' });

    const updatedQuestion = await prisma.question.update({
      where: { id: questionId },
      data: {
        answer: String(answer).trim().slice(0, 1200),
        answeredAt: new Date(),
        isReadByAsker: false,
      },
    });

    return res.json(updatedQuestion);
  } catch (error) {
    console.error('Error respondiendo pregunta:', error);
    return res.status(500).json({ error: 'Error al enviar la respuesta.' });
  }
};