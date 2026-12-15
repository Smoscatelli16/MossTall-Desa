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
  retryShipmentDispatch,
} from '../controllers/admin/adminEscrowController';
import { getIntelligenceDashboard } from '../controllers/admin/adminIntelligenceController';
import {
  exportAccountingReport,
  getAccountingSummary,
} from '../controllers/admin/adminAccountingController';

const router = Router();

// Todas las rutas /api/admin/* exigen JWT válido + rol ADMIN verificado en DB
router.use(authMiddleware, adminMiddleware);

// Resumen operativo
router.get('/overview', getAdminOverview);

// Auditoría KYC Manual de Comercios con URLs firmadas temporales
router.get('/kyc/queue', getKycQueue);
router.get('/kyc/:storeId/evidence-urls', getStoreKycSignedUrls);
router.patch('/kyc/:storeId/review', reviewStoreKyc);

// Mediador Fiduciario (Escrow), Confirmación Logística Asistida y Reintento Neo Mandados
router.get('/escrow/operations', getEscrowOperations);
router.post('/escrow/:id/resolve', executeAdminEscrowAction);
router.post('/shipments/:shipmentId/confirm-delivery', confirmAssistedShipmentDelivery);
router.post('/shipments/:shipmentId/retry-dispatch', retryShipmentDispatch);

// Tablero de Inteligencia Territorial y Analítica (con caché TTL)
router.get('/intelligence', getIntelligenceDashboard);

// Reportes y Exportación Contable SAS (CSV / XLSX auditados)
router.get('/accounting/summary', getAccountingSummary);
router.get('/accounting/export', exportAccountingReport);

export default router;