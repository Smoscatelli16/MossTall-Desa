// src/services/productSearchService.ts
import { ListingType, Prisma, ProductCondition } from '@prisma/client';
import prisma from '../lib/prisma';
import { resolveCategoryBranchIds } from '../controllers/stores/categoryController';
import { normalizeSearchText, scoreFuzzyTermAgainstWords } from '../utils/fuzzySearch';

const ALLOWED_LISTING_TYPES: ListingType[] = ['PRODUCTO', 'SERVICIO', 'INFOPRODUCTO'];
const ALLOWED_CONDITIONS: ProductCondition[] = ['NUEVO', 'USADO', 'REACONDICIONADO'];

export const normalizeProductCondition = (rawCond: unknown): ProductCondition | null => {
  if (!rawCond) return null;
  const upper = String(rawCond).trim().toUpperCase() as ProductCondition;
  return ALLOWED_CONDITIONS.includes(upper) ? upper : null;
};

export const PUBLIC_PRODUCT_INCLUDE = {
  store: {
    select: {
      id: true,
      name: true,
      logoUrl: true,
      type: true,
      ownerId: true,
      isMerchantVerified: true,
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

export interface PublicProductSearchParams {
  search?: unknown;
  categoryId?: unknown;
  minPrice?: unknown;
  maxPrice?: unknown;
  sort?: unknown;
  condition?: unknown;
  brand?: unknown;
  minYear?: unknown;
  maxYear?: unknown;
  maxKm?: unknown;
  page?: unknown;
  type?: unknown;
  currency?: unknown;
}

const findFuzzyMatchedProductIds = async (params: {
  rawSearch: string;
  terms: string[];
  baseWhere: Prisma.ProductWhereInput;
  branchIds: string[] | null;
  parsedTypes: ListingType[];
  upperCurrency: 'ARS' | 'USD' | null;
  minPrice: number | null;
  maxPrice: number | null;
  validCond: ProductCondition | null;
  brandFilter: string | null;
  minYear: number | null;
  maxYear: number | null;
  maxKm: number | null;
}): Promise<string[]> => {
  const {
    rawSearch,
    terms,
    baseWhere,
    branchIds,
    parsedTypes,
    upperCurrency,
    minPrice,
    maxPrice,
    validCond,
    brandFilter,
    minYear,
    maxYear,
    maxKm,
  } = params;

  try {
    const conditions: Prisma.Sql[] = [
      Prisma.sql`p."status" = 'DISPONIBLE'`,
      Prisma.sql`p."stock" > 0`,
      Prisma.sql`s."isMerchantVerified" = true`,
    ];

    if (branchIds && branchIds.length > 0) {
      conditions.push(Prisma.sql`p."categoryId" IN (${Prisma.join(branchIds)})`);
    }
    if (parsedTypes.length > 0) {
      conditions.push(Prisma.sql`p."type"::text IN (${Prisma.join(parsedTypes)})`);
    }
    if (upperCurrency) {
      conditions.push(Prisma.sql`p."currency"::text = ${upperCurrency}`);
    }
    if (minPrice !== null) {
      conditions.push(Prisma.sql`p."price" >= ${minPrice}`);
    }
    if (maxPrice !== null) {
      conditions.push(Prisma.sql`p."price" <= ${maxPrice}`);
    }
    if (validCond) {
      conditions.push(Prisma.sql`p."condition"::text = ${validCond}`);
    }
    if (brandFilter) {
      conditions.push(Prisma.sql`p."brand" ILIKE ${`%${brandFilter}%`}`);
    }
    if (minYear !== null) {
      conditions.push(Prisma.sql`p."year" >= ${minYear}`);
    }
    if (maxYear !== null) {
      conditions.push(Prisma.sql`p."year" <= ${maxYear}`);
    }
    if (maxKm !== null) {
      conditions.push(Prisma.sql`p."mileage" <= ${maxKm}`);
    }

    const whereSql = Prisma.join(conditions, ' AND ');
    const queryRows = await prisma.$queryRaw<Array<{ id: string; sim: number }>>(Prisma.sql`
      SELECT
        p."id",
        GREATEST(
          similarity(unaccent(lower(p."title")), unaccent(lower(${rawSearch}))),
          similarity(
            unaccent(lower(COALESCE(p."brand", '') || ' ' || COALESCE(p."model", ''))),
            unaccent(lower(${rawSearch}))
          )
        ) AS sim
      FROM "Product" p
      INNER JOIN "Store" s ON s."id" = p."storeId"
      WHERE ${whereSql}
        AND GREATEST(
          similarity(unaccent(lower(p."title")), unaccent(lower(${rawSearch}))),
          similarity(
            unaccent(lower(COALESCE(p."brand", '') || ' ' || COALESCE(p."model", ''))),
            unaccent(lower(${rawSearch}))
          )
        ) >= 0.22
      ORDER BY sim DESC, p."createdAt" DESC
      LIMIT 60
    `);

    return queryRows.map((row) => row.id);
  } catch {
    const candidates = await prisma.product.findMany({
      where: baseWhere,
      orderBy: { createdAt: 'desc' },
      take: 120,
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

    fuzzyScored.sort((a, b) => b.score - a.score);
    return fuzzyScored.slice(0, 60).map((item) => item.id);
  }
};

export const searchPublicProductsCatalog = async (query: PublicProductSearchParams) => {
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
  } = query;

  const baseWhere: Prisma.ProductWhereInput = {
    status: 'DISPONIBLE',
    stock: { gt: 0 },
    store: { isMerchantVerified: true },
  };

  let resolvedBranchIds: string[] | null = null;
  if (categoryId && String(categoryId).trim() !== '') {
    resolvedBranchIds = await resolveCategoryBranchIds(String(categoryId).trim());
    baseWhere.categoryId = { in: resolvedBranchIds };
  }

  let parsedTypes: ListingType[] = [];
  if (type) {
    parsedTypes = String(type)
      .split(',')
      .map((t) => t.trim().toUpperCase() as ListingType)
      .filter((t) => ALLOWED_LISTING_TYPES.includes(t));
    if (parsedTypes.length > 0) baseWhere.type = { in: parsedTypes };
  }

  let validUpperCurrency: 'ARS' | 'USD' | null = null;
  if (currency) {
    const upperCurrency = String(currency).trim().toUpperCase();
    if (upperCurrency === 'ARS' || upperCurrency === 'USD') {
      validUpperCurrency = upperCurrency;
      baseWhere.currency = upperCurrency;
    }
  }

  const parsedMinPrice = minPrice !== undefined && minPrice !== '' ? Number(minPrice) : null;
  const parsedMaxPrice = maxPrice !== undefined && maxPrice !== '' ? Number(maxPrice) : null;
  const validMinPrice =
    parsedMinPrice !== null && Number.isFinite(parsedMinPrice) && parsedMinPrice >= 0
      ? parsedMinPrice
      : null;
  const validMaxPrice =
    parsedMaxPrice !== null && Number.isFinite(parsedMaxPrice) && parsedMaxPrice >= 0
      ? parsedMaxPrice
      : null;

  if (validMinPrice !== null || validMaxPrice !== null) {
    baseWhere.price = {};
    if (validMinPrice !== null) baseWhere.price.gte = validMinPrice;
    if (validMaxPrice !== null) baseWhere.price.lte = validMaxPrice;
  }

  const validCond = normalizeProductCondition(condition);
  if (validCond) baseWhere.condition = validCond;

  const validBrand = brand && String(brand).trim() ? String(brand).trim().slice(0, 60) : null;
  if (validBrand) {
    baseWhere.brand = { contains: validBrand, mode: 'insensitive' };
  }

  const parsedMinYear = minYear !== undefined && minYear !== '' ? Number(minYear) : null;
  const parsedMaxYear = maxYear !== undefined && maxYear !== '' ? Number(maxYear) : null;
  const validMinYear =
    parsedMinYear !== null && Number.isFinite(parsedMinYear) ? Math.floor(parsedMinYear) : null;
  const validMaxYear =
    parsedMaxYear !== null && Number.isFinite(parsedMaxYear) ? Math.floor(parsedMaxYear) : null;

  if (validMinYear !== null || validMaxYear !== null) {
    baseWhere.year = {};
    if (validMinYear !== null) baseWhere.year.gte = validMinYear;
    if (validMaxYear !== null) baseWhere.year.lte = validMaxYear;
  }

  const parsedMaxKm = maxKm !== undefined && maxKm !== '' ? Number(maxKm) : null;
  const validMaxKm =
    parsedMaxKm !== null && Number.isFinite(parsedMaxKm) && parsedMaxKm >= 0
      ? Math.floor(parsedMaxKm)
      : null;
  if (validMaxKm !== null) {
    baseWhere.mileage = { lte: validMaxKm };
  }

  let orderBy: Prisma.ProductOrderByWithRelationInput = { createdAt: 'desc' };
  if (sort === 'price_asc') orderBy = { price: 'asc' };
  if (sort === 'price_desc') orderBy = { price: 'desc' };
  if (sort === 'oldest') orderBy = { createdAt: 'asc' };

  const rawPage = Number(page);
  const currentPage =
    Number.isFinite(rawPage) && rawPage >= 1 ? Math.min(Math.floor(rawPage), 500) : 1;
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

  if (terms.length > 0 && exactTotal < 5) {
    const matchedIds = await findFuzzyMatchedProductIds({
      rawSearch,
      terms,
      baseWhere,
      branchIds: resolvedBranchIds,
      parsedTypes,
      upperCurrency: validUpperCurrency,
      minPrice: validMinPrice,
      maxPrice: validMaxPrice,
      validCond,
      brandFilter: validBrand,
      minYear: validMinYear,
      maxYear: validMaxYear,
      maxKm: validMaxKm,
    });

    if (matchedIds.length > exactTotal) {
      const fuzzyTotal = matchedIds.length;
      const isExplicitSort = sort === 'price_asc' || sort === 'price_desc' || sort === 'oldest';

      if (isExplicitSort) {
        const sortedFuzzyProducts = await prisma.product.findMany({
          where: { id: { in: matchedIds }, store: { isMerchantVerified: true } },
          orderBy,
          take,
          skip,
          include: PUBLIC_PRODUCT_INCLUDE,
        });

        return {
          products: sortedFuzzyProducts,
          pagination: {
            currentPage,
            totalPages: Math.ceil(fuzzyTotal / take),
            totalItems: fuzzyTotal,
          },
        };
      }

      const pageIds = matchedIds.slice(skip, skip + take);
      const fetched = pageIds.length
        ? await prisma.product.findMany({
            where: { id: { in: pageIds }, store: { isMerchantVerified: true } },
            include: PUBLIC_PRODUCT_INCLUDE,
          })
        : [];
      const byId = new Map(fetched.map((p) => [p.id, p]));
      const orderedProducts = pageIds.map((id) => byId.get(id)).filter(Boolean);

      return {
        products: orderedProducts,
        pagination: {
          currentPage,
          totalPages: Math.ceil(fuzzyTotal / take),
          totalItems: fuzzyTotal,
        },
      };
    }
  }

  return {
    products: exactProducts,
    pagination: {
      currentPage,
      totalPages: Math.ceil(exactTotal / take),
      totalItems: exactTotal,
    },
  };
};