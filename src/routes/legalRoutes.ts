// src/routes/legalRoutes.ts
import { Router } from 'express';
import {
  getWithdrawalRequests,
  resolveWithdrawalRequest,
  submitWithdrawalRequest,
} from '../controllers/legal/legalController';
import { adminMiddleware, authMiddleware } from '../middlewares/authMiddleware';
import { createRateLimiter } from '../middlewares/rateLimitMiddleware';

const router = Router();

const withdrawalLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
  keyPrefix: 'legal_withdrawal',
  errorMessage: 'Demasiadas solicitudes enviadas. Intentá nuevamente en unos minutos.',
});

// Endpoint público obligatorio por Resolución 424/2020 (Botón de Arrepentimiento)
router.post('/legal/arrepentimiento', withdrawalLimiter, submitWithdrawalRequest);

// Endpoints administrativos protegidos para gestión de alertas prioritarias
router.get('/admin/withdrawals', authMiddleware, adminMiddleware, getWithdrawalRequests);
router.patch('/admin/withdrawals/:id', authMiddleware, adminMiddleware, resolveWithdrawalRequest);

export default router;