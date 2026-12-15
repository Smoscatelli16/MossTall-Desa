// src/controllers/admin/adminIntelligenceController.ts
import { Response } from 'express';
import { AnalyticsWindow, IvitCategory } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

interface IntelligenceCacheEntry {
  payload: Record<string, unknown>;
  cachedAt: number;
  expiresAt: number;
}

const DEFAULT_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutos
const parsedTtl = Number(process.env.INTELLIGENCE_CACHE_TTL_MS);
const CACHE_TTL_MS =
  Number.isFinite(parsedTtl) && parsedTtl >= 60_000 ? parsedTtl : DEFAULT_CACHE_TTL_MS;
const MIN_FORCE_REFRESH_COOLDOWN_MS = 60 * 1000; // Mínimo 60s entre recálculos forzados
const MAX_CACHE_ENTRIES = 30;

const intelligenceCache = new Map<string, IntelligenceCacheEntry>();

const setBoundedCache = (key: string, entry: IntelligenceCacheEntry): void => {
  if (intelligenceCache.size >= MAX_CACHE_ENTRIES && !intelligenceCache.has(key)) {
    const oldestKey = intelligenceCache.keys().next().value;
    if (oldestKey) intelligenceCache.delete(oldestKey);
  }
  intelligenceCache.set(key, entry);
};

