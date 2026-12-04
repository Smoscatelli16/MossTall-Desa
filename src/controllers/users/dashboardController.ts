// src/controllers/users/dashboardController.ts
import { Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

export const getDashboard = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Usuario no identificado.' });

    const [
      metricsByState,
      purchases,
      sales,
      pendingQuestions,
      answersReceived,
      pendingReviews,
    ] = await Promise.all([
      prisma.transaction.groupBy({
        by: ['state'],
        where: {
          sellerId: userId,
          state: { in: ['PAID_HELD', 'DISPUTED', 'FUNDS_RELEASED'] },
        },
        _sum: { sellerFinalAmount: true },
      }),
      prisma.transaction.findMany({
        where: { buyerId: userId, deletedByBuyer: false },
        take: 20,
        include: {
          product: { select: { title: true, price: true, images: true, id: true, type: true } },
          seller: { select: { name: true, email: true } },
          review: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.transaction.findMany({
        where: { sellerId: userId, deletedBySeller: false },
        take: 20,
        include: {
          product: { select: { title: true, price: true, images: true, id: true, type: true } },
          buyer: { select: { name: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.question.findMany({
        where: { product: { store: { ownerId: userId } }, answer: null },
        take: 30,
        include: {
          product: { select: { title: true, id: true, images: true } },
          asker: { select: { name: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.question.findMany({
        where: { askerId: userId, answer: { not: null }, isReadByAsker: false },
        take: 30,
        include: {
          product: { select: { title: true, id: true, images: true } },
          asker: { select: { name: true } },
        },
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.transaction.findMany({
        where: { buyerId: userId, state: 'FUNDS_RELEASED', review: null },
        take: 15,
        include: {
          seller: { select: { id: true, name: true } },
          product: { select: { title: true } },
        },
        orderBy: { updatedAt: 'desc' },
      }),
    ]);

    let retained = 0;
    let released = 0;
    for (const row of metricsByState) {
      const amount = Number(row._sum.sellerFinalAmount || 0);
      if (row.state === 'PAID_HELD' || row.state === 'DISPUTED') {
        retained += amount;
      } else if (row.state === 'FUNDS_RELEASED') {
        released += amount;
      }
    }

    return res.json({
      metrics: { retained, released },
      orders: { purchases, sales },
      notifications: { pendingQuestions, answersReceived, pendingReviews },
    });
  } catch (error) {
    console.error('Error en dashboard:', error);
    return res.status(500).json({ error: 'Error al cargar el panel.' });
  }
};

export const getMyNeeds = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const needs = await prisma.needListing.findMany({
      where: { userId },
      take: 50,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        userId: true,
        title: true,
        description: true,
        estimatedBudget: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return res.json(needs);
  } catch (error) {
    console.error('Error fetching my needs:', error);
    return res.status(500).json({ error: 'Error al cargar pedidos del Mercado Inverso.' });
  }
};