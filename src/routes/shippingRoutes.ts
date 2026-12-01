// src/routes/shippingRoutes.ts
import { Router } from 'express';
import { authMiddleware } from '../middlewares/authMiddleware';
import { logisticsCircuitGuard } from '../middlewares/logisticsCircuitBreaker';
import {
  calculateShippingCost,
  markReadyForPickup,
  neoMandadosWebhook,
} from '../controllers/commerce/shippingController';

const router = Router();

router.post('/calculate-cost', authMiddleware, calculateShippingCost);
router.patch('/ready-for-pickup', authMiddleware, logisticsCircuitGuard, markReadyForPickup);
router.post('/webhook/neo-mandados', neoMandadosWebhook);

export default router;