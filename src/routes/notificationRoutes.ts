// src/routes/notificationRoutes.ts
import { Router } from 'express';
import { authMiddleware } from '../middlewares/authMiddleware';
import { createRateLimiter } from '../middlewares/rateLimitMiddleware';
import {
  getMyNotifications,
  getVapidPublicKey,
  markAllNotificationsAsRead,
  markNotificationAsRead,
  subscribePushNotifications,
  unsubscribePushNotifications,
} from '../controllers/notifications/notificationController';

const router = Router();

const pushSubscribeLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  maxRequests: 20,
  keyPrefix: 'push_subscribe',
  errorMessage: 'Demasiados intentos de suscripción push. Intentá nuevamente en unos minutos.',
});

// Clave pública VAPID (no sensible)
router.get('/vapid-public-key', getVapidPublicKey);

// Centro de notificaciones In-App y gestión de suscripciones Web Push (requiere login)
router.get('/', authMiddleware, getMyNotifications);
router.patch('/read-all', authMiddleware, markAllNotificationsAsRead);
router.patch('/:id/read', authMiddleware, markNotificationAsRead);
router.post('/push/subscribe', authMiddleware, pushSubscribeLimiter, subscribePushNotifications);
router.delete('/push/unsubscribe', authMiddleware, unsubscribePushNotifications);

export default router;