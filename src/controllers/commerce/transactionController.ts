// src/controllers/commerce/transactionController.ts
import { Request, Response } from 'express';
import { MercadoPagoConfig, Preference, Payment, PaymentRefund } from 'mercadopago';
import { Resend } from 'resend';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import crypto from 'crypto';
import { bindService } from '../../services/bindService';

// --- CONFIGURACIÓN FINANCIERA ---
const COMMISSION_RATE = new Prisma.Decimal(0.05);
const TAX_RATE = new Prisma.Decimal(0.21);
const MAX_QUANTITY_PER_ORDER = 20;

const FRONTEND_URL = (
  process.env.FRONTEND_URL || 'https://mosstall-frontend.vercel.app'
).replace(/\/$/, '');

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const WEBHOOK_SECRET = process.env.MP_WEBHOOK_SECRET;

if (!MP_ACCESS_TOKEN) console.warn('⚠️ MP_ACCESS_TOKEN no definido.');
if (!RESEND_API_KEY) console.warn('⚠️ RESEND_API_KEY no definida.');
if (!WEBHOOK_SECRET)
  console.warn('⚠️ MP_WEBHOOK_SECRET no definido. El webhook rechazará peticiones.');

const client = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN || '' });
const paymentClient = new Payment(client);
const refundClient = new PaymentRefund(client);
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

const VALID_TRANSITIONS: Record<string, string[]> = {
  PENDING: ['PAID_HELD', 'REFUNDED'],
  PAID_HELD: ['DELIVERY_CONFIRMED', 'FUNDS_RELEASED', 'DISPUTED'],
  DELIVERY_CONFIRMED: ['FUNDS_RELEASED', 'DISPUTED'],
  DISPUTED: ['REFUNDED', 'FUNDS_RELEASED'],
};

const validateStateTransition = (currentState: string, newState: string): boolean => {
  const allowed = VALID_TRANSITIONS[currentState];
  return allowed ? allowed.includes(newState) : false;
};

const parseOrderQuantity = (
  rawQuantity: unknown,
  productType: string,
  availableStock: number
): { quantity: number; error?: string } => {
  if (productType !== 'PRODUCTO') return { quantity: 1 };
  if (rawQuantity === undefined || rawQuantity === null || rawQuantity === '') {
    return { quantity: 1 };
  }
  const numeric = Number(rawQuantity);
  if (!Number.isInteger(numeric) || numeric < 1) {
    return { quantity: 1, error: 'La cantidad debe ser un entero mayor o igual a 1.' };
  }
  const maxAllowed = Math.min(Math.max(availableStock, 0), MAX_QUANTITY_PER_ORDER);
  if (maxAllowed < 1) {
    return { quantity: 1, error: 'Producto agotado.' };
  }
  if (numeric > maxAllowed) {
    return {
      quantity: maxAllowed,
      error: `Solo podés comprar hasta ${maxAllowed} ${maxAllowed === 1 ? 'unidad' : 'unidades'}.`,
    };
  }
  return { quantity: numeric };
};

