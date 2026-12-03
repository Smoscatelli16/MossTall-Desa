// src/controllers/commerce/needController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { Resend } from 'resend';
import { triggerNeedNlpAnalysis } from '../../services/needNlpService';

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

// Task 64B.1: Desactivado por defecto para resguardar cuota de correos transaccionales
const isReverseMarketEmailAlertsEnabled = (): boolean =>
  process.env.ENABLE_REVERSE_MARKET_EMAIL_ALERTS === 'true';

const escapeHtml = (raw: string): string =>
  raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Lógica encapsulada para futura suscripción de "cazadores de ofertas" (no bloquea el alta)
const dispatchReverseMarketEmailAlerts = async (params: {
  requesterUserId: string;
  title: string;
  description: string;
  estimatedBudget: number | null;
}): Promise<void> => {
  if (!isReverseMarketEmailAlertsEnabled() || !resend) return;

  try {
    const potentialStores = await prisma.store.findMany({
      where: {
        ownerId: { not: params.requesterUserId },
      },
      select: {
        name: true,
        owner: {
          select: {
            name: true,
            email: true,
          },
        },
      },
      take: 5,
      orderBy: { createdAt: 'desc' },
    });

    const safeTitle = escapeHtml(params.title);
    const safeDescription = escapeHtml(params.description);
    const formattedBudget = params.estimatedBudget
      ? `$${params.estimatedBudget.toLocaleString('es-AR')}`
      : 'A convenir';

    await Promise.allSettled(
      potentialStores
        .filter((store) => Boolean(store.owner.email))
        .map((store) => {
          const safeRecipientName = escapeHtml(store.owner.name || store.name || 'Comercio');
          return resend.emails.send({
            from: 'Mission Vende <onboarding@resend.dev>',
            to: store.owner.email,
            subject: '🔥 ¡Nueva oportunidad de venta en Mercado Inverso!',
            html: `
              <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto;">
                <h3 style="color: #1a237e;">Hola ${safeRecipientName},</h3>
                <p>Un comprador en Mission Vende acaba de publicar una solicitud en el tablón:</p>
                <div style="background-color: #f8fafc; padding: 15px; border-left: 4px solid #1a237e; margin: 20px 0;">
                  <strong>${safeTitle}</strong><br/>
                  <p style="color: #64748b;">${safeDescription}</p>
                  <p style="margin-top: 10px; font-weight: bold;">💰 Presupuesto estimado: ${formattedBudget}</p>
                </div>
                <p>Ingresá al Mercado Inverso para ver los detalles y enviarle tu propuesta antes que la competencia.</p>
                <a href="https://mosstall-frontend.vercel.app/se-busca" style="display: inline-block; background-color: #1a237e; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold;">Hacer una oferta</a>
              </div>
            `,
          });
        })
    );
  } catch (matchError) {
    console.error('Error silencioso en alertas de Mercado Inverso:', matchError);
  }
};

export const createNeed = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { title, description, estimatedBudget, categoryId } = req.body;
    const userId = req.userId;

    if (!userId) {
      res.status(401).json({ error: 'No autorizado' });
      return;
    }

    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 160) : '';
    const cleanDescription =
      typeof description === 'string' ? description.trim().slice(0, 2000) : '';

    if (cleanTitle.length < 3 || cleanDescription.length < 5) {
      res.status(400).json({ error: 'El título y la descripción son obligatorios' });
      return;
    }

    let parsedBudget: number | null = null;
    if (estimatedBudget !== undefined && estimatedBudget !== null && estimatedBudget !== '') {
      const numeric = Number(estimatedBudget);
      if (!Number.isFinite(numeric) || numeric < 0) {
        res.status(400).json({ error: 'El presupuesto estimado no es válido' });
        return;
      }
      parsedBudget = numeric > 0 ? Math.round(numeric * 100) / 100 : null;
    }

    const newNeed = await prisma.needListing.create({
      data: {
        title: cleanTitle,
        description: cleanDescription,
        estimatedBudget: parsedBudget,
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

    // Procesamiento en segundo plano sin agregar latencia a la respuesta HTTP
    triggerNeedNlpAnalysis({
      needId: newNeed.id,
      userId,
      title: cleanTitle,
      description: cleanDescription,
      categoryId: typeof categoryId === 'string' ? categoryId : null,
    });

    void dispatchReverseMarketEmailAlerts({
      requesterUserId: userId,
      title: cleanTitle,
      description: cleanDescription,
      estimatedBudget: parsedBudget,
    });

    res.status(201).json(newNeed);
  } catch (error) {
    console.error('Error al crear necesidad:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
};

export const getOpenNeeds = async (_req: Request, res: Response): Promise<void> => {
  try {
    const needs = await prisma.needListing.findMany({
      where: {
        status: 'OPEN',
      },
      take: 60,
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

    res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=30');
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

    if (!buyerId || !needId || !sellerId || agreedAmount === undefined || agreedAmount === null) {
      res.status(400).json({ error: 'Faltan datos para concretar el acuerdo.' });
      return;
    }

    if (String(sellerId) === buyerId) {
      res.status(400).json({ error: 'No podés aceptar una oferta propia.' });
      return;
    }

    const amount = Number(agreedAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      res.status(400).json({ error: 'El monto acordado debe ser mayor a 0.' });
      return;
    }

    const result = await prisma.$transaction(async (tx) => {
      const need = await tx.needListing.findUnique({ where: { id: String(needId) } });
      if (!need) throw new Error('Necesidad no encontrada en el sistema.');
      if (need.userId !== buyerId)
        throw new Error('Solo el creador del pedido puede aceptar una oferta.');
      if (need.status !== 'OPEN') throw new Error('Esta solicitud ya fue cerrada o completada.');

      await tx.needListing.update({
        where: { id: need.id },
        data: { status: 'FULFILLED' },
      });

      const platformFee = Math.round(amount * 0.05 * 100) / 100;
      const sellerPayout = Math.round((amount - platformFee) * 100) / 100;

      const transaction = await tx.transaction.create({
        data: {
          buyerId,
          sellerId: String(sellerId),
          amount,
          platformFee,
          sellerPayout,
          targetNetAmount: amount,
          grossAmount: amount,
          sellerFinalAmount: sellerPayout,
          isReverseMarket: true,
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