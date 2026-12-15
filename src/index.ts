// src/index.ts
import express, { Express, Request, Response } from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import prisma from './lib/prisma';
import { ensureMasterCategories } from './services/categorySeedService';
import {
  globalErrorHandler,
  logError,
  logInfo,
  registerProcessErrorHandlers,
} from './utils/logger';
import { createRateLimiter } from './middlewares/rateLimitMiddleware';
import { reverseGeocodeCoordinates } from './controllers/commerce/reverseGeocodeController';

// --- IMPORTAMOS LOS DAEMONS (BRIEFS #047, #057, #058, #065 y #068) ---
import { startEscrowDaemon } from './services/escrowDaemon';
import { startSpatialInferenceDaemon } from './services/spatialInferenceDaemon';
import { startSocialGraphDaemon } from './services/socialGraphDaemon';
import { startIvitAnalyticsDaemon } from './services/ivitAnalyticsService';
import { startStateLiquidityDaemon } from './services/stateLiquidityService';
import { startPendingOrderExpiryDaemon } from './services/pendingOrderExpiryDaemon';

// --- IMPORTAMOS MIDDLEWARE DE TELEMETRÍA (BRIEF #056) ---
import { telemetryMiddleware } from './middlewares/telemetryMiddleware';

// --- IMPORTAMOS LAS RUTAS ---
import authRoutes from './routes/authRoutes';
import productRoutes from './routes/productRoutes';
import transactionRoutes from './routes/transactionRoutes';
import questionRoutes from './routes/questionRoutes';
import chatRoutes from './routes/chatRoutes';
import userRoutes from './routes/userRoutes';
import needRoutes from './routes/needRoutes';
import reviewRoutes from './routes/reviewRoutes';
import storeRoutes from './routes/storeRoutes';
import bannerRoutes from './routes/bannerRoutes';
import shippingRoutes from './routes/shippingRoutes';
import adminRoutes from './routes/adminRoutes';
import mpRoutes from './routes/mpRoutes';
import legalRoutes from './routes/legalRoutes';
import notificationRoutes from './routes/notificationRoutes';

dotenv.config();
registerProcessErrorHandlers();

const app: Express = express();
const PORT = process.env.PORT || 3001;

const configuredFrontendOrigin = (process.env.FRONTEND_URL || '').trim().replace(/\/$/, '');

const isAllowedCorsOrigin = (origin?: string): boolean => {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return true;
    }
    if (parsed.hostname.endsWith('.vercel.app')) {
      return true;
    }
    if (configuredFrontendOrigin && origin.replace(/\/$/, '') === configuredFrontendOrigin) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
};

app.use(
  cors({
    origin: function (origin, callback) {
      if (isAllowedCorsOrigin(origin)) {
        callback(null, true);
      } else {
        callback(new Error('No permitido por CORS'));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

// Webhooks crudos para validación criptográfica HMAC
app.use('/api/transactions/webhook', express.raw({ type: 'application/json' }));
app.use('/api/webhooks/mercadopago', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '2mb' }));

// --- HEALTHCHECK ACTIVO PARA RAILWAY / MONITOREO EXTERNO (TASK 66.4) ---
app.get('/health', async (_req: Request, res: Response) => {
  const startedAt = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    const dbLatencyMs = Date.now() - startedAt;
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      status: 'ok',
      service: 'mosstall-backend',
      db: 'connected',
      dbLatencyMs,
      uptimeSec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    const dbLatencyMs = Date.now() - startedAt;
    logError('healthcheck_db_failed', error, { dbLatencyMs });
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).json({
      status: 'degraded',
      service: 'mosstall-backend',
      db: 'unreachable',
      dbLatencyMs,
      timestamp: new Date().toISOString(),
    });
  }
});

// --- TELEMETRÍA DE ENTORNO Y HARDWARE (NON-BLOCKING - BRIEF #056) ---
app.use(telemetryMiddleware);

// --- PROXY DE GEOCODIFICACIÓN INVERSA CON CACHÉ (TASK 67.2) ---
const geoReverseLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  maxRequests: 30,
  keyPrefix: 'geo_reverse',
  errorMessage: 'Demasiadas consultas de ubicación. Intentá nuevamente en unos minutos.',
});
app.get('/api/geo/reverse', geoReverseLimiter, reverseGeocodeCoordinates);

// --- MONTAJE DE RUTAS ---
app.use('/api/auth', authRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/questions', questionRoutes);
app.use('/api', productRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api', userRoutes);
app.use('/api/needs', needRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api', storeRoutes);
app.use('/api/banners', bannerRoutes);
app.use('/api/shipping', shippingRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api', mpRoutes);
app.use('/api', legalRoutes);

app.get('/', (_req: Request, res: Response) => {
  res.send('✅ Servidor Mission Vende funcionando.');
});

// --- MANEJADOR GLOBAL DE ERRORES NO CONTROLADOS ---
app.use(globalErrorHandler);

// --- INICIAR SERVIDOR ---
const startServer = async () => {
  try {
    await prisma.$connect();
    logInfo('prisma_connected');

    await ensureMasterCategories(prisma);

    // INICIAMOS LOS DAEMONS EN SEGUNDO PLANO
    startEscrowDaemon();
    startSpatialInferenceDaemon();
    startSocialGraphDaemon();
    startIvitAnalyticsDaemon();
    startStateLiquidityDaemon();
    startPendingOrderExpiryDaemon();

    app.listen(PORT, () => {
      logInfo('server_started', { port: PORT });
    });
  } catch (error) {
    logError('server_startup_failed', error);
    process.exit(1);
  }
};

void startServer();