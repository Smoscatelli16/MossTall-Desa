// src/controllers/commerce/paymentController.ts
import { Response } from 'express';
import { MercadoPagoConfig, Payment } from 'mercadopago';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { calculateCheckoutAmounts, round2 } from '../../utils/checkoutCalculator';
import { MAX_QUANTITY_PER_ORDER } from '../../utils/orderQuantity';
import {
  calculateRoadAwareShipping,
  validateNeoMandadosCoverage,
} from '../../utils/shippingCalculator';
import {
  reserveOrderItemsStockAtomic,
  restoreOrderItemsStock,
  StockLineItem,
} from '../../services/stockService';
import {
  buildOrderDisplayTitle,
  evaluateCartItemsForCheckout,
  RawCheckoutLine,
} from '../../services/cartEvaluationService';
import { buildTransactionFinancialData } from '../../utils/transactionState';
import { ensureValidStoreMpAccessToken } from '../auth/mpOAuthController';
import { generateDeliveryPinMaterial } from '../../services/deliveryPinService';
import { dispatchShipmentToNeoMandados } from '../../services/neoMandadosDispatchService';
import { notifyUser } from '../../services/notificationService';

const BRICK_RESERVATION_TTL_MS = 30 * 60 * 1000;

export const quoteCheckoutBreakdown = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const buyerId = req.userId;
    const {
      productId,
      variantId,
      items,
      quantity = 1,
      deliveryType,
      addressId,
      shippingCost = 0,
      applyGatewaySurcharge = false,
    } = req.body as {
      productId?: string;
      variantId?: string;
      items?: RawCheckoutLine[];
      quantity?: number;
      deliveryType?: 'DELIVERY' | 'PICKUP';
      addressId?: string;
      shippingCost?: number;
      applyGatewaySurcharge?: boolean;
    };

    const rawLines: RawCheckoutLine[] =
      Array.isArray(items) && items.length > 0
        ? items
        : productId
          ? [{ productId, variantId: variantId || null, quantity }]
          : [];

    const evaluation = await evaluateCartItemsForCheckout({
      rawLines,
      buyerId,
      deliveryType,
      requirePurchaseChecks: false,
    });

    if (!evaluation.ok) {
      res.status(evaluation.status).json({
        ...(evaluation.code ? { code: evaluation.code } : {}),
        error: evaluation.error,
      });
      return;
    }

    const safeShipping = Number(shippingCost);
    let validShipping = Number.isFinite(safeShipping) && safeShipping >= 0 ? safeShipping : 0;
    let distanceKm: number | null = null;
    let coverageInfo: {
      covered: boolean;
      message?: string;
      allowsPickupFallback: boolean;
    } = {
      covered: true,
      allowsPickupFallback: evaluation.allowsPickupFallback,
    };

    if (deliveryType === 'DELIVERY' && evaluation.hasPhysicalItem && addressId && buyerId) {
      const destAddress = await prisma.address.findFirst({
        where: { id: String(addressId), userId: buyerId },
        select: { latitude: true, longitude: true },
      });

      const originAddress = evaluation.store.address;
      if (
        destAddress?.latitude &&
        destAddress?.longitude &&
        originAddress?.latitude &&
        originAddress?.longitude
      ) {
        const cov = validateNeoMandadosCoverage(
          originAddress.latitude,
          originAddress.longitude,
          destAddress.latitude,
          destAddress.longitude
        );

        if (!cov.covered) {
          coverageInfo = {
            covered: false,
            message: cov.message,
            allowsPickupFallback: evaluation.allowsPickupFallback,
          };
          validShipping = 0;
        } else {
          const roadQuote = await calculateRoadAwareShipping(
            originAddress.latitude,
            originAddress.longitude,
            destAddress.latitude,
            destAddress.longitude
          );
          validShipping = roadQuote.shippingCost;
          distanceKm = roadQuote.distanceKm;
        }
      }
    }

    const validMpToken =
      evaluation.store.mpCollectorId && evaluation.store.mpAccessToken
        ? await ensureValidStoreMpAccessToken(evaluation.store.id)
        : null;

    const breakdown = calculateCheckoutAmounts({
      productPrice: evaluation.subtotal,
      shippingCost: validShipping,
      applyGatewaySurcharge: Boolean(applyGatewaySurcharge),
    });

    const firstItem = evaluation.items[0];
    res.json({
      storeId: evaluation.store.id,
      storeName: evaluation.store.name,
      productId: firstItem.productId,
      quantity: evaluation.totalUnits,
      unitPrice: firstItem.unitPrice,
      subtotal: evaluation.subtotal,
      items: evaluation.items,
      distanceKm,
      coverage: coverageInfo,
      maxQuantity:
        firstItem.type === 'PRODUCTO'
          ? Math.min(firstItem.availableStock, MAX_QUANTITY_PER_ORDER)
          : 1,
      isMpSplitEnabled: Boolean(validMpToken),
      breakdown,
    });
  } catch (error) {
    console.error('❌ [PaymentController]: Error en quoteCheckoutBreakdown:', error);
    res.status(500).json({ error: 'Error interno al calcular el resumen de cobro.' });
  }
};

