// src/routes/shippingRoutes.ts
import { Router } from 'express';
import { authMiddleware } from '../middlewares/authMiddleware';
import { logisticsCircuitGuard } from '../middlewares/logisticsCircuitBreaker';
import { createRateLimiter } from '../middlewares/rateLimitMiddleware';
import {
  calculateShippingCost,
  markReadyForPickup,
  neoMandadosWebhook,
} from '../controllers/commerce/shippingController';
import { reverseGeocodeCoordinates } from '../controllers/commerce/reverseGeocodeController';

const router = Router();

const reverseGeocodeLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  maxRequests: 30,
  keyPrefix: 'reverse_geocode',
  errorMessage: 'Demasiadas consultas de ubicación. Intentá nuevamente en unos minutos.',
});

router.get('/reverse-geocode', reverseGeocodeLimiter, reverseGeocodeCoordinates);
router.post('/calculate-cost', authMiddleware, calculateShippingCost);
router.patch('/ready-for-pickup', authMiddleware, logisticsCircuitGuard, markReadyForPickup);
router.post('/webhook/neo-mandados', neoMandadosWebhook);

export default router;