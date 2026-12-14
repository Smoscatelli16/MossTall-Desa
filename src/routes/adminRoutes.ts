// src/routes/adminRoutes.ts
import { Router } from 'express';
import { authMiddleware, adminMiddleware } from '../middlewares/authMiddleware';
import {
  getAdminOverview,
  getKycQueue,
  getStoreKycSignedUrls,
  reviewStoreKyc,
} from '../controllers/admin/adminKycController';
import {
  getEscrowOperations,
  executeAdminEscrowAction,
  confirmAssistedShipmentDelivery,
} from '../controllers/admin/adminEscrowController';
import { getIntelligenceDashboard } from '../controllers/admin/adminIntelligenceController';

const router = Router();

// Todas las rutas /api/admin/* exigen JWT válido + rol ADMIN verificado en DB
router.use(authMiddleware, adminMiddleware);

// Resumen operativo
router.get('/overview', getAdminOverview);

// Task 59.1 / 65.3: Auditoría KYC Manual de Comercios con URLs firmadas temporales
router.get('/kyc/queue', getKycQueue);
router.get('/kyc/:storeId/evidence-urls', getStoreKycSignedUrls);
router.patch('/kyc/:storeId/review', reviewStoreKyc);

// Task 59.2: Mediador Fiduciario (Escrow) y Confirmación Logística Asistida
router.get('/escrow/operations', getEscrowOperations);
router.post('/escrow/:id/resolve', executeAdminEscrowAction);
router.post('/shipments/:shipmentId/confirm-delivery', confirmAssistedShipmentDelivery);

// Task 59.3: Tablero de Inteligencia Territorial y Analítica
router.get('/intelligence', getIntelligenceDashboard);

export default router;