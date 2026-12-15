// src/services/neoMandadosDispatchService.ts
import prisma from '../lib/prisma';
import { createOrder } from './neoMandadosService';

export interface DispatchShipmentOutcome {
  ok: boolean;
  dispatchStatus: 'DISPATCHED' | 'DISPATCH_FAILED' | 'NOT_APPLICABLE';
  trackingNumber?: string | null;
  errorMessage?: string;
}

export const dispatchShipmentToNeoMandados = async (
  transactionId: string
): Promise<DispatchShipmentOutcome> => {
  const shipment = await prisma.shipment.findUnique({
    where: { transactionId },
    select: {
      id: true,
      transactionId: true,
      status: true,
      trackingNumber: true,
      dispatchStatus: true,
      dispatchAttempts: true,
      originAddress: {
        select: {
          street: true,
          number: true,
          city: true,
          latitude: true,
          longitude: true,
        },
      },
      destinationAddress: {
        select: {
          street: true,
          number: true,
          city: true,
          latitude: true,
          longitude: true,
        },
      },
    },
  });

  if (!shipment) {
    return { ok: true, dispatchStatus: 'NOT_APPLICABLE' };
  }

  // Idempotencia si ya fue despachado previamente
  if (shipment.dispatchStatus === 'DISPATCHED' && shipment.trackingNumber) {
    return {
      ok: true,
      dispatchStatus: 'DISPATCHED',
      trackingNumber: shipment.trackingNumber,
    };
  }

  if (
    !shipment.originAddress.latitude ||
    !shipment.originAddress.longitude ||
    !shipment.destinationAddress.latitude ||
    !shipment.destinationAddress.longitude
  ) {
    const errMsg = 'Coordenadas de origen o destino incompletas para despacho.';
    await prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        dispatchStatus: 'DISPATCH_FAILED',
        dispatchAttempts: { increment: 1 },
        dispatchLastError: errMsg,
      },
    });
    return { ok: false, dispatchStatus: 'DISPATCH_FAILED', errorMessage: errMsg };
  }

  await prisma.shipment.update({
    where: { id: shipment.id },
    data: {
      dispatchStatus: 'DISPATCH_PENDING',
      dispatchAttempts: { increment: 1 },
    },
  });

  const neoRes = await createOrder({
    pickup: {
      lat: shipment.originAddress.latitude,
      lng: shipment.originAddress.longitude,
      address: `${shipment.originAddress.street} ${shipment.originAddress.number ?? ''}`.trim(),
    },
    dropoff: {
      lat: shipment.destinationAddress.latitude,
      lng: shipment.destinationAddress.longitude,
      address: `${shipment.destinationAddress.street} ${shipment.destinationAddress.number ?? ''}`.trim(),
    },
    reference: shipment.transactionId,
  });

  if (neoRes.success && neoRes.trackingNumber) {
    const estimatedDelivery =
      typeof neoRes.estimatedDeliveryMinutes === 'number'
        ? new Date(Date.now() + neoRes.estimatedDeliveryMinutes * 60 * 1000)
        : null;

    await prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        status: 'READY_FOR_PICKUP',
        trackingNumber: neoRes.trackingNumber,
        dispatchStatus: 'DISPATCHED',
        dispatchLastError: null,
        ...(estimatedDelivery ? { estimatedDelivery } : {}),
      },
    });

    return {
      ok: true,
      dispatchStatus: 'DISPATCHED',
      trackingNumber: neoRes.trackingNumber,
    };
  }

  const errorMessage = (
    neoRes.errorMessage || 'Fallo al despachar orden a Neo Mandados.'
  ).slice(0, 500);

  await prisma.shipment.update({
    where: { id: shipment.id },
    data: {
      dispatchStatus: 'DISPATCH_FAILED',
      dispatchLastError: errorMessage,
    },
  });

  return {
    ok: false,
    dispatchStatus: 'DISPATCH_FAILED',
    errorMessage,
  };
};