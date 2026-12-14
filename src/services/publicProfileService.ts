// src/services/publicProfileService.ts
import prisma from '../lib/prisma';

export const fetchPublicProfileWithStoreMetrics = async (
  userId: string,
  viewerUserId?: string | null
) => {
  const isOwnerViewingSelf = Boolean(viewerUserId && viewerUserId === userId);

  const [user, completedTransactions, storeLinkedReviews] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        avatarUrl: true,
        ratingAverage: true,
        totalReviews: true,
        createdAt: true,
        professionalProfile: {
          select: {
            profession: true,
            biography: true,
            experienceYears: true,
            education: true,
            portfolioImages: true,
            certifications: true,
          },
        },
        reviewsReceived: {
          take: 25,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            rating: true,
            comment: true,
            createdAt: true,
            reviewer: { select: { name: true, avatarUrl: true } },
            transaction: {
              select: {
                product: {
                  select: {
                    storeId: true,
                    store: { select: { name: true } },
                  },
                },
              },
            },
          },
        },
        stores: {
          // TASK 65B.2: Terceros solo ven tiendas verificadas KYC; el propietario ve todas las suyas
          where: isOwnerViewingSelf ? {} : { isMerchantVerified: true },
          orderBy: { createdAt: 'asc' },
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
            address: {
              select: {
                city: true,
                province: true,
              },
            },
            products: {
              where: { status: 'DISPONIBLE', stock: { gt: 0 } },
              orderBy: { createdAt: 'desc' },
              take: 40,
              select: {
                id: true,
                title: true,
                description: true,
                price: true,
                currency: true,
                type: true,
                status: true,
                images: true,
                condition: true,
                brand: true,
                model: true,
                year: true,
                mileage: true,
                createdAt: true,
                category: { select: { id: true, name: true, slug: true } },
              },
            },
          },
        },
      },
    }),
    prisma.transaction.findMany({
      where: {
        sellerId: userId,
        state: 'FUNDS_RELEASED',
        productId: { not: null },
      },
      take: 500,
      select: {
        product: {
          select: {
            storeId: true,
            type: true,
          },
        },
      },
    }),
    prisma.review.findMany({
      where: { reviewedId: userId },
      take: 250,
      select: {
        rating: true,
        transaction: {
          select: {
            product: {
              select: {
                storeId: true,
              },
            },
          },
        },
      },
    }),
  ]);

  if (!user) return null;

  const salesByStore = new Map<string, { products: number; services: number; total: number }>();
  for (const tx of completedTransactions) {
    const sId = tx.product?.storeId;
    if (!sId) continue;
    const entry = salesByStore.get(sId) || { products: 0, services: 0, total: 0 };
    if (tx.product?.type === 'SERVICIO') {
      entry.services += 1;
    } else {
      entry.products += 1;
    }
    entry.total += 1;
    salesByStore.set(sId, entry);
  }

  const reviewsByStore = new Map<string, { sum: number; count: number }>();
  for (const rev of storeLinkedReviews) {
    const sId = rev.transaction?.product?.storeId;
    if (!sId) continue;
    const entry = reviewsByStore.get(sId) || { sum: 0, count: 0 };
    entry.sum += rev.rating;
    entry.count += 1;
    reviewsByStore.set(sId, entry);
  }

  const enrichedStores = user.stores.map((store) => {
    const txStats = salesByStore.get(store.id) || { products: 0, services: 0, total: 0 };
    const revStats = reviewsByStore.get(store.id) || { sum: 0, count: 0 };

    const effectiveTotalReviews = Math.max(store.totalReviews || 0, revStats.count);
    const effectiveRatingAverage =
      revStats.count > 0
        ? Math.round((revStats.sum / revStats.count) * 10) / 10
        : Number(store.ratingAverage || 0);
    const effectiveTotalSales = Math.max(store.totalSales || 0, txStats.total);
    const completedProductSales =
      store.type === 'SERVICE_PROFESSIONAL'
        ? txStats.products
        : Math.max(txStats.products, effectiveTotalSales - txStats.services);
    const completedServicesCount =
      store.type === 'SERVICE_PROFESSIONAL'
        ? Math.max(txStats.services, effectiveTotalSales)
        : txStats.services;

    return {
      ...store,
      isOwnerPreview: isOwnerViewingSelf && !store.isMerchantVerified,
      effectiveRatingAverage,
      effectiveTotalReviews,
      effectiveTotalSales,
      completedProductSales,
      completedServicesCount,
      activeListingsCount: store.products.length,
      products: store.products.map((prod) => ({
        ...prod,
        store: {
          id: store.id,
          name: store.name,
          logoUrl: store.logoUrl,
          type: store.type,
          isMerchantVerified: store.isMerchantVerified,
        },
      })),
    };
  });

  return {
    ...user,
    stores: enrichedStores,
  };
};