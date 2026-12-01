// src/routes/mpRoutes.ts
import { Router } from 'express';
import { authMiddleware } from '../middlewares/authMiddleware';
import {
  getMercadoPagoOAuthUrl,
  handleMercadoPagoOAuthCallback,
} from '../controllers/auth/mpOAuthController';
import {
  quoteCheckoutBreakdown,
  processMercadoPagoBrick,
} from '../controllers/commerce/paymentController';
import { handleMercadoPagoWebhook } from '../controllers/commerce/webhookController';

const router = Router();

// Task 60.1: OAuth Marketplace Split de Vendedores
router.get('/mercadopago/oauth/url', authMiddleware, getMercadoPagoOAuthUrl);
router.get('/mercadopago/oauth/callback', handleMercadoPagoOAuthCallback);

// Task 60.2: Cotización exacta y procesamiento embebido Payment Brick
router.post('/payments/mp/quote', authMiddleware, quoteCheckoutBreakdown);
router.post('/payments/mp/process-brick', authMiddleware, processMercadoPagoBrick);

// Task 60.2: Webhook idempotente Mercado Pago
router.post('/webhooks/mercadopago', handleMercadoPagoWebhook);

export default router;