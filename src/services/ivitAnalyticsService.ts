// src/services/ivitAnalyticsService.ts
import cron from 'node-cron';
import { AnalyticsWindow, IvitCategory, IvitLevel, TransactionState } from '@prisma/client';
import prisma from '../lib/prisma';
import { getPostHogClient } from '../lib/posthog';
import { resolveAnalyticalZone } from '../utils/territorialZone';

const ARGENTINA_TIMEZONE = 'America/Argentina/Buenos_Aires';
const DEFAULT_ZONE = 'Posadas — Casco General';
const BASELINE_WINDOWS = 4;

// Catálogo de infraestructura crítica en Misiones (Task 58.1)
const IVIT_CATALOG: Record<IvitCategory, { keywords: string[]; weight: number }> = {
  ENERGIA: {
    weight: 1.25,
    keywords: [
      'grupo electrogeno',
      'generador',
      'linterna',
      'bateria',
      'inversor',
      'ups',
      'estabilizador',
      'corte de luz',
      'sin luz',
      'vela',
      'panel solar',
      'luz de emergencia',
      'transformador',
    ],
  },
  AGUA: {
    weight: 1.3,
    keywords: [
      'tanque',
      'bomba de agua',
      'bomba presurizadora',
      'cisterna',
      'filtro de agua',
      'bidon',
      'sin agua',
      'falta de agua',
      'presion de agua',
      'cano roto',
      'plomero',
      'plomeria',
    ],
  },
  PLAGAS: {
    weight: 1.2,
    keywords: [
      'repelente',
      'off',
      'fumigacion',
      'fumigar',
      'dengue',
      'mosquito',
      'mosquitos',
      'espiral',
      'insecticida',
      'cucaracha',
      'rata',
      'desratizacion',
      'veneno',
    ],
  },
  SEGURIDAD: {
    weight: 1.15,
    keywords: [
      'cerradura',
      'cerrajero',
      'camara',
      'camaras',
      'alarma',
      'reja',
      'rejas',
      'candado',
      'reflector',
      'sensor de movimiento',
      'porton',
      'seguridad',
    ],
  },
  MOVILIDAD: {
    weight: 1.05,
    keywords: [
      'repuesto',
      'cubierta',
      'cubiertas',
      'neumatico',
      'camara moto',
      'bateria auto',
      'auxilio',
      'grua',
      'mecanico',
      'freno',
      'amortiguador',
      'pinchadura',
    ],
  },
};

const ADDRESS_GEO_SELECT = {
  city: true,
  reference: true,
  zipCode: true,
  street: true,
  latitude: true,
  longitude: true,
} as const;

