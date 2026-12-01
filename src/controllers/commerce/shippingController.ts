// src/controllers/commerce/shippingController.ts
import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { createOrder } from '../../services/neoMandadosService';

const BASE_FEE = 1500;
const PER_KM_RATE = 350;
const MIN_SHIPPING_COST = 2000;
const ROUTE_MULTIPLIER = 1.3;

function calculateHaversineDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const straightDistance = R * c;

  return Math.round(straightDistance * ROUTE_MULTIPLIER * 100) / 100;
}

export const calculateShippingCost = async (req: Request, res: Response) => {
  try {
    const { storeId, originAddressId, destinationAddressId, destinationCoords } = req.body;

    let originLat: number | null = null;
    let originLng: number | null = null;
    let destLat: number | null = null;
    let destLng: number | null = null;

    if (storeId) {
      const store = await prisma.store.findUnique({
        where: { id: storeId },
        include: { address: true },
      });

      if (store?.address?.latitude && store?.address?.longitude) {
        originLat = store.address.latitude;
        originLng = store.address.longitude;
      }
    } else if (originAddressId) {
      const originAddr = await prisma.address.findUnique({ where: { id: originAddressId } });
      if (originAddr?.latitude && originAddr?.longitude) {
        originLat = originAddr.latitude;
        originLng = originAddr.longitude;
      }
    }

    if (destinationAddressId) {
      const destAddr = await prisma.address.findUnique({ where: { id: destinationAddressId } });
      if (destAddr?.latitude && destAddr?.longitude) {
        destLat = destAddr.latitude;
        destLng = destAddr.longitude;
      }
    } else if (destinationCoords?.latitude && destinationCoords?.longitude) {
      destLat = Number(destinationCoords.latitude);
      destLng = Number(destinationCoords.longitude);
    }

    if (!originLat || !originLng || !destLat || !destLng) {
      return res.status(400).json({
        error:
          'Coordenadas incompletas. Se requieren latitud y longitud válidas para origen y destino.',
      });
    }

    const distanceKm = calculateHaversineDistance(originLat, originLng, destLat, destLng);

    const distanceCost = distanceKm * PER_KM_RATE;
    const calculatedTotal = BASE_FEE + distanceCost;
    const finalShippingCost = Math.max(MIN_SHIPPING_COST, Math.round(calculatedTotal));

    return res.json({
      distanceKm,
      baseFee: BASE_FEE,
      perKmRate: PER_KM_RATE,
      distanceCost: Math.round(distanceCost),
      totalShippingCost: finalShippingCost,
      currency: 'ARS',
      origin: { latitude: originLat, longitude: originLng },
      destination: { latitude: destLat, longitude: destLng },
    });
  } catch (error) {
    console.error('Error al calcular costo de envío:', error);
    return res.status(500).json({ error: 'Error interno al procesar la tarifa de envío.' });
  }
};

export const markReadyForPickup = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const { shipmentId } = req.body;

    if (!shipmentId) return res.status(400).json({ error: 'El ID del envío es obligatorio.' });

    const shipment = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { transaction: true, originAddress: true, destinationAddress: true },
    });

    if (!shipment) return res.status(404).json({ error: 'Envío no encontrado.' });
    if (shipment.transaction.sellerId !== userId) {
      return res.status(403).json({ error: 'No tienes permiso para despachar esta orden.' });
    }

    if (shipment.status !== 'PENDING' && shipment.status !== 'PREPARING') {
      return res
        .status(400)
        .json({ error: 'El envío ya fue despachado o está en un estado inválido.' });
    }

    const neoPayload = {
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
      reference: shipment.transaction.id,
    };

    const result = await createOrder(neoPayload);

    if (!result.success) {
      return res.status(502).json({
        error:
          result.errorType === 'CIRCUIT_OPEN'
            ? 'LOGISTICS_UNAVAILABLE'
            : 'EL_PROVEEDOR_LOGISTICO_FALLO',
        detail: result.errorMessage,
        message:
          'Neo Mandados no pudo recibir la orden en este momento. Reintentalo en unos minutos.',
      });
    }

    const updatedShipment = await prisma.$transaction(async (tx) => {
      const updated = await tx.shipment.update({
        where: { id: shipmentId },
        data: {
          status: 'READY_FOR_PICKUP',
          trackingNumber: result.trackingNumber,
          estimatedDelivery: result.estimatedDeliveryMinutes
            ? new Date(Date.now() + result.estimatedDeliveryMinutes * 60 * 1000)
            : shipment.estimatedDelivery,
        },
      });

      await tx.transactionHistory.create({
        data: {
          transactionId: shipment.transactionId,
          oldState: shipment.transaction.state,
          newState: shipment.transaction.state,
          actorId: 'SYSTEM_NEO_MANDADOS',
        },
      });

      return updated;
    });

    res.json({
      message: 'Orden despachada con éxito. Un cadete está en camino.',
      shipment: updatedShipment,
    });
  } catch (error) {
    console.error('Error al marcar envío como listo:', error);
    res.status(500).json({ error: 'Error interno al despachar la orden.' });
  }
};

export const neoMandadosWebhook = async (req: Request, res: Response) => {
  try {
    const { trackingNumber, externalStatus } = req.body;

    if (!trackingNumber || !externalStatus) {
      return res.status(400).json({ error: 'Faltan parámetros requeridos por el webhook.' });
    }

    const shipment = await prisma.shipment.findUnique({
      where: { trackingNumber },
      include: { transaction: true },
    });

    if (!shipment)
      return res.status(404).json({ error: 'Tracking number no registrado en el ecosistema.' });

    let newStatus = shipment.status;
    if (externalStatus === 'DRIVER_ASSIGNED' || externalStatus === 'IN_ROUTE')
      newStatus = 'IN_TRANSIT';
    if (externalStatus === 'DELIVERED') newStatus = 'DELIVERED';
    if (externalStatus === 'CANCELED' || externalStatus === 'FAILED') newStatus = 'FAILED';

    if (newStatus === shipment.status) {
      return res.json({ message: 'Estado sin cambios procesables.' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.shipment.update({
        where: { id: shipment.id },
        data: { status: newStatus },
      });

      if (newStatus === 'DELIVERED' && shipment.transaction.state === 'PAID_HELD') {
        await tx.transaction.update({
          where: { id: shipment.transaction.id },
          data: { state: 'FUNDS_RELEASED' },
        });

        await tx.transactionHistory.create({
          data: {
            transactionId: shipment.transaction.id,
            oldState: 'PAID_HELD',
            newState: 'FUNDS_RELEASED',
            actorId: 'WEBHOOK_NEO_MANDADOS',
          },
        });
      }
    });

    res.json({ message: 'Webhook procesado. Estados sincronizados correctamente.' });
  } catch (error) {
    console.error('Error en webhook de logística:', error);
    res.status(500).json({ error: 'Error interno al procesar el webhook.' });
  }
};