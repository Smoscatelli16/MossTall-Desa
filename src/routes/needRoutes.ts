// src/routes/needRoutes.ts
import { Router } from 'express';
import { createNeed, getOpenNeeds } from '../controllers/commerce/needController';
import { authMiddleware } from '../middlewares/authMiddleware';

const router = Router();

// Rutas base: /api/needs
router.post('/', authMiddleware, createNeed);
router.get('/', getOpenNeeds);

export default router;