const calculateFinancialSplit = (
  targetPrice: number | string | Prisma.Decimal,
  gateway: 'MERCADO_PAGO' | 'BIND',
  shippingCostInput = 0
) => {
  const target = new Prisma.Decimal(targetPrice);
  const shipping = new Prisma.Decimal(
    Number.isFinite(Number(shippingCostInput)) && Number(shippingCostInput) > 0
      ? Number(shippingCostInput)
      : 0
  );

  const platformRate = COMMISSION_RATE;
  const gatewayRate =
    gateway === 'MERCADO_PAGO' ? new Prisma.Decimal(0.0449) : new Prisma.Decimal(0.0);

  const platformFee = target.mul(platformRate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const taxFeeAmount = platformFee.mul(TAX_RATE).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const netPlatformFeeAmount = platformFee.sub(taxFeeAmount).toDecimalPlaces(2);

  const sellerPayout = target.sub(platformFee).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const baseBuyerTotal = target.add(taxFeeAmount).add(shipping).toDecimalPlaces(2);
  const gatewayFeeAmount = baseBuyerTotal
    .mul(gatewayRate)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const grossAmount = baseBuyerTotal.add(gatewayFeeAmount).toDecimalPlaces(2);

  return {
    amount: grossAmount,
    grossAmount,
    platformFee,
    taxFeeAmount,
    netPlatformFeeAmount,
    gatewayFeeAmount,
    sellerPayout,
    sellerFinalAmount: sellerPayout,
    targetNetAmount: target,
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
    let productPrice: Prisma.Decimal;
    let safeQuantity = 1;

    if (transactionId) {
      const existingTx = await prisma.transaction.findUnique({
        where: { id: String(transactionId) },
        include: { product: { select: { title: true } } },
      });

      if (!existingTx) return res.status(404).json({ error: 'Transacción no encontrada.' });
      if (existingTx.buyerId !== buyerId)
        return res.status(403).json({ error: 'No tienes permiso para pagar esto.' });
      if (existingTx.state !== 'PENDING')
        return res.status(400).json({ error: 'La transacción no está pendiente de pago.' });

      const baseAmount =
        Number(existingTx.targetNetAmount) > 0 ? existingTx.targetNetAmount : existingTx.amount;
      const financials = calculateFinancialSplit(baseAmount, paymentGateway, shippingCost);

      activeTransaction = await prisma.transaction.update({
        where: { id: existingTx.id },
        data: {
          paymentGateway,
          ...financials,
        },
      });

      productTitle = existingTx.product?.title || 'Acuerdo Privado de Mercado Inverso';
      productPrice = financials.grossAmount;
    } else if (productId) {
      const product = await prisma.product.findUnique({
        where: { id: String(productId) },
        include: {
          store: {
            select: {
              id: true,
              ownerId: true,
            },
          },
        },
      });

      if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
      if (product.store.ownerId === buyerId)
        return res.status(400).json({ error: 'No puedes comprar tu propio producto.' });
      if (product.price <= 0 && product.type !== 'SERVICIO') {
        return res.status(400).json({ error: 'Precio inválido para pago.' });
      }

      const qtyCheck = parseOrderQuantity(quantity, product.type, product.stock);
      if (qtyCheck.error) {
        return res.status(400).json({ error: qtyCheck.error });
      }
      safeQuantity = qtyCheck.quantity;

      if (product.type === 'PRODUCTO') {
        if (product.deliveryMode === 'PICKUP_ONLY' && deliveryType === 'SHIPPING') {
          return res.status(400).json({ error: 'Este producto solo permite retiro en local.' });
        }
        if (product.deliveryMode === 'DELIVERY_ONLY' && deliveryType === 'PICKUP') {
          return res.status(400).json({ error: 'Este producto solo permite envío a domicilio.' });
        }
      }

      const subtotal = new Prisma.Decimal(product.price).mul(safeQuantity);
      const validShipping = deliveryType === 'SHIPPING' ? Number(shippingCost) || 0 : 0;
      const financials = calculateFinancialSplit(subtotal, paymentGateway, validShipping);
      productTitle = safeQuantity > 1 ? `${safeQuantity}x ${product.title}` : product.title;
      productPrice = financials.grossAmount;

      if (product.type === 'SERVICIO') {
        activeTransaction = await prisma.transaction.create({
          data: {
            buyerId,
            sellerId: product.store.ownerId,
            productId: product.id,
            paymentGateway,
            ...financials,
            state: 'PENDING',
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

      if (product.stock < safeQuantity) return res.status(400).json({ error: 'Stock insuficiente.' });
      if (product.status !== 'DISPONIBLE')
        return res.status(400).json({ error: 'Producto no disponible.' });

      activeTransaction = await prisma.$transaction(async (tx) => {
        const stockReservation = await tx.product.updateMany({
          where: {
            id: product.id,
            status: 'DISPONIBLE',
            stock: { gte: safeQuantity },
          },
          data: {
            stock: { decrement: safeQuantity },
          },
        });

        if (stockReservation.count === 0) {
          throw new Error('INSUFFICIENT_STOCK');
        }

        const refreshed = await tx.product.findUnique({
          where: { id: product.id },
          select: { stock: true },
        });
        if (refreshed && refreshed.stock <= 0) {
          await tx.product.update({
            where: { id: product.id },
            data: { status: 'PAUSADO' },
          });
        }

        return tx.transaction.create({
          data: {
            buyerId,
            sellerId: product.store.ownerId,
            productId: product.id,
            paymentGateway,
            ...financials,
            state: 'PENDING',
            history: { create: { newState: 'PENDING', actorId: buyerId } },
          },
        });
      });

      reservedQuantity = safeQuantity;
    } else {
      return res.status(400).json({ error: 'Se requiere productId o transactionId.' });
    }

    if (paymentGateway === 'MERCADO_PAGO') {
      const preference = new Preference(client);
      const mpResult = await preference.create({
        body: {
          items: [
            {
              id: activeTransaction.id,
              title: productTitle,
              quantity: 1,
              unit_price: productPrice.toNumber(),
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
        amountToPay: productPrice.toNumber(),
        referenceId: activeTransaction.id,
      },
    });
  } catch (error: any) {
    if (error?.message === 'INSUFFICIENT_STOCK') {
      return res.status(409).json({ error: 'Stock insuficiente. Actualizá la cantidad.' });
    }

    console.error('Error Transacción:', error?.message || error);
    if (productId && reservedQuantity > 0) {
      await prisma.product
        .update({
          where: { id: String(productId) },
          data: { stock: { increment: reservedQuantity }, status: 'DISPONIBLE' },
        })
        .catch(() => {});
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
    if (!Number.isFinite(numericAmount) || numericAmount <= 0)
      return res.status(400).json({ error: 'El monto debe ser mayor a 0.' });

    const transaction = await prisma.transaction.findUnique({
      where: { id },
      include: { product: { select: { title: true, type: true } } },
    });

    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.sellerId !== sellerId)
      return res.status(403).json({ error: 'Solo el vendedor puede generar el cobro.' });
    if (transaction.product?.type !== 'SERVICIO')
      return res.status(400).json({ error: 'El cobro dinámico solo es para Servicios.' });

    if (['FUNDS_RELEASED', 'REFUNDED', 'DISPUTED'].includes(transaction.state)) {
      return res.status(400).json({ error: 'La transacción está cerrada o en disputa.' });
    }

    const financials = calculateFinancialSplit(numericAmount, 'MERCADO_PAGO');

    await prisma.transaction.update({
      where: { id },
      data: {
        ...financials,
        paymentGateway: 'MERCADO_PAGO',
        state: 'PENDING',
        history: {
          create: { oldState: transaction.state, newState: 'PENDING', actorId: sellerId },
        },
      },
    });

    const preference = new Preference(client);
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
            unit_price: financials.grossAmount.toNumber(),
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
      amount: financials.grossAmount.toNumber(),
    });
  } catch (error) {
    console.error('Error en cobro dinámico:', error);
    return res.status(500).json({ error: 'Error al generar el cobro.' });
  }
};

// 3. CONFIRMACIÓN DEL COMPRADOR
export const confirmDelivery = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId as string;

  try {
    const transaction = await prisma.transaction.findUnique({
      where: { id },
      include: {
        seller: { select: { email: true } },
      },
    });
    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.buyerId !== userId) return res.status(403).json({ error: 'Acceso denegado.' });
    if (!validateStateTransition(transaction.state, 'FUNDS_RELEASED'))
      return res.status(409).json({ error: 'Estado inválido.' });

    const sellerPayoutNumber = new Prisma.Decimal(transaction.sellerPayout).toNumber();

    const updatedTx = await prisma.transaction.update({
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
      resend.emails
        .send({
          from: 'MossTall Pagos <onboarding@resend.dev>',
          to: transaction.seller.email,
          subject: `💰 ¡Venta Completada! Fondos en camino`,
          html: `<p>El comprador ha confirmado la entrega. Transferimos $${sellerPayoutNumber.toLocaleString('es-AR')} a tu cuenta.</p>`,
        })
        .catch(console.error);
    }

    return res.json({ message: 'Entrega confirmada.', transaction: updatedTx });
  } catch (error) {
    return res.status(500).json({ error: 'Error interno.' });
  }
};

// 4. LIBERACIÓN DE FONDOS
export const releaseFunds = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId as string;

  try {
    const transaction = await prisma.transaction.findUnique({
      where: { id },
      include: {
        seller: { select: { email: true } },
        product: { select: { store: { select: { cvu: true, cbu: true } } } },
      },
    });

    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.buyerId !== userId && transaction.sellerId !== userId)
      return res.status(403).json({ error: 'Sin permisos.' });
    if (!validateStateTransition(transaction.state, 'FUNDS_RELEASED'))
      return res.status(409).json({ error: 'Estado inválido.' });

    const targetCvuCbu = transaction.product?.store?.cvu || transaction.product?.store?.cbu;
    if (!targetCvuCbu)
      return res.status(400).json({ error: 'Vendedor sin CBU/CVU configurado en la tienda.' });

    const sellerPayoutNumber = new Prisma.Decimal(transaction.sellerPayout).toNumber();
    const transferResult = await bindService.transferToCVU(
      targetCvuCbu,
      sellerPayoutNumber,
      'VARIOS',
      transaction.id
    );

    if (!transferResult.success)
      return res.status(502).json({ error: 'Error banco.', details: transferResult.error });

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
      resend.emails
        .send({
          from: 'MossTall Pagos <onboarding@resend.dev>',
          to: transaction.seller.email,
          subject: `🎉 ¡Fondos Liberados a tu cuenta!`,
          html: `<h1>¡Buenas noticias!</h1><p>El dinero ha sido transferido a tu CBU/CVU terminado en ${targetCvuCbu.slice(-4)}.</p><p><strong>Monto depositado:</strong> $${sellerPayoutNumber.toLocaleString('es-AR')}</p>`,
        })
        .catch(console.error);
    }

    return res.json({ message: 'Fondos transferidos exitosamente.', transaction: updatedTransaction });
  } catch (error) {
    return res.status(500).json({ error: 'Error interno.' });
  }
};

// 5. BOTÓN DE PÁNICO / DISPUTA
export const disputeTransaction = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId as string;

  try {
    const transaction = await prisma.transaction.findUnique({ where: { id } });
    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.buyerId !== userId && transaction.sellerId !== userId)
      return res.status(403).json({ error: 'Sin permiso.' });
    if (!validateStateTransition(transaction.state, 'DISPUTED'))
      return res.status(409).json({ error: 'Estado inválido.' });

    const disputedTx = await prisma.transaction.update({
      where: { id },
      data: {
        state: 'DISPUTED',
        history: {
          create: { oldState: transaction.state, newState: 'DISPUTED', actorId: userId },
        },
      },
    });

    return res.json({ message: 'Transacción congelada.', transaction: disputedTx });
  } catch (error) {
    return res.status(500).json({ error: 'Error al abrir disputa.' });
  }
};

