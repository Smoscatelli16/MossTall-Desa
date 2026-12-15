// src/controllers/notifications/notificationController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { getPublicVapidKey } from '../../services/notificationService';

export const getVapidPublicKey = (_req: Request, res: Response): void => {
  const publicKey = getPublicVapidKey();
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json({
    enabled: Boolean(publicKey),
    publicKey,
  });
};

export const getMyNotifications = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const rawLimit = Number(req.query.limit);
    const take =
      Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 50) : 20;
    const onlyUnread = String(req.query.unreadOnly || '').toLowerCase() === 'true';

    const where = {
      userId,
      ...(onlyUnread ? { readAt: null } : {}),
    };

    const [items, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take,
        select: {
          id: true,
          type: true,
          title: true,
          body: true,
          link: true,
          readAt: true,
          createdAt: true,
        },
      }),
      prisma.notification.count({
        where: { userId, readAt: null },
      }),
    ]);

    res.setHeader('Cache-Control', 'no-store');
    res.json({ notifications: items, unreadCount });
  } catch (error) {
    console.error('❌ [NotificationController]: Error cargando notificaciones:', error);
    res.status(500).json({ error: 'Error al cargar tus notificaciones.' });
  }
};

export const markNotificationAsRead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.userId;
    const notificationId = String(req.params.id || '').trim();
    if (!userId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }
    if (!notificationId) {
      res.status(400).json({ error: 'Identificador inválido.' });
      return;
    }

    const updated = await prisma.notification.updateMany({
      where: { id: notificationId, userId, readAt: null },
      data: { readAt: new Date() },
    });

    res.json({ updated: updated.count > 0 });
  } catch (error) {
    console.error('❌ [NotificationController]: Error marcando notificación:', error);
    res.status(500).json({ error: 'Error al actualizar notificación.' });
  }
};

export const markAllNotificationsAsRead = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const result = await prisma.notification.updateMany({
      where: { userId, readAt: null },
      data: { readAt: new Date() },
    });

    res.json({ markedCount: result.count });
  } catch (error) {
    console.error('❌ [NotificationController]: Error marcando todas:', error);
    res.status(500).json({ error: 'Error al marcar notificaciones como leídas.' });
  }
};

export const subscribePushNotifications = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const { endpoint, keys } = req.body as {
      endpoint?: unknown;
      keys?: { p256dh?: unknown; auth?: unknown };
    };

    const cleanEndpoint = typeof endpoint === 'string' ? endpoint.trim() : '';
    const cleanP256dh = typeof keys?.p256dh === 'string' ? keys.p256dh.trim() : '';
    const cleanAuth = typeof keys?.auth === 'string' ? keys.auth.trim() : '';

    if (
      !cleanEndpoint ||
      !/^https:\/\/.+/i.test(cleanEndpoint) ||
      cleanEndpoint.length > 1000 ||
      !cleanP256dh ||
      cleanP256dh.length > 300 ||
      !cleanAuth ||
      cleanAuth.length > 200
    ) {
      res.status(400).json({ error: 'Suscripción Web Push inválida.' });
      return;
    }

    const userAgent =
      typeof req.headers['user-agent'] === 'string'
        ? req.headers['user-agent'].slice(0, 240)
        : null;

    await prisma.pushSubscription.upsert({
      where: { endpoint: cleanEndpoint },
      update: {
        userId,
        p256dh: cleanP256dh,
        auth: cleanAuth,
        userAgent,
      },
      create: {
        userId,
        endpoint: cleanEndpoint,
        p256dh: cleanP256dh,
        auth: cleanAuth,
        userAgent,
      },
    });

    res.status(201).json({ subscribed: true });
  } catch (error) {
    console.error('❌ [NotificationController]: Error registrando PushSubscription:', error);
    res.status(500).json({ error: 'Error al registrar suscripción push.' });
  }
};

export const unsubscribePushNotifications = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const cleanEndpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
    if (!cleanEndpoint) {
      res.status(400).json({ error: 'Endpoint requerido.' });
      return;
    }

    await prisma.pushSubscription.deleteMany({
      where: { userId, endpoint: cleanEndpoint },
    });

    res.json({ unsubscribed: true });
  } catch (error) {
    console.error('❌ [NotificationController]: Error desuscribiendo Push:', error);
    res.status(500).json({ error: 'Error al desactivar notificaciones push.' });
  }
};