export const processMercadoPagoBrick = async (req: AuthRequest, res: Response): Promise<void> => {
  const buyerId = req.userId;
  if (!buyerId) {
    res.status(401).json({ error: 'No autorizado.' });
    return;
  }

  const {
    productId,
    variantId,
    items,
    quantity = 1,
    deliveryType = 'PICKUP',
    addressId,
    idempotencyKey,
    brickFormData,
  } = req.body as {
    productId?: string;
    variantId?: string;
    items?: RawCheckoutLine[];
    quantity?: number;
    deliveryType?: 'DELIVERY' | 'PICKUP';
    addressId?: string;
    idempotencyKey?: string;
    brickFormData?: {
      token?: string;
      payment_method_id?: string;
      issuer_id?: string | number;
      installments?: number;
      payer?: {
        email?: string;
        identification?: { type?: string; number?: string };
      };
    };
  };

  const rawLines: RawCheckoutLine[] =
    Array.isArray(items) && items.length > 0
      ? items
      : productId
        ? [{ productId, variantId: variantId || null, quantity }]
        : [];

  if (rawLines.length === 0 || !brickFormData?.payment_method_id) {
    res.status(400).json({ error: 'Faltan datos de los productos o del método de pago del Brick.' });
    return;
  }

  let reservedStockItems: StockLineItem[] = [];

  try {
    const [evaluation, buyer] = await Promise.all([
      evaluateCartItemsForCheckout({
        rawLines,
        buyerId,
        deliveryType,
        requirePurchaseChecks: true,
      }),
      prisma.user.findUnique({
        where: { id: buyerId },
        select: { email: true, dni: true },
      }),
    ]);

    if (!evaluation.ok) {
      res.status(evaluation.status).json({
        ...(evaluation.code ? { code: evaluation.code } : {}),
        error: evaluation.error,
      });
      return;
    }

    const validMpToken = await ensureValidStoreMpAccessToken(evaluation.store.id);
    if (!validMpToken) {
      res.status(409).json({
        error: 'MP_OAUTH_NOT_LINKED',
        message:
          'La vinculación de Mercado Pago de este comercio no está activa o expiró. Podés abonar por transferencia.',
      });
      return;
    }

    let shippingCost = 0;
    let distanceKm: number | null = null;
    let destinationAddressId: string | null = null;
    let originAddressId: string | null = null;

    if (deliveryType === 'DELIVERY' && evaluation.hasPhysicalItem) {
      if (!addressId) {
        res.status(400).json({ error: 'Debes seleccionar un domicilio de entrega.' });
        return;
      }

      const destAddress = await prisma.address.findFirst({
        where: { id: String(addressId), userId: buyerId },
        select: { id: true, latitude: true, longitude: true },
      });

      if (!destAddress || !destAddress.latitude || !destAddress.longitude) {
        res.status(400).json({ error: 'El domicilio de entrega no tiene coordenadas válidas.' });
        return;
      }

      const originAddress = evaluation.store.address;
      if (!originAddress || !originAddress.latitude || !originAddress.longitude) {
        res.status(400).json({ error: 'El comercio no tiene domicilio comercial geolocalizado.' });
        return;
      }

      const coverage = validateNeoMandadosCoverage(
        originAddress.latitude,
        originAddress.longitude,
        destAddress.latitude,
        destAddress.longitude
      );

      if (!coverage.covered) {
        res.status(422).json({
          error: 'OUT_OF_COVERAGE_AREA',
          message: coverage.message,
          allowsPickupFallback: evaluation.allowsPickupFallback,
        });
        return;
      }

      const calc = await calculateRoadAwareShipping(
        originAddress.latitude,
        originAddress.longitude,
        destAddress.latitude,
        destAddress.longitude
      );
      shippingCost = calc.shippingCost;
      distanceKm = calc.distanceKm;
      destinationAddressId = destAddress.id;
      originAddressId = originAddress.id;
    }

    const applySurcharge = brickFormData.payment_method_id !== 'account_money';
    const { amounts, prismaData } = buildTransactionFinancialData({
      productPrice: evaluation.subtotal,
      shippingCost,
      applyGatewaySurcharge: applySurcharge,
    });

    const stockToReserve: StockLineItem[] = evaluation.items
      .filter((i) => i.type === 'PRODUCTO')
      .map((i) => ({
        productId: i.productId,
        variantId: i.variantId,
        quantity: i.quantity,
      }));

    const reservedUntil = evaluation.hasPhysicalItem
      ? new Date(Date.now() + BRICK_RESERVATION_TTL_MS)
      : null;

    const createdTx = await prisma.$transaction(async (tx) => {
      if (stockToReserve.length > 0) {
        await reserveOrderItemsStockAtomic(tx, stockToReserve);
      }

      const newTx = await tx.transaction.create({
        data: {
          buyerId,
          sellerId: evaluation.store.ownerId,
          storeId: evaluation.store.id,
          productId: evaluation.items[0].productId,
          paymentGateway: 'MERCADO_PAGO',
          state: 'PENDING',
          reservedUntil,
          ...prismaData,
          items: {
            create: evaluation.items.map((i) => ({
              productId: i.productId,
              variantId: i.variantId,
              titleSnapshot: i.titleSnapshot,
              variantLabelSnapshot: i.variantLabelSnapshot,
              unitPrice: new Prisma.Decimal(i.unitPrice),
              quantity: i.quantity,
              lineTotal: new Prisma.Decimal(i.lineTotal),
            })),
          },
          history: {
            create: {
              newState: 'PENDING',
              actorId: buyerId,
            },
          },
        },
        include: { items: true },
      });

      if (
        deliveryType === 'DELIVERY' &&
        evaluation.hasPhysicalItem &&
        originAddressId &&
        destinationAddressId
      ) {
        await tx.shipment.create({
          data: {
            transactionId: newTx.id,
            status: 'PENDING',
            dispatchStatus: 'DISPATCH_PENDING',
            originAddressId,
            destinationAddressId,
            distanceKm,
            shippingCost: new Prisma.Decimal(shippingCost),
          },
        });
      }

      return newTx;
    });

    reservedStockItems = stockToReserve;

    const sellerMpClient = new MercadoPagoConfig({
      accessToken: validMpToken.accessToken,
      options: {
        idempotencyKey: idempotencyKey || `brick_${createdTx.id}`,
      },
    });
    const mpPayment = new Payment(sellerMpClient);

    const payerEmail = brickFormData.payer?.email || buyer?.email || 'comprador@missionvende.com.ar';
    const itemLabel = buildOrderDisplayTitle(evaluation.store.name, evaluation.items);

    const mpResult = await mpPayment.create({
      body: {
        transaction_amount: round2(amounts.buyerTotal),
        application_fee: round2(amounts.applicationFee),
        description: `${itemLabel} — Mission Vende`.slice(0, 220),
        external_reference: createdTx.id,
        payment_method_id: brickFormData.payment_method_id,
        ...(brickFormData.token ? { token: brickFormData.token } : {}),
        ...(brickFormData.issuer_id ? { issuer_id: Number(brickFormData.issuer_id) } : {}),
        installments: Number(brickFormData.installments) || 1,
        payer: {
          email: payerEmail,
          ...(brickFormData.payer?.identification?.number
            ? {
                identification: {
                  type: brickFormData.payer.identification.type || 'DNI',
                  number: brickFormData.payer.identification.number,
                },
              }
            : buyer?.dni
              ? { identification: { type: 'DNI', number: buyer.dni } }
              : {}),
        },
      },
    });

    const mpStatus = String(mpResult.status || '').toLowerCase();
    const mpPaymentId = mpResult.id ? String(mpResult.id) : null;

    if (mpStatus === 'approved' && mpPaymentId) {
      const pinMaterial = evaluation.hasPhysicalItem
        ? generateDeliveryPinMaterial(createdTx.id)
        : null;

      const updatedTx = await prisma.$transaction(async (tx) => {
        const current = await tx.transaction.findUnique({ where: { id: createdTx.id } });
        if (!current || current.state === 'PAID_HELD') return current;

        return tx.transaction.update({
          where: { id: createdTx.id },
          data: {
            state: 'PAID_HELD',
            mercadoPagoId: mpPaymentId,
            reservedUntil: null,
            ...(pinMaterial && !current.deliveryPinHash
              ? {
                  deliveryPinHash: pinMaterial.deliveryPinHash,
                  deliveryPinEncrypted: pinMaterial.deliveryPinEncrypted,
                }
              : {}),
            history: {
              create: {
                oldState: current.state,
                newState: 'PAID_HELD',
                actorId: `MP_BRICK_${mpPaymentId}`,
              },
            },
          },
        });
      });

      if (deliveryType === 'DELIVERY' && evaluation.hasPhysicalItem) {
        void dispatchShipmentToNeoMandados(createdTx.id).catch((e) =>
          console.error('⚠️ Error desacoplado despachando Neo Mandados post-Brick:', e)
        );
      }

      notifyUser({
        userId: evaluation.store.ownerId,
        type: 'SALE_PAID',
        title: '¡Nueva venta acreditada!',
        body: `Recibiste un pedido en ${evaluation.store.name} por $${amounts.productPrice.toLocaleString('es-AR')} (${itemLabel}).`,
        link: `/chat/${createdTx.id}`,
      });

      res.status(201).json({
        status: 'approved',
        mpStatus,
        mpStatusDetail: mpResult.status_detail || null,
        quantity: evaluation.totalUnits,
        transaction: updatedTx,
        breakdown: amounts,
      });
      return;
    }

    if (mpStatus === 'in_process' || mpStatus === 'pending') {
      if (mpPaymentId) {
        await prisma.transaction.update({
          where: { id: createdTx.id },
          data: { mercadoPagoId: mpPaymentId },
        });
      }

      res.status(202).json({
        status: 'pending',
        mpStatus,
        mpStatusDetail: mpResult.status_detail || null,
        quantity: evaluation.totalUnits,
        transaction: createdTx,
        breakdown: amounts,
      });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.transaction.update({
        where: { id: createdTx.id },
        data: {
          state: 'REFUNDED',
          reservedUntil: null,
          history: {
            create: {
              oldState: 'PENDING',
              newState: 'REFUNDED',
              actorId: `MP_BRICK_REJECTED_${mpResult.status_detail || 'REJECTED'}`,
            },
          },
        },
      });
      if (reservedStockItems.length > 0) {
        await restoreOrderItemsStock(reservedStockItems, tx);
      }
    });

    res.status(402).json({
      error: 'PAYMENT_REJECTED',
      mpStatus,
      mpStatusDetail: mpResult.status_detail || 'Pago rechazado por la entidad emisora.',
    });
  } catch (error: any) {
    if (error?.message === 'INSUFFICIENT_STOCK') {
      res.status(409).json({
        error: 'El stock disponible cambió mientras procesábamos tu compra. Actualizá las cantidades.',
      });
      return;
    }

    console.error('❌ [PaymentController]: Error procesando Brick:', error?.cause || error?.message);
    if (reservedStockItems.length > 0) {
      await restoreOrderItemsStock(reservedStockItems).catch(() => {});
    }
    res.status(502).json({
      error: 'Error al procesar el pago con Mercado Pago.',
    });
  }
};