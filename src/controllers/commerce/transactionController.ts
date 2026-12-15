// src/controllers/commerce/transactionController.ts
import { Response } from 'express';
import { MercadoPagoConfig, Preference, PaymentRefund } from 'mercadopago';
import { Resend } from 'resend';
import { Prisma, ShipmentStatus } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { bindService } from '../../services/bindService';
import { round2 } from '../../utils/checkoutCalculator';
import {
  inferOrderQuantityFromAmounts,
  parseOrderQuantity,
} from '../../utils/orderQuantity';
import { validateProductDeliveryMode } from '../../utils/shippingCalculator';
import { reserveProductStockAtomic, restoreProductStock } from '../../services/stockService';
import {
  FRONTEND_URL,
  buildTransactionFinancialData,
  validateStateTransition,
} from '../../utils/transactionState';
import {
  DELIVERY_PIN_LOCKOUT_MS,
  MAX_DELIVERY_PIN_ATTEMPTS,
  generateDeliveryPinMaterial,
  revealBuyerDeliveryPin,
  verifyDeliveryPinHash,
} from '../../services/deliveryPinService';
import { ensureValidStoreMpAccessToken } from '../auth/mpOAuthController';

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const PENDING_PRODUCT_RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;

const mpClient = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN });
const refundClient = new PaymentRefund(mpClient);
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

/**
 * Helper compartido para validar el PIN de 4 dígitos contra fuerza bruta (máx 5 intentos / bloqueo 15 min)
 * y ejecutar la transición atómica a DELIVERED + FUNDS_RELEASED.
 */
const executePinValidatedDelivery = async (params: {
  transactionId: string;
  actorId: string;
  providedPin?: string;
  requirePinWhenConfigured: boolean;
}): Promise<
  | { ok: true; status: number; body: Record<string, unknown> }
  | { ok: false; status: number; body: Record<string, unknown> }