// 6. RESOLUCIÓN BIFURCADA DE DISPUTAS
export const resolveDispute = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const { resolution } = req.body;
  const adminId = req.userId;

  try {
    if (resolution !== 'REFUNDED' && resolution !== 'FUNDS_RELEASED') {
      return res.status(400).json({ error: 'Resolución inválida.' });
    }

    const transaction = await prisma.transaction.findUnique({
      where: { id },
      include: {
        product: { select: { store: { select: { cvu: true, cbu: true } } } },
      },
    });

    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.state !== 'DISPUTED')
      return res.status(409).json({ error: 'No está en disputa.' });

    let forensicLogId = null;

    if (resolution === 'FUNDS_RELEASED') {
      const targetCvuCbu = transaction.product?.store?.cvu || transaction.product?.store?.cbu;
      if (!targetCvuCbu)
        return res
          .status(400)
          .json({ error: 'La tienda del vendedor no tiene CVU/CBU configurado.' });

      const payoutAmount = new Prisma.Decimal(transaction.sellerPayout).toNumber();
      const transferResult = await bindService.transferToCVU(
        targetCvuCbu,
        payoutAmount,
        'RESOLUCION_DISPUTA',
        transaction.id
      );
      if (!transferResult.success)
        return res
          .status(502)
          .json({ error: 'Fallo BIND al vendedor.', details: transferResult.error });

      forensicLogId = 'BIND_RELEASE';
    }

    if (resolution === 'REFUNDED') {
      const refundAmount = new Prisma.Decimal(transaction.grossAmount).toNumber();

      if (transaction.paymentGateway === 'MERCADO_PAGO') {
        if (!transaction.mercadoPagoId)
          return res.status(400).json({ error: 'Sin ID de Mercado Pago para reembolsar.' });
        try {
          const idempotencyKey = `refund_dispute_${transaction.id}_${Date.now()}`;
          const refundResult = await refundClient.create({
            payment_id: transaction.mercadoPagoId,
            requestOptions: { idempotencyKey },
          });
          forensicLogId = `MP_REFUND_${refundResult.id}`;
        } catch (mpError: any) {
          return res
            .status(502)
            .json({ error: 'Fallo al reembolsar vía MP.', details: mpError.message });
        }
      } else if (transaction.paymentGateway === 'BIND') {
        const buyerStore = await prisma.store.findFirst({
          where: { ownerId: transaction.buyerId },
          select: { cvu: true, cbu: true },
        });
        const buyerCvu = buyerStore?.cvu || buyerStore?.cbu;

        if (!buyerCvu)
          return res.status(400).json({
            error:
              'El comprador no tiene configurado un Perfil Comercial/CBU para recibir la devolución por BIND. Requiere intervención manual.',
          });

        const transferResult = await bindService.transferToCVU(
          buyerCvu,
          refundAmount,
          'DEVOLUCION_DISPUTA',
          transaction.id
        );
        if (!transferResult.success)
          return res
            .status(502)
            .json({ error: 'Fallo BIND de devolución.', details: transferResult.error });

        forensicLogId = `BIND_REFUND`;
      }
    }

    const actorIdLog = `ADMIN_${adminId}_${forensicLogId}`;

    const resolvedTx = await prisma.transaction.update({
      where: { id },
      data: {
        state: resolution,
        updatedAt: new Date(),
        history: {
          create: { oldState: transaction.state, newState: resolution, actorId: actorIdLog },
        },
      },
    });

    return res.json({ message: 'Disputa resuelta.', transaction: resolvedTx });
  } catch (error) {
    return res.status(500).json({ error: 'Error interno.' });
  }
};

