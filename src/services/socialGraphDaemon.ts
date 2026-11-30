// src/services/socialGraphDaemon.ts
import cron from 'node-cron';
import { TransactionState } from '@prisma/client';
import prisma from '../lib/prisma';
import { getPostHogClient } from '../lib/posthog';

const ARGENTINA_TIMEZONE = 'America/Argentina/Buenos_Aires';
const PROXIMITY_RADIUS_METERS = 30;
const EARTH_RADIUS_METERS = 6371000;

const toRadians = (deg: number): number => (deg * Math.PI) / 180;

const haversineDistanceMeters = (
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number => {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
};

const normalizeText = (value?: string | null): string =>
  (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const isValidHouseNumber = (num: string): boolean =>
  num.length > 0 && num !== 's/n' && num !== 'sn' && num !== '0';

type AddressSnapshot = {
  id: string;
  userId: string;
  streetNorm: string;
  numberNorm: string;
  cityNorm: string;
  latitude: number | null;
  longitude: number | null;
};

export const runSocialGraphJob = async (): Promise<void> => {
  const startedAt = Date.now();
  console.log('🕸️  [SocialGraphDaemon]: Iniciando reconstrucción nocturna del grafo social...');

  try {
    // 1. Direcciones registradas por usuarios para el cruce espacial y textual
    const userAddressesRaw = await prisma.address.findMany({
      where: { userId: { not: null } },
      select: {
        id: true,
        userId: true,
        street: true,
        number: true,
        city: true,
        latitude: true,
        longitude: true,
      },
    });

    const registeredAddresses: AddressSnapshot[] = userAddressesRaw
      .filter((a): a is typeof a & { userId: string } => Boolean(a.userId))
      .map((a) => ({
        id: a.id,
        userId: a.userId,
        streetNorm: normalizeText(a.street),
        numberNorm: normalizeText(a.number),
        cityNorm: normalizeText(a.city),
        latitude: a.latitude,
        longitude: a.longitude,
      }));

    // 2. Transacciones completadas (PAID_HELD / FUNDS_RELEASED) con envío físico
    const transactions = await prisma.transaction.findMany({
      where: {
        state: { in: [TransactionState.PAID_HELD, TransactionState.FUNDS_RELEASED] },
        shipment: { isNot: null },
      },
      select: {
        id: true,
        buyerId: true,
        updatedAt: true,
        createdAt: true,
        shipment: {
          select: {
            createdAt: true,
            destinationAddress: {
              select: {
                id: true,
                userId: true,
                street: true,
                number: true,
                city: true,
                latitude: true,
                longitude: true,
              },
            },
          },
        },
      },
    });

    // Acumulador determinista por par (sourceUserId -> targetUserId) para idempotencia
    const edgeAccumulator = new Map<
      string,
      { sourceUserId: string; targetUserId: string; weight: number; lastInteractionAt: Date }
    >();

    for (const tx of transactions) {
      const dest = tx.shipment?.destinationAddress;
      if (!dest) continue;

      const destStreet = normalizeText(dest.street);
      const destNumber = normalizeText(dest.number);
      const destCity = normalizeText(dest.city);
      const hasValidNumber = isValidHouseNumber(destNumber);

      const matchedTargets = new Set<string>();

      // Coincidencia directa si la dirección destino pertenece a otro usuario registrado
      if (dest.userId && dest.userId !== tx.buyerId) {
        matchedTargets.add(dest.userId);
      }

      // Cruce contra direcciones de otros usuarios (<= 30m o misma calle + altura + ciudad)
      for (const candidate of registeredAddresses) {
        if (candidate.userId === tx.buyerId) continue;
        if (matchedTargets.has(candidate.userId)) continue;

        let isMatch = false;

        if (
          dest.latitude !== null &&
          dest.longitude !== null &&
          candidate.latitude !== null &&
          candidate.longitude !== null
        ) {
          const dist = haversineDistanceMeters(
            dest.latitude,
            dest.longitude,
            candidate.latitude,
            candidate.longitude
          );
          if (dist <= PROXIMITY_RADIUS_METERS) {
            isMatch = true;
          }
        }

        if (
          !isMatch &&
          hasValidNumber &&
          destStreet.length > 0 &&
          candidate.streetNorm === destStreet &&
          candidate.numberNorm === destNumber &&
          candidate.cityNorm === destCity
        ) {
          isMatch = true;
        }

        if (isMatch) {
          matchedTargets.add(candidate.userId);
        }
      }

      const interactionDate = tx.shipment?.createdAt || tx.updatedAt || tx.createdAt;

      for (const targetUserId of matchedTargets) {
        const key = `${tx.buyerId}::${targetUserId}`;
        const existing = edgeAccumulator.get(key);
        if (existing) {
          existing.weight += 1;
          if (interactionDate > existing.lastInteractionAt) {
            existing.lastInteractionAt = interactionDate;
          }
        } else {
          edgeAccumulator.set(key, {
            sourceUserId: tx.buyerId,
            targetUserId,
            weight: 1,
            lastInteractionAt: interactionDate,
          });
        }
      }
    }

    // 3. Persistir aristas en SocialEdge (idempotente)
    let createdOrUpdated = 0;
    const activeNodes = new Set<string>();
    let totalWeight = 0;

    for (const edge of edgeAccumulator.values()) {
      await prisma.socialEdge.upsert({
        where: {
          sourceUserId_targetUserId: {
            sourceUserId: edge.sourceUserId,
            targetUserId: edge.targetUserId,
          },
        },
        create: {
          sourceUserId: edge.sourceUserId,
          targetUserId: edge.targetUserId,
          weight: edge.weight,
          lastInteractionAt: edge.lastInteractionAt,
        },
        update: {
          weight: edge.weight,
          lastInteractionAt: edge.lastInteractionAt,
        },
      });

      createdOrUpdated += 1;
      totalWeight += edge.weight;
      activeNodes.add(edge.sourceUserId);
      activeNodes.add(edge.targetUserId);
    }

    const totalEdges = edgeAccumulator.size;
    const uniqueNodes = activeNodes.size;
    const possibleDirectedEdges = uniqueNodes > 1 ? uniqueNodes * (uniqueNodes - 1) : 0;
    const networkDensity =
      possibleDirectedEdges > 0
        ? Number((totalEdges / possibleDirectedEdges).toFixed(6))
        : 0;
    const avgWeight = totalEdges > 0 ? Number((totalWeight / totalEdges).toFixed(2)) : 0;
    const executionMs = Date.now() - startedAt;

    // 4. Emitir métricas agregadas a PostHog sin PII ni identidades civiles
    const posthog = getPostHogClient();
    if (posthog) {
      posthog.capture({
        distinctId: 'system_social_graph_daemon',
        event: 'social_graph_updated',
        properties: {
          total_edges: totalEdges,
          edges_processed: createdOrUpdated,
          unique_active_nodes: uniqueNodes,
          total_interactions: totalWeight,
          avg_edge_weight: avgWeight,
          network_density: networkDensity,
          transactions_scanned: transactions.length,
          execution_ms: executionMs,
        },
      });
      await posthog.flush();
    }

    console.log(
      `✅ [SocialGraphDaemon]: Finalizado en ${executionMs}ms. ` +
        `Aristas: ${totalEdges} | Nodos activos: ${uniqueNodes} | Densidad: ${networkDensity}.`
    );
  } catch (error) {
    console.error('❌ [SocialGraphDaemon]: Error en ejecución nocturna:', error);
  }
};

export const startSocialGraphDaemon = (): void => {
  cron.schedule(
    '0 4 * * *',
    () => {
      void runSocialGraphJob();
    },
    { timezone: ARGENTINA_TIMEZONE }
  );

  console.log('⏰ [SocialGraphDaemon]: Programado diariamente a las 04:00 AM (UTC-3).');
};