> => {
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

    const cleanPin = typeof providedPin === 'string' || typeof providedPin === 'number'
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

  if (resend && transaction.seller.email) {
    void resend.emails
      .send({
        from: 'Mission Vende Pagos <no-reply@missionvende.com>',
        to: transaction.seller.email,
        subject: '💰 ¡Entrega confirmada! Fondos liberados en Mission Vende',
        html: `<p>Se confirmó la entrega de la orden <strong>#${transaction.id.slice(-6).toUpperCase()}</strong>${mustVerifyPin ? ' mediante PIN de seguridad' : ''}. Se liberaron $${sellerPayoutNumber.toLocaleString('es-AR')} a tu cuenta.</p>`,
      })
      .catch(console.error);
  }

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

// 1. INIT TRANSACCIÓN BIFURCADA E INTELIGENTE
export const createTransaction = async (req: AuthRequest, res: Response) => {
  const {
    productId,
    transactionId,
    paymentGateway = 'MERCADO_PAGO',
    quantity = 1,
    deliveryType = 'PICKUP',
    shippingCost = 0,
  } = req.body;
  const buyerId = req.userId as string;

  if (paymentGateway !== 'MERCADO_PAGO' && paymentGateway !== 'BIND') {
    return res.status(400).json({ error: 'Medio de pago inválido.' });
  }

  let reservedQuantity = 0;

  try {
    let activeTransaction: any;
    let productTitle = 'Acuerdo Privado';
    let buyerTotalAmount = 0;
    let safeQuantity = 1;

    if (transactionId) {
      const existingTx = await prisma.transaction.findUnique({
        where: { id: String(transactionId) },
        select: {
          id: true,
          buyerId: true,
          state: true,
          amount: true,
          targetNetAmount: true,
          product: { select: { title: true } },
        },
      });

      if (!existingTx) return res.status(404).json({ error: 'Transacción no encontrada.' });
      if (existingTx.buyerId !== buyerId) {
        return res.status(403).json({ error: 'No tienes permiso para pagar esto.' });
      }
      if (existingTx.state !== 'PENDING') {
        return res.status(400).json({ error: 'La transacción no está pendiente de pago.' });
      }

      const baseAmount =
        Number(existingTx.targetNetAmount) > 0
          ? Number(existingTx.targetNetAmount)
          : Number(existingTx.amount);

      const { amounts, prismaData } = buildTransactionFinancialData({
        productPrice: baseAmount,
        shippingCost: Number(shippingCost) || 0,
        applyGatewaySurcharge: paymentGateway === 'MERCADO_PAGO',
      });

      activeTransaction = await prisma.transaction.update({
        where: { id: existingTx.id },
        data: {
          paymentGateway,
          ...prismaData,
        },
      });

      productTitle = existingTx.product?.title || 'Acuerdo Privado de Mercado Inverso';
      buyerTotalAmount = amounts.buyerTotal;
    } else if (productId) {
      const product = await prisma.product.findUnique({
        where: { id: String(productId) },
        select: {
          id: true,
          title: true,
          price: true,
          type: true,
          stock: true,
          status: true,
          deliveryMode: true,
          store: {
            select: {
              id: true,
              ownerId: true,
            },
          },
        },
      });

      if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
      if (product.store.ownerId === buyerId) {
        return res.status(400).json({ error: 'No puedes comprar tu propio producto.' });
      }
      if (product.price <= 0 && product.type !== 'SERVICIO') {
        return res.status(400).json({ error: 'Precio inválido para pago.' });
      }

      const qtyCheck = parseOrderQuantity(quantity, product.type, product.stock);
      if (qtyCheck.error) {
        return res.status(400).json({ error: qtyCheck.error });
      }
      safeQuantity = qtyCheck.quantity;

      const deliveryError = validateProductDeliveryMode(
        product.type,
        product.deliveryMode,
        deliveryType
      );
      if (deliveryError) {
        return res.status(400).json({ error: deliveryError });
      }

      const subtotal = round2(product.price * safeQuantity);
      const validShipping = deliveryType === 'SHIPPING' ? Number(shippingCost) || 0 : 0;
      const { amounts, prismaData } = buildTransactionFinancialData({
        productPrice: subtotal,
        shippingCost: validShipping,
        applyGatewaySurcharge: paymentGateway === 'MERCADO_PAGO',
      });

      productTitle = safeQuantity > 1 ? `${safeQuantity}x ${product.title}` : product.title;
      buyerTotalAmount = amounts.buyerTotal;

      if (product.type === 'SERVICIO') {
        activeTransaction = await prisma.transaction.create({
          data: {
            buyerId,
            sellerId: product.store.ownerId,
            productId: product.id,
            paymentGateway,
            ...prismaData,
            state: 'PENDING',
            reservedUntil: null,
            history: { create: { newState: 'PENDING', actorId: buyerId } },
          },
        });

        return res.status(201).json({
          transaction: activeTransaction,
          quantity: 1,
          message: 'Servicio contratado. Coordina con el profesional.',
          paymentUrl: null,
        });
      }

      if (product.stock < safeQuantity) {
        return res.status(400).json({ error: 'Stock insuficiente.' });
      }
      if (product.status !== 'DISPONIBLE') {
        return res.status(400).json({ error: 'Producto no disponible.' });
      }

      const reservedUntil =
        product.type === 'PRODUCTO'
          ? new Date(Date.now() + PENDING_PRODUCT_RESERVATION_TTL_MS)
          : null;

      activeTransaction = await prisma.$transaction(async (tx) => {
        await reserveProductStockAtomic(tx, product.id, safeQuantity);

        return tx.transaction.create({
          data: {
            buyerId,
            sellerId: product.store.ownerId,
            productId: product.id,
            paymentGateway,
            ...prismaData,
            state: 'PENDING',
            reservedUntil,
            history: { create: { newState: 'PENDING', actorId: buyerId } },
          },
        });
      });

      reservedQuantity = safeQuantity;
    } else {
      return res.status(400).json({ error: 'Se requiere productId o transactionId.' });
    }

    if (paymentGateway === 'MERCADO_PAGO') {
      const preference = new Preference(mpClient);
      const mpResult = await preference.create({
        body: {
          items: [
            {
              id: activeTransaction.id,
              title: productTitle,
              quantity: 1,
              unit_price: buyerTotalAmount,
              currency_id: 'ARS',
            },
          ],
          back_urls: {
            success: `${FRONTEND_URL}/checkout/success`,
            failure: `${FRONTEND_URL}/checkout/failure`,
            pending: `${FRONTEND_URL}/checkout/pending`,
          },
          external_reference: activeTransaction.id,
        },
      });

      return res.status(201).json({
        transaction: activeTransaction,
        quantity: safeQuantity,
        paymentUrl: mpResult.init_point,
      });
    }

    return res.status(201).json({
      transaction: activeTransaction,
      quantity: safeQuantity,
      paymentUrl: null,
      bindData: {
        cbu: '1110000000000000000000',
        alias: 'MOSSTALL.FIDEICOMISO',
        amountToPay: buyerTotalAmount,
        referenceId: activeTransaction.id,
      },
    });
  } catch (error: any) {
    if (error?.message === 'INSUFFICIENT_STOCK') {
      return res.status(409).json({ error: 'Stock insuficiente. Actualizá la cantidad.' });
    }

    console.error('Error Transacción:', error?.message || error);
    if (productId && reservedQuantity > 0) {
      await restoreProductStock(String(productId), reservedQuantity).catch(() => {});
    }
    return res.status(500).json({ error: 'Error al procesar la solicitud.' });
  }
};

// 2. COBRO ÁGIL / DINÁMICO
export const createDynamicCheckout = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { amount, description } = req.body;
    const sellerId = req.userId as string;

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: 'El monto debe ser mayor a 0.' });
    }

    const transaction = await prisma.transaction.findUnique({
      where: { id },
      select: {
        id: true,
        sellerId: true,
        state: true,
        productId: true,
        product: { select: { title: true, type: true } },
      },
    });

    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.sellerId !== sellerId) {
      return res.status(403).json({ error: 'Solo el vendedor puede generar el cobro.' });
    }
    if (transaction.product?.type !== 'SERVICIO') {
      return res.status(400).json({ error: 'El cobro dinámico solo es para Servicios.' });
    }
    if (['FUNDS_RELEASED', 'REFUNDED', 'DISPUTED'].includes(transaction.state)) {
      return res.status(400).json({ error: 'La transacción está cerrada o en disputa.' });
    }

    const { amounts, prismaData } = buildTransactionFinancialData({
      productPrice: numericAmount,
      shippingCost: 0,
      applyGatewaySurcharge: true,
    });

    await prisma.transaction.update({
      where: { id },
      data: {
        ...prismaData,
        paymentGateway: 'MERCADO_PAGO',
        state: 'PENDING',
        history: {
          create: { oldState: transaction.state, newState: 'PENDING', actorId: sellerId },
        },
      },
    });

    const preference = new Preference(mpClient);
    const mpResult = await preference.create({
      body: {
        items: [
          {
            id: transaction.productId || 'servicio',
            title:
              (typeof description === 'string' && description.trim().slice(0, 120)) ||
              transaction.product?.title ||
              'Servicio Profesional',
            quantity: 1,
            unit_price: amounts.buyerTotal,
            currency_id: 'ARS',
          },
        ],
        back_urls: {
          success: `${FRONTEND_URL}/checkout/success`,
          failure: `${FRONTEND_URL}/checkout/failure`,
          pending: `${FRONTEND_URL}/checkout/pending`,
        },
        external_reference: transaction.id,
      },
    });

    return res.json({
      message: 'Cobro generado exitosamente.',
      paymentUrl: mpResult.init_point,
      amount: amounts.buyerTotal,
    });
  } catch (error) {
    console.error('Error en cobro dinámico:', error);
    return res.status(500).json({ error: 'Error al generar el cobro.' });
  }
};