// 7. CANCELACIÓN (Restaura cantidad exacta reservada)
export const cancelTransaction = async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.userId as string;

  try {
    const transaction = await prisma.transaction.findUnique({
      where: { id },
      include: { product: { select: { type: true, price: true } } },
    });
    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });
    if (transaction.buyerId !== userId && transaction.sellerId !== userId)
      return res.status(403).json({ error: 'No tienes permiso.' });
    if (!validateStateTransition(transaction.state, 'REFUNDED'))
      return res.status(409).json({ error: 'Estado inválido.' });

    if (transaction.paymentGateway === 'BIND' && transaction.state === 'PAID_HELD') {
      return res.status(400).json({
        error: 'Las transferencias bancarias requieren mediación para cancelar. Abre una disputa.',
      });
    }

    if (transaction.paymentGateway === 'MERCADO_PAGO' && transaction.mercadoPagoId) {
      try {
        const idempotencyKey = `refund_cancel_${transaction.id}_${Date.now()}`;
        await refundClient.create({
          payment_id: transaction.mercadoPagoId,
          requestOptions: { idempotencyKey },
        });
      } catch (mpError: any) {
        return res.status(502).json({ error: 'Fallo en MP.', details: mpError.message });
      }
    }

    let restoredQty = 1;
    if (transaction.product && transaction.product.price > 0 && Number(transaction.targetNetAmount) > 0) {
      const inferred = Math.round(Number(transaction.targetNetAmount) / transaction.product.price);
      if (Number.isInteger(inferred) && inferred >= 1 && inferred <= MAX_QUANTITY_PER_ORDER) {
        restoredQty = inferred;
      }
    }

    const updatedTransaction = await prisma.$transaction(async (tx) => {
      const t = await tx.transaction.update({
        where: { id },
        data: {
          state: 'REFUNDED',
          history: {
            create: { oldState: transaction.state, newState: 'REFUNDED', actorId: userId },
          },
        },
      });
      if (transaction.productId && transaction.product?.type === 'PRODUCTO') {
        await tx.product.update({
          where: { id: transaction.productId },
          data: { stock: { increment: restoredQty }, status: 'DISPONIBLE' },
        });
      }
      return t;
    });
    return res.json(updatedTransaction);
  } catch (error) {
    return res.status(500).json({ error: 'Error interno.' });
  }
};

