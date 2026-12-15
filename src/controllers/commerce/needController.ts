// src/controllers/commerce/needController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { Resend } from 'resend';
import { triggerNeedNlpAnalysis } from '../../services/needNlpService';
import { notifyUser } from '../../services/notificationService';

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;
const NEED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const isReverseMarketEmailAlertsEnabled = (): boolean =>
  process.env.ENABLE_REVERSE_MARKET_EMAIL_ALERTS === 'true';

const escapeHtml = (raw: string): string => {
  const amp = String.fromCharCode(38);
  const map: Record<string, string> = {
    [amp]: amp + 'amp;',
    [String.fromCharCode(60)]: amp + 'lt;',
    [String.fromCharCode(62)]: amp + 'gt;',
    [String.fromCharCode(34)]: amp + 'quot;',
    [String.fromCharCode(39)]: amp + '#39;',
  };
  return raw.replace(/[&<>"']/g, (ch) => map[ch] || ch);
};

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

    const now = new Date();
    const expiresAt = new Date(now.getTime() + NEED_TTL_MS);

    const newNeed = await prisma.needListing.create({
      data: {
        title: cleanTitle,
        description: cleanDescription,
        estimatedBudget: parsedBudget,
        userId,
        lastActivityAt: now,
        expiresAt,
      },
      select: {
        id: true,
        userId: true,
        title: true,
        description: true,
        estimatedBudget: true,
        status: true,
        lastActivityAt: true,
        expiresAt: true,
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
    const now = new Date();
    const cutoff = new Date(now.getTime() - NEED_TTL_MS);

    const needs = await prisma.needListing.findMany({
      where: {
        status: 'OPEN',
        OR: [{ expiresAt: { gt: now } }, { expiresAt: null, lastActivityAt: { gt: cutoff } }],
      },
      take: 60,
      select: {
        id: true,
        userId: true,
        title: true,
        description: true,
        estimatedBudget: true,
        status: true,
        lastActivityAt: true,
        expiresAt: true,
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

export const getMyNeeds = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const myNeeds = await prisma.needListing.findMany({
      where: { userId },
      take: 40,
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        title: true,
        description: true,
        estimatedBudget: true,
        status: true,
        lastActivityAt: true,
        expiresAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json(myNeeds);
  } catch (error) {
    console.error('Error al obtener mis búsquedas:', error);
    res.status(500).json({ error: 'Error interno al consultar tus búsquedas.' });
  }
};

export const renewNeed = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.userId;
    const needId = String(req.params.id || '').trim();
    if (!userId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }
    if (!needId) {
      res.status(400).json({ error: 'Identificador inválido.' });
      return;
    }

    const existing = await prisma.needListing.findUnique({
      where: { id: needId },
      select: { id: true, userId: true, status: true },
    });

    if (!existing) {
      res.status(404).json({ error: 'Búsqueda no encontrada.' });
      return;
    }
    if (existing.userId !== userId) {
      res.status(403).json({ error: 'No tenés permiso para reactivar esta búsqueda.' });
      return;
    }
    if (existing.status === 'FULFILLED') {
      res.status(409).json({ error: 'Esta búsqueda ya fue completada con una compra.' });
      return;
    }

    const now = new Date();
    const nextExpiry = new Date(now.getTime() + NEED_TTL_MS);

    const renewed = await prisma.needListing.update({
      where: { id: existing.id },
      data: {
        status: 'OPEN',
        lastActivityAt: now,
        expiresAt: nextExpiry,
      },
      select: {
        id: true,
        title: true,
        status: true,
        lastActivityAt: true,
        expiresAt: true,
      },
    });

    res.json({
      message: 'Búsqueda reactivada por 30 días más en el tablón.',
      need: renewed,
    });
  } catch (error) {
    console.error('Error reactivando búsqueda:', error);
    res.status(500).json({ error: 'Error interno al reactivar la búsqueda.' });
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
      if (need.userId !== buyerId) {
        throw new Error('Solo el creador del pedido puede aceptar una oferta.');
      }
      if (need.status !== 'OPEN') throw new Error('Esta solicitud ya fue cerrada o completada.');

      await tx.needListing.update({
        where: { id: need.id },
        data: { status: 'FULFILLED', lastActivityAt: new Date() },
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

      return { transaction, needTitle: need.title };
    });

    notifyUser({
      userId: String(sellerId),
      type: 'REVERSE_MARKET_OFFER',
      title: 'Oferta aceptada en Mercado Inverso',
      body: `Aceptaron tu propuesta por "${result.needTitle}" ($${amount.toLocaleString('es-AR')}).`,
      link: `/chat/${result.transaction.id}`,
    });

    res.status(200).json({
      message: 'Acuerdo cerrado exitosamente. Transacción generada en el Fideicomiso.',
      transaction: result.transaction,
    });
  } catch (error: any) {
    console.error('Error puenteando mercado inverso:', error);
    res.status(400).json({ error: error.message || 'Error interno al procesar el acuerdo.' });
  }
};