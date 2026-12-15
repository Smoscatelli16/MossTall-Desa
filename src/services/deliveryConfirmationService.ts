// src/services/deliveryConfirmationService.ts
import { Prisma, ShipmentStatus } from '@prisma/client';
import prisma from '../lib/prisma';
import { validateStateTransition } from '../utils/transactionState';
import {
  DELIVERY_PIN_LOCKOUT_MS,
  MAX_DELIVERY_PIN_ATTEMPTS,
  verifyDeliveryPinHash,
} from './deliveryPinService';
import { sendEscrowEmail } from './escrowPaymentHelper';

export type DeliveryConfirmationOutcome =
  | { ok: true; status: number; body: Record<string, unknown> }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * Valida el PIN de entrega de 4 dígitos con protección anti fuerza bruta (máx 5 intentos / bloqueo 15 min)
 * y ejecuta la transición atómica a DELIVERED + FUNDS_RELEASED.
 */
export const executePinValidatedDelivery = async (params: {
  transactionId: string;
  actorId: string;
  providedPin?: string;
  requirePinWhenConfigured: boolean;
}): Promise<DeliveryConfirmationOutcome> => {
  const { transactionId, actorId, providedPin, requirePinWhenConfigured } = params;

  const transaction = await prisma.transaction.findUnique({
    where: { id: transactionId },
    select: {
      id: true,
      buyerId: true,
      sellerId: true,
      state: true,
      sellerPayout: true,
      deliveryPinHash: true,
      deliveryPinAttempts: true,
      deliveryPinLockedUntil: true,
      deliveryPinVerifiedAt: true,
      seller: { select: { email: true } },
      shipment: { select: { id: true, status: true } },
    },
  });

  if (!transaction) {
    return { ok: false, status: 404, body: { error: 'Transacción no encontrada.' } };
  }

  if (transaction.buyerId !== actorId && transaction.sellerId !== actorId) {
    return { ok: false, status: 403, body: { error: 'Acceso denegado.' } };
  }

  if (!validateStateTransition(transaction.state, 'FUNDS_RELEASED')) {
    return { ok: false, status: 409, body: { error: 'Estado inválido para confirmar entrega.' } };
  }

  const now = new Date();
  const mustVerifyPin = Boolean(
    requirePinWhenConfigured && transaction.deliveryPinHash && !transaction.deliveryPinVerifiedAt
  );

  if (mustVerifyPin) {
    if (transaction.deliveryPinLockedUntil && transaction.deliveryPinLockedUntil > now) {
      const remainingMin = Math.max(
        1,
        Math.ceil((transaction.deliveryPinLockedUntil.getTime() - now.getTime()) / 60_000)
      );
      return {
        ok: false,
        status: 429,
        body: {
          code: 'PIN_LOCKED',
          error: `Demasiados intentos fallidos de PIN. Intentá nuevamente en ${remainingMin} minuto(s).`,
        },
      };
    }

    const cleanPin =
      typeof providedPin === 'string' || typeof providedPin === 'number'
        ? String(providedPin).trim()
        : '';

    if (!/^\d{4}$/.test(cleanPin)) {
      return {
        ok: false,
        status: 400,
        body: {
          code: 'PIN_REQUIRED',
          error: 'Debés ingresar el PIN de entrega de 4 dígitos del comprador.',
        },
      };
    }

    const isPinValid = verifyDeliveryPinHash(cleanPin, transaction.id, transaction.deliveryPinHash);

    if (!isPinValid) {
      const nextAttempts = transaction.deliveryPinAttempts + 1;
      const reachedLimit = nextAttempts >= MAX_DELIVERY_PIN_ATTEMPTS;

      await prisma.transaction.update({
        where: { id: transaction.id },
        data: {
          deliveryPinAttempts: reachedLimit ? 0 : nextAttempts,
          deliveryPinLockedUntil: reachedLimit
            ? new Date(now.getTime() + DELIVERY_PIN_LOCKOUT_MS)
            : null,
        },
      });

      if (reachedLimit) {
        return {
          ok: false,
          status: 429,
          body: {
            code: 'PIN_LOCKED',
            error:
              'Superaste el límite de 5 intentos fallidos. La validación de PIN quedó bloqueada por 15 minutos.',
          },
        };
      }

      const attemptsLeft = MAX_DELIVERY_PIN_ATTEMPTS - nextAttempts;
      return {
        ok: false,
        status: 400,
        body: {
          code: 'PIN_INVALID',
          error: `PIN incorrecto. Te quedan ${attemptsLeft} intento(s).`,
          attemptsLeft,
        },
      };
    }
  }

  const sellerPayoutNumber = new Prisma.Decimal(transaction.sellerPayout).toNumber();
  const auditTag = mustVerifyPin ? `PIN_VERIFIED_BY_${actorId}` : actorId;

  const updatedTx = await prisma.$transaction(async (tx) => {
    if (transaction.shipment && transaction.shipment.status !== ShipmentStatus.DELIVERED) {
      await tx.shipment.update({
        where: { id: transaction.shipment.id },
        data: {
          status: ShipmentStatus.DELIVERED,
          updatedAt: now,
        },
      });
    }

    return tx.transaction.update({
      where: { id: transaction.id },
      data: {
        state: 'FUNDS_RELEASED',
        deliveryPinAttempts: 0,
        deliveryPinLockedUntil: null,
        ...(mustVerifyPin ? { deliveryPinVerifiedAt: now } : {}),
        updatedAt: now,
        history: {
          create: {
            oldState: transaction.state,
            newState: 'FUNDS_RELEASED',
            actorId: auditTag,
          },
        },
      },
      select: {
        id: true,
        state: true,
        deliveryPinVerifiedAt: true,
        updatedAt: true,
      },
    });
  });

  sendEscrowEmail({
    fromLabel: 'Mission Vende Pagos',
    to: transaction.seller.email,
    subject: '💰 ¡Entrega confirmada! Fondos liberados en Mission Vende',
    html: `<p>Se confirmó la entrega de la orden <strong>#${transaction.id.slice(-6).toUpperCase()}</strong>${mustVerifyPin ? ' mediante PIN de seguridad' : ''}. Se liberaron $${sellerPayoutNumber.toLocaleString('es-AR')} a tu cuenta.</p>`,
  });

  return {
    ok: true,
    status: 200,
    body: {
      message: mustVerifyPin
        ? 'PIN validado correctamente. Entrega confirmada y fondos liberados.'
        : 'Entrega confirmada y fondos liberados.',
      transaction: updatedTx,
    },
  };
};