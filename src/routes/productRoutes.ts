// src/routes/productRoutes.ts
import { Router } from 'express';
import { getCategories } from '../controllers/stores/categoryController';
import {
  getPublicProducts,
  getProductDetail,
  createProductWhatsappLead,
  getUserInventory,
  createProduct,
  deleteProduct,
  updateProduct,
} from '../controllers/stores/productController';
import { askQuestion, answerQuestion } from '../controllers/stores/questionController';
import { authMiddleware } from '../middlewares/authMiddleware';
import { createRateLimiter } from '../middlewares/rateLimitMiddleware';

const router = Router();

const whatsappLeadLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  maxRequests: 15,
  keyPrefix: 'whatsapp_lead',
  errorMessage: 'Alcanzaste el límite temporal de consultas por WhatsApp. Intentá nuevamente en unos minutos.',
});

// --- RUTAS PÚBLICAS ---
router.get('/categories', getCategories);
router.get('/categories/tree', getCategories);
router.get('/products', getPublicProducts);
router.get('/products/:id', getProductDetail);
router.post('/products/:id/whatsapp-lead', whatsappLeadLimiter, createProductWhatsappLead);

// --- RUTAS PROTEGIDAS (Requieren Login) ---
router.get('/user/products', authMiddleware, getUserInventory);
router.post('/products', authMiddleware, createProduct);
router.put('/products/:id', authMiddleware, updateProduct);
router.patch('/products/:id', authMiddleware, updateProduct);
router.delete('/products/:id', authMiddleware, deleteProduct);

// --- RUTAS DE PREGUNTAS (Q&A) - BRIEF #029 ---
router.post('/products/:id/questions', authMiddleware, askQuestion);
router.patch('/questions/:id/answer', authMiddleware, answerQuestion);

export default router;