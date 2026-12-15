// src/services/notificationService.ts
import webpush from 'web-push';
import { NotificationType, Prisma } from '@prisma/client';
import prisma from '../lib/prisma';

const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = (process.env.VAPID_SUBJECT || 'mailto:contacto@missionvende.com').trim();

let vapidConfigured = false;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    vapidConfigured = true;
  } catch (err) {
    console.warn('⚠️ [NotificationService]: Claves VAPID inválidas; Web Push desactivado:', err);
  }
}

export const getPublicVapidKey = (): string | null =>
  vapidConfigured && VAPID_PUBLIC_KEY ? VAPID_PUBLIC_KEY : null;

export interface NotifyUserParams {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  link?: string | null;
  metadata?: Prisma.InputJsonValue;
}

const dispatchWebPushToUser = async (params: {
  userId: string;
  title: string;
  body: string;
  link: string;
  notificationId: string;
}): Promise<void> => {
  if (!vapidConfigured) return;

  try {
    const subscriptions = await prisma.pushSubscription.findMany({
      where: { userId: params.userId },
      take: 15,
      select: { id: true, endpoint: true, p256dh: true, auth: true },
    });

    if (subscriptions.length === 0) return;

    const payload = JSON.stringify({
      id: params.notificationId,
      title: params.title,
      body: params.body,
      url: params.link,
    });

    const staleIds: string[] = [];

    await Promise.allSettled(
      subscriptions.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            payload,
            { TTL: 86_400 }
          );
        } catch (pushErr: any) {
          const statusCode = Number(pushErr?.statusCode || 0);
          // TASK 68.3: Limpieza automática de suscripciones vencidas/inválidas (404 / 410 Gone)
          if (statusCode === 404 || statusCode === 410) {
            staleIds.push(sub.id);
          }
        }
      })
    );

    if (staleIds.length > 0) {
      await prisma.pushSubscription
        .deleteMany({ where: { id: { in: staleIds } } })
        .catch(() => {});
    }
  } catch (err) {
    console.warn('⚠️ [NotificationService]: Error despachando Web Push:', err);
  }
};

/**
 * Persiste una notificación in-app y dispara Web Push VAPID de forma asíncrona y no bloqueante.
 */
export const notifyUser = (params: NotifyUserParams): void => {
  const cleanUserId = typeof params.userId === 'string' ? params.userId.trim() : '';
  if (!cleanUserId) return;

  const cleanTitle = String(params.title || '').trim().slice(0, 120);
  const cleanBody = String(params.body || '').trim().slice(0, 400);
  const cleanLink =
    typeof params.link === 'string' && params.link.trim().startsWith('/')
      ? params.link.trim().slice(0, 240)
      : '/dashboard';

  if (!cleanTitle || !cleanBody) return;

  void (async () => {
    try {
      const created = await prisma.notification.create({
        data: {
          userId: cleanUserId,
          type: params.type,
          title: cleanTitle,
          body: cleanBody,
          link: cleanLink,
          ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
        },
        select: { id: true },
      });

      await dispatchWebPushToUser({
        userId: cleanUserId,
        title: cleanTitle,
        body: cleanBody,
        link: cleanLink,
        notificationId: created.id,
      });
    } catch (err) {
      console.warn('⚠️ [NotificationService]: Error persistiendo notificación:', err);
    }
  })();
};