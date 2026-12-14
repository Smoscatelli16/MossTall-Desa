// src/index.ts
import express, { Express, Request, Response } from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import prisma from './lib/prisma';
import { ensureMasterCategories } from './services/categorySeedService';

// --- IMPORTAMOS LOS DAEMONS (BRIEFS #047, #057, #058 y #065) ---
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

dotenv.config();
const app: Express = express();
const PORT = process.env.PORT || 3001;

app.use(
  cors({
    origin: function (origin, callback) {
      if (!origin || origin.includes('localhost') || origin.includes('vercel.app')) {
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

// --- TELEMETRÍA DE ENTORNO Y HARDWARE (NON-BLOCKING - BRIEF #056) ---
app.use(telemetryMiddleware);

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
app.use('/api', mpRoutes);
app.use('/api', legalRoutes);

app.get('/', (_req: Request, res: Response) => {
  res.send('✅ Servidor Mission Vende funcionando.');
});

// --- INICIAR SERVIDOR ---
const startServer = async () => {
  try {
    await prisma.$connect();
    console.log('🗄️  [Prisma]: Conectado a PostgreSQL.');

    await ensureMasterCategories(prisma);

    // INICIAMOS LOS DAEMONS EN SEGUNDO PLANO
    startEscrowDaemon();
    startSpatialInferenceDaemon();
    startSocialGraphDaemon();
    startIvitAnalyticsDaemon();
    startStateLiquidityDaemon();
    startPendingOrderExpiryDaemon();

    app.listen(PORT, () => {
      console.log(`🚀 [Servidor]: Corriendo en http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error('❌ [Error]: No se pudo iniciar el servidor.', error);
    process.exit(1);
  }
};

void startServer();