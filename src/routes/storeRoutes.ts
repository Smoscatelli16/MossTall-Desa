// src/routes/storeRoutes.ts
import { Router } from 'express';
import { getSeoSitemapFeed } from '../controllers/seo/seoController';
import {
  getStoreLeadsSummary,
  getStores,
  getMyStores,
  getStoreById,
  createStore,
  updateStore,
} from '../controllers/stores/storeController';
import { authMiddleware } from '../middlewares/authMiddleware';

const router = Router();

// Rutas Públicas
router.get('/seo/sitemap-feed', getSeoSitemapFeed);
router.get('/stores', getStores);
router.get('/stores/public/:id', getStoreById);
router.get('/stores/:id', getStoreById);

// Rutas Protegidas
router.get('/user/stores', authMiddleware, getMyStores);
router.get('/stores/:id/leads-summary', authMiddleware, getStoreLeadsSummary);
router.post('/stores', authMiddleware, createStore);
router.patch('/stores/:id', authMiddleware, updateStore);

export default router;