// 3. CONFIRMACIÓN DE ENTREGA DEL COMPRADOR (Exige PIN si la orden física tiene PIN asignado)
export const confirmDelivery = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId as string;
  const providedPin = req.body?.pin;

  try {
    const existing = await prisma.transaction.findUnique({
      where: { id },
      select: { buyerId: true },
    });
    if (!existing) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (existing.buyerId !== userId) {
      return res.status(403).json({ error: 'Solo el comprador puede usar esta confirmación.' });
    }

    const result = await executePinValidatedDelivery({
      transactionId: id,
      actorId: userId,
      providedPin,
      requirePinWhenConfigured: true,
    });

    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error('Error confirmando entrega:', error);
    return res.status(500).json({ error: 'Error interno.' });
  }
};

// 3.1 VERIFICACIÓN DE PIN DE ENTREGA DE 4 DÍGITOS (Task 66.2 — Vendedor en retiro/entrega o Comprador)
export const verifyDeliveryPin = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId as string;
  const providedPin = req.body?.pin;

  try {
    const result = await executePinValidatedDelivery({
      transactionId: id,
      actorId: userId,
      providedPin,
      requirePinWhenConfigured: true,
    });

    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error('Error verificando PIN de entrega:', error);
    return res.status(500).json({ error: 'Error interno al validar el PIN de entrega.' });
  }
};