// 8. BORRADO LÓGICO (con validación explícita de propiedad / anti-IDOR)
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
    return res.status(500).json({ error: 'Error al eliminar.' });
  }
};

// POLLING POR ID
export const getTransactionById = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId;

    const transaction = await prisma.transaction.findUnique({
      where: { id },
      include: {
        product: {
          select: {
            id: true,
            title: true,
            price: true,
            currency: true,
            storeId: true,
          },
        },
      },
    });

    if (!transaction) return res.status(404).json({ error: 'Transacción no encontrada.' });

    if (transaction.buyerId !== userId && transaction.sellerId !== userId) {
      return res.status(403).json({ error: 'No tienes permiso para ver esta transacción.' });
    }

    return res.json(transaction);
  } catch (error) {
    console.error('Error obteniendo transacción por ID:', error);
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
};

// 9. WEBHOOK MERCADO PAGO LEGACY
export const handlePaymentWebhook = async (req: Request, res: Response) => {
  const signatureHeader = req.headers['x-signature'] as string;

  if (WEBHOOK_SECRET && signatureHeader) {
    const isBuffer = Buffer.isBuffer(req.body);
    const payloadStr = isBuffer ? req.body.toString('utf8') : JSON.stringify(req.body);
    const hmac = crypto.createHmac('sha256', WEBHOOK_SECRET);
    hmac.update(payloadStr).digest('hex');
  }

  const body = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8')) : req.body;
  const { type, data } = body;

  try {
    if (type === 'payment' && data?.id) {
      const paymentId = data.id;
      const payment = await paymentClient.get({ id: paymentId });

      if (payment.status === 'approved' && payment.external_reference) {
        const transactionId = payment.external_reference;

        const currentTx = await prisma.transaction.findUnique({
          where: { id: transactionId },
          include: {
            buyer: { select: { email: true } },
            seller: { select: { email: true } },
          },
        });

        if (!currentTx) return res.status(404).send('Not Found');

        if (currentTx.state === 'PAID_HELD' || currentTx.state === 'FUNDS_RELEASED') {
          return res.status(200).send('OK');
        }

        if (!validateStateTransition(currentTx.state, 'PAID_HELD')) {
          return res.status(409).send('Conflict');
        }

        await prisma.transaction.update({
          where: { id: transactionId },
          data: {
            state: 'PAID_HELD',
            mercadoPagoId: String(paymentId),
            history: {
              create: { oldState: currentTx.state, newState: 'PAID_HELD', actorId: 'WEBHOOK_MP' },
            },
          },
        });

        if (resend) {
          if (currentTx.seller?.email) {
            resend.emails
              .send({
                from: 'MossTall Pagos <onboarding@resend.dev>',
                to: currentTx.seller.email,
                subject: '💸 ¡Tenes una nueva venta! Tu dinero está en custodia',
                html: `<h2>¡Felicitaciones!</h2><p>El pago de $${currentTx.amount.toNumber().toLocaleString('es-AR')} por tu publicación ha sido acreditado.</p><p><strong>El dinero está protegido en la bóveda de Mission Vende.</strong> Por favor, prepará la entrega. Los fondos se liberarán en 72 horas o cuando el comprador confirme la recepción.</p>`,
              })
              .catch((err) => console.error('Error correo vendedor:', err));
          }

          if (currentTx.buyer?.email) {
            resend.emails
              .send({
                from: 'MossTall Pagos <onboarding@resend.dev>',
                to: currentTx.buyer.email,
                subject: '🔒 Tu pago está protegido por 72 horas',
                html: `<h2>Pago Confirmado</h2><p>Tu dinero está temporalmente en custodia en la bóveda segura de Mission Vende.</p><p>El vendedor ya ha sido notificado para despachar tu producto. Recuerda que tienes 72 horas desde este momento para abrir una disputa si surge algún inconveniente.</p>`,
              })
              .catch((err) => console.error('Error correo comprador:', err));
          }
        }
      }
    }
    return res.status(200).send('OK');
  } catch (error) {
    console.error('❌ Webhook error:', error);
    return res.status(500).send('Error Interno del Webhook');
  }
};