const normalizeText = (value?: string | null): string =>
  (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const classifyIvitCategories = (text: string): IvitCategory[] => {
  const norm = normalizeText(text);
  if (!norm) return [];

  const matched: IvitCategory[] = [];
  for (const [category, config] of Object.entries(IVIT_CATALOG) as [
    IvitCategory,
    { keywords: string[]; weight: number },
  ][]) {
    if (config.keywords.some((kw) => norm.includes(kw))) {
      matched.push(category);
    }
  }
  return matched;
};

const resolveIvitLevel = (score: number): IvitLevel => {
  if (score >= 80) return IvitLevel.CRITICAL;
  if (score >= 60) return IvitLevel.ALERT;
  if (score >= 35) return IvitLevel.ELEVATED;
  return IvitLevel.NORMAL;
};

export interface IvitComputationResult {
  windowType: AnalyticsWindow;
  windowStart: Date;
  windowEnd: Date;
  snapshotsSaved: number;
  alertsTriggered: number;
}

export const computeIvitIndex = async (
  windowType: AnalyticsWindow = AnalyticsWindow.DAILY,
  referenceDate: Date = new Date()
): Promise<IvitComputationResult> => {
  const windowDurationMs =
    windowType === AnalyticsWindow.WEEKLY ? 7 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;

  const windowEnd = new Date(referenceDate);
  windowEnd.setMinutes(0, 0, 0);
  const windowStart = new Date(windowEnd.getTime() - windowDurationMs);
  const historicalStart = new Date(windowStart.getTime() - windowDurationMs * BASELINE_WINDOWS);

  // Recolectar señales con detalle geográfico fino (barrio/micro-zona o localidad interior)
  const [needs, products, transactions] = await Promise.all([
    prisma.needListing.findMany({
      where: { createdAt: { gte: historicalStart, lt: windowEnd } },
      select: {
        title: true,
        description: true,
        createdAt: true,
        user: {
          select: {
            addresses: {
              select: ADDRESS_GEO_SELECT,
              take: 1,
              orderBy: { createdAt: 'desc' },
            },
          },
        },
      },
    }),
    prisma.product.findMany({
      where: { createdAt: { gte: historicalStart, lt: windowEnd } },
      select: {
        title: true,
        description: true,
        suggestedCategory: true,
        createdAt: true,
        store: {
          select: {
            address: { select: ADDRESS_GEO_SELECT },
          },
        },
      },
    }),
    prisma.transaction.findMany({
      where: {
        createdAt: { gte: historicalStart, lt: windowEnd },
        state: {
          in: [
            TransactionState.PAID_HELD,
            TransactionState.DELIVERY_CONFIRMED,
            TransactionState.FUNDS_RELEASED,
          ],
        },
      },
      select: {
        createdAt: true,
        product: {
          select: {
            title: true,
            description: true,
            store: { select: { address: { select: ADDRESS_GEO_SELECT } } },
          },
        },
        shipment: {
          select: {
            destinationAddress: { select: ADDRESS_GEO_SELECT },
          },
        },
      },
    }),
  ]);

  type SignalItem = {
    zone: string;
    municipality: string;
    isMicroZone: boolean;
    category: IvitCategory;
    createdAt: Date;
    weight: number;
  };
  const signals: SignalItem[] = [];

  // 1. Demanda explícita en Mercado Inverso (mayor peso sociopolítico)
  for (const need of needs) {
    const geo = resolveAnalyticalZone(need.user.addresses[0]);
    const categories = classifyIvitCategories(`${need.title} ${need.description}`);
    for (const category of categories) {
      signals.push({
        zone: geo.zone,
        municipality: geo.municipality,
        isMicroZone: geo.isMicroZone,
        category,
        createdAt: need.createdAt,
        weight: 1.5,
      });
    }
  }

  // 2. Oferta / publicaciones reactivas del catálogo
  for (const prod of products) {
    const geo = resolveAnalyticalZone(prod.store.address);
    const categories = classifyIvitCategories(
      `${prod.title} ${prod.description} ${prod.suggestedCategory || ''}`
    );
    for (const category of categories) {
      signals.push({
        zone: geo.zone,
        municipality: geo.municipality,
        isMicroZone: geo.isMicroZone,
        category,
        createdAt: prod.createdAt,
        weight: 1.0,
      });
    }
  }

  // 3. Compras concretadas por micro-zona de destino/tienda
  for (const tx of transactions) {
    if (!tx.product) continue;
    const geo = resolveAnalyticalZone(
      tx.shipment?.destinationAddress || tx.product.store.address
    );
    const categories = classifyIvitCategories(`${tx.product.title} ${tx.product.description}`);
    for (const category of categories) {
      signals.push({
        zone: geo.zone,
        municipality: geo.municipality,
        isMicroZone: geo.isMicroZone,
        category,
        createdAt: tx.createdAt,
        weight: 1.3,
      });
    }
  }

  const zones = new Set<string>([DEFAULT_ZONE]);
  const zoneMeta = new Map<string, { municipality: string; isMicroZone: boolean }>([
    [DEFAULT_ZONE, { municipality: 'Posadas', isMicroZone: false }],
  ]);

  for (const s of signals) {
    zones.add(s.zone);
    zoneMeta.set(s.zone, { municipality: s.municipality, isMicroZone: s.isMicroZone });
  }

  // Total de señales por micro-zona en la ventana actual para calcular volumen relativo
  const zoneTotalSignals = new Map<string, number>();
  for (const s of signals) {
    if (s.createdAt >= windowStart) {
      zoneTotalSignals.set(s.zone, (zoneTotalSignals.get(s.zone) || 0) + 1);
    }
  }

  const posthog = getPostHogClient();
  let snapshotsSaved = 0;
  let alertsTriggered = 0;

  for (const zone of zones) {
    const totalInZone = Math.max(zoneTotalSignals.get(zone) || 0, 1);
    const meta = zoneMeta.get(zone) || { municipality: zone, isMicroZone: false };

    for (const category of Object.keys(IVIT_CATALOG) as IvitCategory[]) {
      const currentSignals = signals.filter(
        (s) => s.zone === zone && s.category === category && s.createdAt >= windowStart
      );
      const historicalSignals = signals.filter(
        (s) => s.zone === zone && s.category === category && s.createdAt < windowStart
      );

      const signalCount = currentSignals.length;
      const weightedCurrent = currentSignals.reduce((acc, s) => acc + s.weight, 0);
      const baselineAvg = Number((historicalSignals.length / BASELINE_WINDOWS).toFixed(2));
      const relativeVolume = Number(((signalCount / totalInZone) * 100).toFixed(2));

      const baselineVariation =
        baselineAvg > 0
          ? Number((((signalCount - baselineAvg) / baselineAvg) * 100).toFixed(2))
          : signalCount > 0
            ? 100
            : 0;

      const catMultiplier = IVIT_CATALOG[category].weight;
      const rawScore =
        signalCount === 0
          ? 0
          : Math.min(
              100,
              Math.round(
                (weightedCurrent * 14 + Math.max(0, baselineVariation) * 0.35) * catMultiplier
              )
            );

      const level = resolveIvitLevel(rawScore);

      await prisma.ivitSnapshot.upsert({
        where: {
          zone_category_windowType_windowStart: {
            zone,
            category,
            windowType,
            windowStart,
          },
        },
        create: {
          zone,
          category,
          windowType,
          windowStart,
          windowEnd,
          signalCount,
          baselineAvg,
          relativeVolume,
          baselineVariation,
          ivitScore: rawScore,
          level,
        },
        update: {
          windowEnd,
          signalCount,
          baselineAvg,
          relativeVolume,
          baselineVariation,
          ivitScore: rawScore,
          level,
        },
      });

      snapshotsSaved += 1;

      if (posthog && signalCount > 0) {
        posthog.capture({
          distinctId: 'system_ivit_analytics_daemon',
          event: 'ivit_snapshot',
          properties: {
            zone,
            municipality: meta.municipality,
            is_micro_zone: meta.isMicroZone,
            critical_category: category,
            window_type: windowType,
            signal_count: signalCount,
            relative_volume_pct: relativeVolume,
            baseline_variation_pct: baselineVariation,
            ivit_score: rawScore,
            ivit_level: level,
          },
        });

        if (level === IvitLevel.ALERT || level === IvitLevel.CRITICAL || baselineVariation >= 40) {
          alertsTriggered += 1;
          posthog.capture({
            distinctId: 'system_ivit_analytics_daemon',
            event: 'ivit_zone_alert',
            properties: {
              zone,
              municipality: meta.municipality,
              is_micro_zone: meta.isMicroZone,
              critical_category: category,
              window_type: windowType,
              ivit_score: rawScore,
              ivit_level: level,
              relative_volume_pct: relativeVolume,
              baseline_variation_pct: baselineVariation,
            },
          });
        }
      }
    }
  }

  if (posthog) {
    await posthog.flush();
  }

  return {
    windowType,
    windowStart,
    windowEnd,
    snapshotsSaved,
    alertsTriggered,
  };
};

export const runIvitAnalyticsJob = async (): Promise<void> => {
  const startedAt = Date.now();
  console.log('📡 [IvitAnalyticsDaemon]: Calculando Índice de Vulnerabilidad de Infraestructura...');
  try {
    const daily = await computeIvitIndex(AnalyticsWindow.DAILY);
    const weekly = await computeIvitIndex(AnalyticsWindow.WEEKLY);
    console.log(
      `✅ [IvitAnalyticsDaemon]: Completado en ${Date.now() - startedAt}ms. ` +
        `Snapshots diarios: ${daily.snapshotsSaved} (Alertas: ${daily.alertsTriggered}) | ` +
        `Semanales: ${weekly.snapshotsSaved}.`
    );
  } catch (error) {
    console.error('❌ [IvitAnalyticsDaemon]: Error en cálculo IVIT:', error);
  }
};

export const startIvitAnalyticsDaemon = (): void => {
  cron.schedule(
    '30 4 * * *',
    () => {
      void runIvitAnalyticsJob();
    },
    { timezone: ARGENTINA_TIMEZONE }
  );

  console.log('⏰ [IvitAnalyticsDaemon]: Programado diariamente a las 04:30 AM (UTC-3).');
};