// 4. LIBERACIÓN DE FONDOS (Exige PIN verificado si corresponde)
export const releaseFunds = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId as string;

  try {
    const transaction = await prisma.transaction.findUnique({
      where: { id },
      select: {
        id: true,
        buyerId: true,
        sellerId: true,
        state: true,
        sellerPayout: true,
        deliveryPinHash: true,
        deliveryPinVerifiedAt: true,
        seller: { select: { email: true } },
        product: { select: { store: { select: { cvu: true, cbu: true } } } },
      },
    });

    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.buyerId !== userId && transaction.sellerId !== userId) {
      return res.status(403).json({ error: 'Sin permisos.' });
    }
    if (!validateStateTransition(transaction.state, 'FUNDS_RELEASED')) {
      return res.status(409).json({ error: 'Estado inválido.' });
    }

    if (transaction.deliveryPinHash && !transaction.deliveryPinVerifiedAt) {
      return res.status(403).json({
        code: 'PIN_REQUIRED',
        error: 'Se requiere validar el PIN de entrega de 4 dígitos antes de liberar los fondos.',
      });
    }

    const targetCvuCbu = transaction.product?.store?.cvu || transaction.product?.store?.cbu;
    if (!targetCvuCbu) {
      return res.status(400).json({ error: 'Vendedor sin CBU/CVU configurado en la tienda.' });
    }

    const sellerPayoutNumber = new Prisma.Decimal(transaction.sellerPayout).toNumber();
    const transferResult = await bindService.transferToCVU(
      targetCvuCbu,
      sellerPayoutNumber,
      'VARIOS',
      transaction.id
    );

    if (!transferResult.success) {
      console.error(
        `❌ [TransactionController]: Fallo BIND releaseFunds tx ${transaction.id}:`,
        transferResult.error
      );
      return res.status(502).json({ error: 'Error al procesar la transferencia bancaria.' });
    }

    const updatedTransaction = await prisma.transaction.update({
      where: { id },
      data: {
        state: 'FUNDS_RELEASED',
        updatedAt: new Date(),
        history: {
          create: { oldState: transaction.state, newState: 'FUNDS_RELEASED', actorId: userId },
        },
      },
    });

    if (resend && transaction.seller.email) {
      void resend.emails
        .send({
          from: 'Mission Vende Pagos <no-reply@missionvende.com>',
          to: transaction.seller.email,
          subject: '🎉 ¡Fondos Liberados a tu cuenta!',
          html: `<h1>¡Buenas noticias!</h1><p>El dinero ha sido transferido a tu CBU/CVU terminado en ${targetCvuCbu.slice(-4)}.</p><p><strong>Monto depositado:</strong> $${sellerPayoutNumber.toLocaleString('es-AR')}</p>`,
        })
        .catch(console.error);
    }

    return res.json({ message: 'Fondos transferidos exitosamente.', transaction: updatedTransaction });
  } catch (error) {
    console.error('Error liberando fondos:', error);
    return res.status(500).json({ error: 'Error interno.' });
  }
};

