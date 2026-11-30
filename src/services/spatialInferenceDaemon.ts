// src/services/spatialInferenceDaemon.ts
import cron from 'node-cron';
import { AddressInferredType } from '@prisma/client';
import prisma from '../lib/prisma';

const ARGENTINA_TIMEZONE = 'America/Argentina/Buenos_Aires';
const MIN_DELIVERIES_THRESHOLD = 2;
const CLASSIFICATION_RATIO = 0.7;

const getArgentinaDayAndHour = (date: Date): { dayOfWeek: number; hour: number; minute: number } => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ARGENTINA_TIMEZONE,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const weekdayStr = parts.find((p) => p.type === 'weekday')?.value || 'Mon';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);

  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };

  return {
    dayOfWeek: weekdayMap[weekdayStr] ?? 1,
    hour: hour === 24 ? 0 : hour,
    minute,
  };
};

export const runSpatialInferenceJob = async (): Promise<void> => {
  const startedAt = Date.now();
  console.log('🗺️  [SpatialInferenceDaemon]: Iniciando clasificación nocturna de domicilios...');

  try {
    const deliveredShipments = await prisma.shipment.findMany({
      where: { status: 'DELIVERED' },
      select: {
        destinationAddressId: true,
        updatedAt: true,
        destinationAddress: {
          select: { inferredType: true },
        },
      },
    });

    const groupedByAddress = new Map<
      string,
      { currentType: AddressInferredType | null; timestamps: Date[] }
    >();

    for (const shipment of deliveredShipments) {
      const existing = groupedByAddress.get(shipment.destinationAddressId);
      if (existing) {
        existing.timestamps.push(shipment.updatedAt);
      } else {
        groupedByAddress.set(shipment.destinationAddressId, {
          currentType: shipment.destinationAddress.inferredType,
          timestamps: [shipment.updatedAt],
        });
      }
    }

    let updatedCount = 0;
    let workCount = 0;
    let homeCount = 0;
    let otherCount = 0;

    for (const [addressId, { currentType, timestamps }] of groupedByAddress.entries()) {
      const total = timestamps.length;
      if (total < MIN_DELIVERIES_THRESHOLD) {
        continue;
      }

      let workHits = 0;
      let homeHits = 0;

      for (const ts of timestamps) {
        const { dayOfWeek, hour, minute } = getArgentinaDayAndHour(ts);
        const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5;
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

        // Lunes a Viernes entre 09:00 y 17:00 hs inclusive
        const isWorkWindow = isWeekday && (hour >= 9 && (hour < 17 || (hour === 17 && minute === 0)));
        // Después de las 18:00 hs o fines de semana
        const isHomeWindow = isWeekend || hour >= 18;

        if (isWorkWindow) workHits += 1;
        if (isHomeWindow) homeHits += 1;
      }

      let nextType: AddressInferredType = AddressInferredType.OTHER;
      if (workHits / total >= CLASSIFICATION_RATIO) {
        nextType = AddressInferredType.WORK_ADDRESS;
        workCount += 1;
      } else if (homeHits / total >= CLASSIFICATION_RATIO) {
        nextType = AddressInferredType.HOME_ADDRESS;
        homeCount += 1;
      } else {
        otherCount += 1;
      }

      if (currentType !== nextType) {
        await prisma.address.update({
          where: { id: addressId },
          data: { inferredType: nextType },
        });
        updatedCount += 1;
      }
    }

    console.log(
      `✅ [SpatialInferenceDaemon]: Finalizado en ${Date.now() - startedAt}ms. ` +
        `Direcciones evaluadas: ${groupedByAddress.size} | Actualizadas: ${updatedCount} ` +
        `(WORK=${workCount}, HOME=${homeCount}, OTHER=${otherCount}).`
    );
  } catch (error) {
    console.error('❌ [SpatialInferenceDaemon]: Error en ejecución nocturna:', error);
  }
};

export const startSpatialInferenceDaemon = (): void => {
  cron.schedule(
    '30 3 * * *',
    () => {
      void runSpatialInferenceJob();
    },
    { timezone: ARGENTINA_TIMEZONE }
  );

  console.log('⏰ [SpatialInferenceDaemon]: Programado diariamente a las 03:30 AM (UTC-3).');
};