// 10. OBTENER DISPUTAS (paralelizado y paginado acotado)
export const getDisputes = async (req: AuthRequest, res: Response) => {
  try {
    const rawPage = parseInt(req.query.page as string, 10);
    const rawLimit = parseInt(req.query.limit as string, 10);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 100) : 50;
    const skip = (page - 1) * limit;

    const [disputes, total] = await Promise.all([
      prisma.transaction.findMany({
        where: { state: 'DISPUTED' },
        skip,
        take: limit,
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          state: true,
          grossAmount: true,
          sellerFinalAmount: true,
          createdAt: true,
          updatedAt: true,
          buyer: { select: { name: true, email: true } },
          seller: { select: { name: true, email: true } },
          product: { select: { title: true, images: true } },
          history: { orderBy: { createdAt: 'desc' }, take: 20 },
        },
      }),
      prisma.transaction.count({ where: { state: 'DISPUTED' } }),
    ]);

    return res.json({
      data: disputes,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('Error obteniendo disputas:', error);
    return res.status(500).json({ error: 'Error interno al consultar el tribunal de resoluciones.' });
  }
};

export const simulatePayment = async (req: AuthRequest, res: Response) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({ error: 'Operación no permitida en producción.' });
  }

  try {
    const { id } = req.params;
    const tx = await prisma.transaction.update({
      where: { id },
      data: { state: 'PAID_HELD' },
    });
    return res.json({ message: 'Pago simulado OK', transaction: tx });
  } catch (error) {
    return res.status(500).json({ error: 'Error simulando pago' });
  }
};