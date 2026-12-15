// src/routes/transactionRoutes.ts
import { Router } from 'express';
import {
  createTransaction,
  createDynamicCheckout,
  releaseFunds,
  cancelTransaction,
  deleteTransaction,
  confirmDelivery,
  verifyDeliveryPin,
  getTransactionById,
  simulatePayment,
} from '../controllers/commerce/transactionController';
import {
  disputeTransaction,
  resolveDispute,
  getDisputes,
} from '../controllers/commerce/disputeController';
import { handlePaymentWebhook } from '../controllers/commerce/webhookController';
import { authMiddleware, adminMiddleware } from '../middlewares/authMiddleware';
import { createRateLimiter } from '../middlewares/rateLimitMiddleware';

const router = Router();

const deliveryPinLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 8,
  keyPrefix: 'delivery_pin_verify',
  keyExtractor: (req) => String(req.params.id || '').trim() || null,
  errorMessage: 'Demasiados intentos de validación de PIN. Esperá unos minutos.',
});

// --- RUTAS DE ADMINISTRACIÓN ---
router.get('/disputes', authMiddleware, adminMiddleware, getDisputes);
router.patch('/:id/resolve-dispute', authMiddleware, adminMiddleware, resolveDispute);

// --- RUTAS PROTEGIDAS (Requieren Login) ---
router.post('/', authMiddleware, createTransaction);
router.post('/:id/checkout-dynamic', authMiddleware, createDynamicCheckout);

router.post('/:id/verify-pin', authMiddleware, deliveryPinLimiter, verifyDeliveryPin);
router.patch('/:id/confirm-delivery', authMiddleware, deliveryPinLimiter, confirmDelivery);
router.patch('/:id/release', authMiddleware, releaseFunds);
router.patch('/:id/dispute', authMiddleware, disputeTransaction);
router.patch('/:id/cancel', authMiddleware, cancelTransaction);

// Atajo de Testing (bloqueado en producción dentro del controlador)
router.patch('/:id/simulate-payment', authMiddleware, simulatePayment);

router.delete('/:id', authMiddleware, deleteTransaction);

// Detalle de la Tx y Polling (incluye PIN solo para comprador)
router.get('/:id', authMiddleware, getTransactionById);

// --- RUTAS PÚBLICAS (Webhooks) ---
router.post('/webhook', handlePaymentWebhook);

export default router;