// src/routes/transactionRoutes.ts
import { Router } from 'express';
import {
  createTransaction,
  createDynamicCheckout,
  releaseFunds,
  cancelTransaction,
  deleteTransaction,
  confirmDelivery,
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

const router = Router();

// --- RUTAS DE ADMINISTRACIÓN ---
router.get('/disputes', authMiddleware, adminMiddleware, getDisputes);

// --- RUTAS PROTEGIDAS (Requieren Login) ---
router.post('/', authMiddleware, createTransaction);
router.post('/:id/checkout-dynamic', authMiddleware, createDynamicCheckout);

router.patch('/:id/confirm-delivery', authMiddleware, confirmDelivery);
router.patch('/:id/release', authMiddleware, releaseFunds);
router.patch('/:id/dispute', authMiddleware, disputeTransaction);
router.patch('/:id/resolve-dispute', authMiddleware, adminMiddleware, resolveDispute);
router.patch('/:id/cancel', authMiddleware, cancelTransaction);

// Atajo de Testing
router.patch('/:id/simulate-payment', authMiddleware, simulatePayment);

router.delete('/:id', authMiddleware, deleteTransaction);

// Endpoint para traer detalles de la Tx y Polling (Brief #031)
router.get('/:id', authMiddleware, getTransactionById);

// --- RUTAS PÚBLICAS (Webhooks) ---
router.post('/webhook', handlePaymentWebhook);

export default router;