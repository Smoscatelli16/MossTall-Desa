// src/controllers/commerce/needController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { Resend } from 'resend';
import { triggerNeedNlpAnalysis } from '../../services/needNlpService';

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

export const createNeed = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { title, description, estimatedBudget, categoryId } = req.body;
    const userId = req.userId;

    if (!userId) {
      res.status(401).json({ error: 'No autorizado' });
      return;
    }

    if (!title || !description) {
      res.status(400).json({ error: 'El título y la descripción son obligatorios' });
      return;
    }

    const newNeed = await prisma.needListing.create({
      data: {
        title: String(title).trim(),
        description: String(description).trim(),
        estimatedBudget: estimatedBudget ? Number(estimatedBudget) : null,
        userId,
      },
      select: {
        id: true,
        userId: true,
        title: true,
        description: true,
        estimatedBudget: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        user: {
          select: {
            id: true,
            name: true,
            addresses: {
              take: 1,
              orderBy: { createdAt: 'desc' },
              select: { city: true, province: true },
            },
          },
        },
      },
    });

    triggerNeedNlpAnalysis({
      needId: newNeed.id,
      userId,
      title,
      description,
      categoryId: categoryId || null,
    });

    try {
      if (resend) {
        const potentialStores = await prisma.store.findMany({
          where: {
            ownerId: { not: userId },
          },
          include: { owner: true },
          take: 5,
          orderBy: { createdAt: 'desc' },
        });

        for (const store of potentialStores) {
          if (store.owner.email) {
            resend.emails
              .send({
                from: 'Mission Vende <onboarding@resend.dev>',
                to: store.owner.email,
                subject: '🔥 ¡Nueva oportunidad de venta en Mercado Inverso!',
                html: `
                  <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto;">
                    <h3 style="color: #1a237e;">Hola ${store.owner.name || store.name},</h3>
                    <p>Un comprador en Mission Vende acaba de publicar una solicitud en el tablón:</p>
                    <div style="background-color: #f8fafc; padding: 15px; border-left: 4px solid #1a237e; margin: 20px 0;">
                      <strong>${title}</strong><br/>
                      <p style="color: #64748b;">${description}</p>
                      <p style="margin-top: 10px; font-weight: bold;">💰 Presupuesto estimado: $${estimatedBudget || 'A convenir'}</p>
                    </div>
                    <p>Ingresá al Mercado Inverso para ver los detalles y enviarle tu propuesta antes que la competencia.</p>
                    <a href="https://mosstall-frontend.vercel.app/se-busca" style="display: inline-block; background-color: #1a237e; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold;">Hacer una oferta</a>
                  </div>
                `,
              })
              .catch((e) => console.error('Error enviando email de matchmaking:', e));
          }
        }
      }
    } catch (matchError) {
      console.error('Error silencioso en algoritmo de matchmaking:', matchError);
    }

    res.status(201).json(newNeed);
  } catch (error) {
    console.error('Error al crear necesidad:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
};

export const getOpenNeeds = async (req: Request, res: Response): Promise<void> => {
  try {
    const needs = await prisma.needListing.findMany({
      where: {
        status: 'OPEN',
      },
      select: {
        id: true,
        userId: true,
        title: true,
        description: true,
        estimatedBudget: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        user: {
          select: {
            id: true,
            name: true,
            addresses: {
              take: 1,
              orderBy: { createdAt: 'desc' },
              select: { city: true, province: true },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    res.status(200).json(needs);
  } catch (error) {
    console.error('Error al obtener necesidades:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
};

export const acceptNeedOffer = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const buyerId = req.userId;
    const { needId, sellerId, agreedAmount } = req.body;

    if (!buyerId || !needId || !sellerId || !agreedAmount) {
      res.status(400).json({ error: 'Faltan datos para concretar el acuerdo.' });
      return;
    }

    const result = await prisma.$transaction(async (tx) => {
      const need = await tx.needListing.findUnique({ where: { id: needId } });
      if (!need) throw new Error('Necesidad no encontrada en el sistema.');
      if (need.userId !== buyerId)
        throw new Error('Solo el creador del pedido puede aceptar una oferta.');
      if (need.status !== 'OPEN') throw new Error('Esta solicitud ya fue cerrada o completada.');

      await tx.needListing.update({
        where: { id: needId },
        data: { status: 'FULFILLED' },
      });

      const amount = Number(agreedAmount);
      const platformFee = amount * 0.05;
      const sellerPayout = amount - platformFee;

      const transaction = await tx.transaction.create({
        data: {
          buyerId,
          sellerId,
          amount,
          platformFee,
          sellerPayout,
          state: 'PENDING',
          paymentGateway: 'MERCADO_PAGO',
        },
      });

      return transaction;
    });

    res.status(200).json({
      message: 'Acuerdo cerrado exitosamente. Transacción generada en el Fideicomiso.',
      transaction: result,
    });
  } catch (error: any) {
    console.error('Error puenteando mercado inverso:', error);
    res.status(400).json({ error: error.message || 'Error interno al procesar el acuerdo.' });
  }
};