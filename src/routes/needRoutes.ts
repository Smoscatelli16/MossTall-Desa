// src/routes/needRoutes.ts
import { Router } from 'express';
import {
  acceptNeedOffer,
  createNeed,
  getHunterPreferences,
  getMyNeeds,
  getOpenNeeds,
  renewNeed,
  updateHunterPreferences,
} from '../controllers/commerce/needController';
import { authMiddleware } from '../middlewares/authMiddleware';

const router = Router();

// Rutas base: /api/needs
router.get('/', getOpenNeeds);
router.get('/mine', authMiddleware, getMyNeeds);
router.get('/hunter/preferences', authMiddleware, getHunterPreferences);
router.put('/hunter/preferences', authMiddleware, updateHunterPreferences);
router.post('/', authMiddleware, createNeed);
router.patch('/:id/renew', authMiddleware, renewNeed);
router.post('/accept-offer', authMiddleware, acceptNeedOffer);

export default router;