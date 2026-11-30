// src/services/stateLiquidityService.ts
import cron from 'node-cron';
import { TransactionState } from '@prisma/client';
import prisma from '../lib/prisma';
import { getPostHogClient } from '../lib/posthog';
import { resolveAnalyticalZone } from '../utils/territorialZone';

const ARGENTINA_TIMEZONE = 'America/Argentina/Buenos_Aires';
const DEFAULT_ZONE = 'Posadas — Casco General';
const ANALYSIS_LOOKBACK_DAYS = 30;

const ADDRESS_GEO_SELECT = {
  city: true,
  reference: true,
  zipCode: true,
  street: true,
  latitude: true,
  longitude: true,
} as const;

const getArgentinaDayOfMonth = (date: Date): number => {
  const dayStr = new Intl.DateTimeFormat('en-US', {
    timeZone: ARGENTINA_TIMEZONE,
    day: '2-digit',
  }).format(date);
  return Number(dayStr) || 1;
};

const normalizeText = (value?: string | null): string =>
  (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

// Respaldo de calendario salarial estatal Misiones (si no hay filas custom cargadas en StatePaymentCycle)
const detectDefaultMisionesCycle = (
  date: Date
): { isPayday: boolean; cycleType: string; label: string } => {
  const day = getArgentinaDayOfMonth(date);
  if (day >= 28 || day <= 5) {
    return {
      isPayday: true,
      cycleType: 'HABERES_ACTIVOS_Y_PASIVOS',
      label: 'Ventana Cobro Administración Pública (28 al 5)',
    };
  }
  if (day >= 15 && day <= 20) {
    return {
      isPayday: true,
      cycleType: 'SUPLEMENTARIAS_Y_BONOS',
      label: 'Ventana Complementarias / Programas Provinciales (15 al 20)',
    };
  }
  return {
    isPayday: false,
    cycleType: 'PERIODO_ORDINARIO',
    label: 'Días Ordinarios (Fuera de Cobro Estatal)',
  };
};

export const runStateLiquidityJob = async (referenceDate: Date = new Date()): Promise<void> => {
  const startedAt = Date.now();
  console.log('🏛️  [StateLiquidityService]: Calculando Índice de Cruce de Liquidez Estatal...');

  try {
    const windowEnd = new Date(referenceDate);
    windowEnd.setHours(0, 0, 0, 0);
    const windowStart = new Date(windowEnd.getTime() - ANALYSIS_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

    // 1. Ciclos configurables en DB + transacciones pagadas con geografía fina en últimos 30 días
    const [configuredCycles, transactions] = await Promise.all([
      prisma.statePaymentCycle.findMany({
        where: {
          isActive: true,
          endDate: { gte: windowStart },
          startDate: { lte: windowEnd },
        },
      }),
      prisma.transaction.findMany({
        where: {
          createdAt: { gte: windowStart, lt: windowEnd },
          state: {
            in: [
              TransactionState.PAID_HELD,
              TransactionState.DELIVERY_CONFIRMED,
              TransactionState.FUNDS_RELEASED,
            ],
          },
        },
        select: {
          amount: true,
          createdAt: true,
          buyer: {
            select: {
              addresses: {
                select: ADDRESS_GEO_SELECT,
                take: 1,
                orderBy: { createdAt: 'desc' },
              },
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

    type BucketStats = {
      municipality: string;
      isMicroZone: boolean;
      paydayOrders: number;
      paydayVolume: number;
      paydayDays: Set<string>;
      regularOrders: number;
      regularVolume: number;
      regularDays: Set<string>;
      latestCycleType: string;
      latestWindowLabel: string;
    };

    const byZone = new Map<string, BucketStats>();

    const ensureBucket = (
      zone: string,
      municipality: string,
      isMicroZone: boolean
    ): BucketStats => {
      let existing = byZone.get(zone);
      if (!existing) {
        existing = {
          municipality,
          isMicroZone,
          paydayOrders: 0,
          paydayVolume: 0,
          paydayDays: new Set<string>(),
          regularOrders: 0,
          regularVolume: 0,
          regularDays: new Set<string>(),
          latestCycleType: 'HABERES_ACTIVOS_Y_PASIVOS',
          latestWindowLabel: 'Ventana Cobro Administración Pública',
        };
        byZone.set(zone, existing);
      }
      return existing;
    };

    ensureBucket(DEFAULT_ZONE, 'Posadas', false);

    for (const tx of transactions) {
      const geo = resolveAnalyticalZone(
        tx.shipment?.destinationAddress || tx.buyer.addresses[0]
      );
      const bucket = ensureBucket(geo.zone, geo.municipality, geo.isMicroZone);
      const amount = Number(tx.amount || 0);
      const dayKey = tx.createdAt.toISOString().slice(0, 10);

      // Cruza contra ciclos configurados a nivel provincial (municipality = null), municipal o de micro-zona
      const matchedDbCycle = configuredCycles.find((c) => {
        if (tx.createdAt < c.startDate || tx.createdAt > c.endDate) return false;
        if (!c.municipality) return true;
        const cycleScope = normalizeText(c.municipality);
        return (
          cycleScope === normalizeText(geo.municipality) ||
          cycleScope === normalizeText(geo.zone)
        );
      });

      const cycleInfo = matchedDbCycle
        ? {
            isPayday: true,
            cycleType: matchedDbCycle.cycleType,
            label: matchedDbCycle.name,
          }
        : detectDefaultMisionesCycle(tx.createdAt);

      if (cycleInfo.isPayday) {
        bucket.paydayOrders += 1;
        bucket.paydayVolume += amount;
        bucket.paydayDays.add(dayKey);
        bucket.latestCycleType = cycleInfo.cycleType;
        bucket.latestWindowLabel = cycleInfo.label;
      } else {
        bucket.regularOrders += 1;
        bucket.regularVolume += amount;
        bucket.regularDays.add(dayKey);
      }
    }

    const totalPlatformOrders = Math.max(transactions.length, 1);
    const posthog = getPostHogClient();
    let zonesComputed = 0;

    for (const [zone, stats] of byZone.entries()) {
      const paydayActiveDays = Math.max(stats.paydayDays.size, 1);
      const regularActiveDays = Math.max(stats.regularDays.size, 1);

      const dailyPaydayAvgVolume = stats.paydayVolume / paydayActiveDays;
      const dailyRegularAvgVolume = stats.regularVolume / regularActiveDays;

      const variationVsBaseline =
        dailyRegularAvgVolume > 0
          ? Number(
              (((dailyPaydayAvgVolume - dailyRegularAvgVolume) / dailyRegularAvgVolume) * 100).toFixed(
                2
              )
            )
          : dailyPaydayAvgVolume > 0
            ? 100
            : 0;

      const avgTicket =
        stats.paydayOrders > 0 ? Number((stats.paydayVolume / stats.paydayOrders).toFixed(2)) : 0;

      const relativeVolume = Number(
        (((stats.paydayOrders + stats.regularOrders) / totalPlatformOrders) * 100).toFixed(2)
      );

      await prisma.stateLiquiditySnapshot.upsert({
        where: {
          municipality_windowStart_windowEnd: {
            municipality: zone,
            windowStart,
            windowEnd,
          },
        },
        create: {
          municipality: zone,
          windowLabel: stats.latestWindowLabel,
          cycleType: stats.latestCycleType,
          isStatePaydayWindow: stats.paydayOrders > 0,
          windowStart,
          windowEnd,
          orderCount: stats.paydayOrders,
          totalVolume: stats.paydayVolume,
          avgTicket,
          relativeVolume,
          variationVsBaseline,
        },
        update: {
          windowLabel: stats.latestWindowLabel,
          cycleType: stats.latestCycleType,
          isStatePaydayWindow: stats.paydayOrders > 0,
          orderCount: stats.paydayOrders,
          totalVolume: stats.paydayVolume,
          avgTicket,
          relativeVolume,
          variationVsBaseline,
        },
      });

      zonesComputed += 1;

      if (posthog) {
        posthog.capture({
          distinctId: 'system_state_liquidity_daemon',
          event: 'state_liquidity_index_computed',
          properties: {
            window_label: stats.latestWindowLabel,
            cycle_type: stats.latestCycleType,
            zone,
            municipality: stats.municipality,
            is_micro_zone: stats.isMicroZone,
            payday_order_count: stats.paydayOrders,
            baseline_order_count: stats.regularOrders,
            avg_ticket_ars: avgTicket,
            relative_volume_pct: relativeVolume,
            variation_vs_baseline_pct: variationVsBaseline,
          },
        });
      }
    }

    if (posthog) {
      await posthog.flush();
    }

    console.log(
      `✅ [StateLiquidityService]: Finalizado en ${Date.now() - startedAt}ms. ` +
        `Zonas territoriales analizadas: ${zonesComputed}.`
    );
  } catch (error) {
    console.error('❌ [StateLiquidityService]: Error en cruce de liquidez estatal:', error);
  }
};

export const startStateLiquidityDaemon = (): void => {
  cron.schedule(
    '0 5 * * *',
    () => {
      void runStateLiquidityJob();
    },
    { timezone: ARGENTINA_TIMEZONE }
  );

  console.log('⏰ [StateLiquidityService]: Programado diariamente a las 05:00 AM (UTC-3).');
};