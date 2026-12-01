// src/controllers/admin/adminIntelligenceController.ts
import { Response } from 'express';
import { AnalyticsWindow, IvitCategory } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

export const getIntelligenceDashboard = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const windowQuery = String(req.query.windowType || 'DAILY').toUpperCase();
    const categoryQuery = String(req.query.category || 'ALL').toUpperCase();
    const zoneQuery = String(req.query.zone || '').trim();

    const windowType =
      windowQuery === 'WEEKLY' ? AnalyticsWindow.WEEKLY : AnalyticsWindow.DAILY;

    const validCategories = Object.values(IvitCategory);
    const categoryFilter = validCategories.includes(categoryQuery as IvitCategory)
      ? (categoryQuery as IvitCategory)
      : undefined;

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

    res.json({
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
    });
  } catch (error) {
    console.error('❌ [AdminIntelligenceController]: Error en getIntelligenceDashboard:', error);
    res.status(500).json({ error: 'Error interno al consolidar el tablero de inteligencia.' });
  }
};