// 5. CANCELACIÓN (Restaura cantidad exacta reservada y usa token OAuth de tienda en reembolso MP)
export const cancelTransaction = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId as string;

  try {
    const transaction = await prisma.transaction.findUnique({
      where: { id },
      select: {
        id: true,
        buyerId: true,
        sellerId: true,
        state: true,
        paymentGateway: true,
        mercadoPagoId: true,
        targetNetAmount: true,
        productId: true,
        product: { select: { type: true, price: true, storeId: true } },
      },
    });
    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.buyerId !== userId && transaction.sellerId !== userId) {
      return res.status(403).json({ error: 'No tienes permiso.' });
    }
    if (!validateStateTransition(transaction.state, 'REFUNDED')) {
      return res.status(409).json({ error: 'Estado inválido.' });
    }

    if (transaction.paymentGateway === 'BIND' && transaction.state === 'PAID_HELD') {
      return res.status(400).json({
        error: 'Las transferencias bancarias requieren mediación para cancelar. Abre una disputa.',
      });
    }

    if (transaction.paymentGateway === 'MERCADO_PAGO' && transaction.mercadoPagoId) {
      try {
        let activeRefundClient = refundClient;
        if (transaction.product?.storeId) {
          const storeToken = await ensureValidStoreMpAccessToken(transaction.product.storeId);
          if (storeToken) {
            activeRefundClient = new PaymentRefund(
              new MercadoPagoConfig({ accessToken: storeToken.accessToken })
            );
          }
        }

        const idempotencyKey = `refund_cancel_${transaction.id}`;
        await activeRefundClient.create({
          payment_id: transaction.mercadoPagoId,
          requestOptions: { idempotencyKey },
        });
      } catch (mpError: any) {
        console.error(
          `❌ [TransactionController]: Fallo MP refund cancel tx ${transaction.id}:`,
          mpError?.message
        );
        return res.status(502).json({ error: 'Error procesando el reembolso en Mercado Pago.' });
      }
    }

    const restoredQty = transaction.product
      ? inferOrderQuantityFromAmounts(transaction.targetNetAmount, transaction.product.price)
      : 1;

    const updatedTransaction = await prisma.$transaction(async (tx) => {
      const t = await tx.transaction.update({
        where: { id },
        data: {
          state: 'REFUNDED',
          reservedUntil: null,
          history: {
            create: { oldState: transaction.state, newState: 'REFUNDED', actorId: userId },
          },
        },
      });
      if (transaction.productId && transaction.product?.type === 'PRODUCTO') {
        await restoreProductStock(transaction.productId, restoredQty, tx);
      }
      return t;
    });

    return res.json(updatedTransaction);
  } catch (error) {
    console.error('Error cancelando transacción:', error);
    return res.status(500).json({ error: 'Error interno.' });
  }
};