export const getIntelligenceDashboard = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const windowQuery = String(req.query.windowType || 'DAILY').toUpperCase();
    const categoryQuery = String(req.query.category || 'ALL').toUpperCase();
    const zoneQuery = String(req.query.zone || '').trim().slice(0, 80);
    const wantsForceRefresh = String(req.query.forceRefresh || '') === '1';

    const windowType =
      windowQuery === 'WEEKLY' ? AnalyticsWindow.WEEKLY : AnalyticsWindow.DAILY;

    const validCategories = Object.values(IvitCategory);
    const categoryFilter = validCategories.includes(categoryQuery as IvitCategory)
      ? (categoryQuery as IvitCategory)
      : undefined;

    const cacheKey = `${windowType}:${categoryFilter || 'ALL'}:${zoneQuery.toLowerCase()}`;
    const now = Date.now();
    const cached = intelligenceCache.get(cacheKey);

    const canServeFromCache =
      cached &&
      cached.expiresAt > now &&
      (!wantsForceRefresh || now - cached.cachedAt < MIN_FORCE_REFRESH_COOLDOWN_MS);

    if (canServeFromCache && cached) {
      res.setHeader('X-Intelligence-Cache', 'HIT');
      res.json({
        ...cached.payload,
        cache: {
          hit: true,
          cachedAt: new Date(cached.cachedAt).toISOString(),
          expiresAt: new Date(cached.expiresAt).toISOString(),
        },
      });
      return;
    }

    const [
      ivitSnapshots,
      nlpNeeds,
      liquiditySnapshots,
      topSocialEdges,
      addressTypesGrouped,
      totalSocialEdges,
    ] = await Promise.all([
      prisma.ivitSnapshot.findMany({
        where: {
          windowType,
          ...(categoryFilter ? { category: categoryFilter } : {}),
          ...(zoneQuery ? { zone: { contains: zoneQuery, mode: 'insensitive' } } : {}),
        },
        orderBy: [{ windowStart: 'desc' }, { ivitScore: 'desc' }],
        take: 40,
        select: {
          id: true,
          zone: true,
          category: true,
          windowType: true,
          windowStart: true,
          windowEnd: true,
          signalCount: true,
          baselineAvg: true,
          relativeVolume: true,
          baselineVariation: true,
          ivitScore: true,
          level: true,
        },
      }),
      prisma.needListing.findMany({
        where: {
          sentimentLabel: { not: null },
        },
        orderBy: [{ urgencyScore: 'desc' }, { createdAt: 'desc' }],
        take: 25,
        select: {
          id: true,
          title: true,
          status: true,
          estimatedBudget: true,
          sentimentLabel: true,
          urgencyScore: true,
          detectedTopics: true,
          nlpAnalyzedAt: true,
          createdAt: true,
          user: {
            select: {
              addresses: {
                select: { city: true, reference: true },
                take: 1,
                orderBy: { createdAt: 'desc' },
              },
            },
          },
        },
      }),
      prisma.stateLiquiditySnapshot.findMany({
        orderBy: [{ windowStart: 'desc' }, { variationVsBaseline: 'desc' }],
        take: 25,
        select: {
          id: true,
          municipality: true,
          windowLabel: true,
          cycleType: true,
          isStatePaydayWindow: true,
          windowStart: true,
          windowEnd: true,
          orderCount: true,
          totalVolume: true,
          avgTicket: true,
          relativeVolume: true,
          variationVsBaseline: true,
        },
      }),
      prisma.socialEdge.findMany({
        orderBy: [{ weight: 'desc' }, { lastInteractionAt: 'desc' }],
        take: 15,
        select: {
          id: true,
          sourceUserId: true,
          targetUserId: true,
          weight: true,
          lastInteractionAt: true,
        },
      }),
      prisma.address.groupBy({
        by: ['inferredType'],
        _count: { id: true },
      }),
      prisma.socialEdge.count(),
    ]);

    const addressDistribution = {
      HOME_ADDRESS: 0,
      WORK_ADDRESS: 0,
      OTHER: 0,
      UNCLASSIFIED: 0,
    };

    for (const row of addressTypesGrouped) {
      if (row.inferredType === 'HOME_ADDRESS') addressDistribution.HOME_ADDRESS = row._count.id;
      else if (row.inferredType === 'WORK_ADDRESS') addressDistribution.WORK_ADDRESS = row._count.id;
      else if (row.inferredType === 'OTHER') addressDistribution.OTHER = row._count.id;
      else addressDistribution.UNCLASSIFIED = row._count.id;
    }

    const anonymizedEdges = topSocialEdges.map((edge) => ({
      id: edge.id,
      sourceNode: `USR-${edge.sourceUserId.slice(-6).toUpperCase()}`,
      targetNode: `USR-${edge.targetUserId.slice(-6).toUpperCase()}`,
      weight: edge.weight,
      lastInteractionAt: edge.lastInteractionAt,
    }));

    const formattedNlpNeeds = nlpNeeds.map((need) => ({
      id: need.id,
      title: need.title,
      status: need.status,
      estimatedBudget: need.estimatedBudget,
      sentimentLabel: need.sentimentLabel,
      urgencyScore: need.urgencyScore,
      detectedTopics: need.detectedTopics,
      zone: need.user.addresses[0]?.reference
        ? `${need.user.addresses[0].city} — ${need.user.addresses[0].reference}`
        : need.user.addresses[0]?.city || 'Posadas',
      nlpAnalyzedAt: need.nlpAnalyzedAt,
      createdAt: need.createdAt,
    }));

    const formattedLiquidity = liquiditySnapshots.map((item) => ({
      ...item,
      totalVolume: Number(item.totalVolume),
      avgTicket: Number(item.avgTicket),
    }));

    const payload = {
      posthogDashboardUrl: process.env.POSTHOG_DASHBOARD_URL || 'https://us.posthog.com',
      ivit: {
        windowType,
        records: ivitSnapshots,
      },
      reverseMarketNlp: {
        records: formattedNlpNeeds,
      },
      stateLiquidity: {
        records: formattedLiquidity,
      },
      socialGraph: {
        totalEdges: totalSocialEdges,
        topEdges: anonymizedEdges,
      },
      spatialAddresses: addressDistribution,
    };

    const expiresAt = now + CACHE_TTL_MS;
    setBoundedCache(cacheKey, {
      payload,
      cachedAt: now,
      expiresAt,
    });

    res.setHeader('X-Intelligence-Cache', 'MISS');
    res.json({
      ...payload,
      cache: {
        hit: false,
        cachedAt: new Date(now).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
      },
    });
  } catch (error) {
    console.error('❌ [AdminIntelligenceController]: Error en getIntelligenceDashboard:', error);
    res.status(500).json({ error: 'Error interno al consolidar el tablero de inteligencia.' });
  }
};