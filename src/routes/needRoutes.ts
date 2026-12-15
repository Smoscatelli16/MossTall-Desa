// src/routes/needRoutes.ts
import { Router } from 'express';
import {
  acceptNeedOffer,
  createNeed,
  getMyNeeds,
  getOpenNeeds,
  renewNeed,
} from '../controllers/commerce/needController';
import { authMiddleware } from '../middlewares/authMiddleware';

const router = Router();

// Rutas base: /api/needs
router.get('/', getOpenNeeds);
router.get('/mine', authMiddleware, getMyNeeds);
router.post('/', authMiddleware, createNeed);
router.patch('/:id/renew', authMiddleware, renewNeed);
router.post('/accept-offer', authMiddleware, acceptNeedOffer);

export default router;