// 6. BORRADO LÓGICO (anti-IDOR)
export const deleteTransaction = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId;
  try {
    const transaction = await prisma.transaction.findUnique({
      where: { id },
      select: { id: true, buyerId: true, sellerId: true },
    });
    if (!transaction) return res.status(404).json({ error: 'No encontrada.' });

    if (transaction.buyerId === userId) {
      await prisma.transaction.update({ where: { id }, data: { deletedByBuyer: true } });
    } else if (transaction.sellerId === userId) {
      await prisma.transaction.update({ where: { id }, data: { deletedBySeller: true } });
    } else {
      return res.status(403).json({ error: 'No tienes permiso para eliminar esta operación.' });
    }

    return res.json({ message: 'Eliminada.' });
  } catch (error) {
    console.error('Error eliminando transacción:', error);
    return res.status(500).json({ error: 'Error al eliminar.' });
  }
};

// 7. POLLING / DETALLE POR ID (PIN visible EXCLUSIVAMENTE para el comprador — Task 66.2)
export const getTransactionById = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId;

    const transaction = await prisma.transaction.findUnique({
      where: { id },
      select: {
        id: true,
        buyerId: true,
        sellerId: true,
        productId: true,
        serviceId: true,
        state: true,
        paymentGateway: true,
        amount: true,
        grossAmount: true,
        platformFee: true,
        sellerPayout: true,
        sellerFinalAmount: true,
        isReverseMarket: true,
        reservedUntil: true,
        deliveryPinHash: true,
        deliveryPinEncrypted: true,
        deliveryPinVerifiedAt: true,
        createdAt: true,
        updatedAt: true,
        product: {
          select: {
            id: true,
            title: true,
            price: true,
            currency: true,
            type: true,
            deliveryMode: true,
            storeId: true,
          },
        },
        shipment: {
          select: {
            id: true,
            status: true,
            trackingNumber: true,
            dispatchStatus: true,
            distanceKm: true,
            shippingCost: true,
            estimatedDelivery: true,
          },
        },
      },
    });

    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.buyerId !== userId && transaction.sellerId !== userId) {
      return res.status(403).json({ error: 'No tienes permiso para ver esta transacción.' });
    }

    const isBuyer = transaction.buyerId === userId;
    const requiresDeliveryPin = Boolean(
      transaction.deliveryPinHash && !transaction.deliveryPinVerifiedAt
    );

    const buyerOnlyPin =
      isBuyer &&
      (transaction.state === 'PAID_HELD' || transaction.state === 'DELIVERY_CONFIRMED') &&
      !transaction.deliveryPinVerifiedAt
        ? revealBuyerDeliveryPin(transaction.deliveryPinEncrypted)
        : null;

    const { deliveryPinHash, deliveryPinEncrypted, ...safeTx } = transaction;

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      ...safeTx,
      requiresDeliveryPin,
      deliveryPin: buyerOnlyPin, // null para vendedor o estados cerrados
    });
  } catch (error) {
    console.error('Error obteniendo transacción por ID:', error);
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
};

// 8. ATAJO DE TESTING (bloqueado en producción — genera PIN si es producto físico)
export const simulatePayment = async (req: AuthRequest, res: Response) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({ error: 'Operación no permitida en producción.' });
  }

  try {
    const { id } = req.params;
    const existing = await prisma.transaction.findUnique({
      where: { id },
      select: { id: true, deliveryPinHash: true, product: { select: { type: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Transacción no encontrada.' });

    const pinMaterial =
      existing.product?.type === 'PRODUCTO' && !existing.deliveryPinHash
        ? generateDeliveryPinMaterial(existing.id)
        : null;

    const tx = await prisma.transaction.update({
      where: { id },
      data: {
        state: 'PAID_HELD',
        reservedUntil: null,
        ...(pinMaterial
          ? {
              deliveryPinHash: pinMaterial.deliveryPinHash,
              deliveryPinEncrypted: pinMaterial.deliveryPinEncrypted,
            }
          : {}),
      },
      select: { id: true, state: true, updatedAt: true },
    });
    return res.json({ message: 'Pago simulado OK', transaction: tx });
  } catch (error) {
    return res.status(500).json({ error: 'Error simulando pago' });
  }
};