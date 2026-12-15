// src/controllers/commerce/paymentController.ts
import { Response } from 'express';
import { MercadoPagoConfig, Payment } from 'mercadopago';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { calculateCheckoutAmounts, round2 } from '../../utils/checkoutCalculator';
import { MAX_QUANTITY_PER_ORDER, parseOrderQuantity } from '../../utils/orderQuantity';
import {
  calculateRoadAwareShipping,
  validateNeoMandadosCoverage,
  validateProductDeliveryMode,
} from '../../utils/shippingCalculator';
import { reserveProductStockAtomic, restoreProductStock } from '../../services/stockService';
import { buildTransactionFinancialData } from '../../utils/transactionState';
import { ensureValidStoreMpAccessToken } from '../auth/mpOAuthController';
import { generateDeliveryPinMaterial } from '../../services/deliveryPinService';
import { dispatchShipmentToNeoMandados } from '../../services/neoMandadosDispatchService';

const BRICK_RESERVATION_TTL_MS = 30 * 60 * 1000;

export const quoteCheckoutBreakdown = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const buyerId = req.userId;
    const {
      productId,
      quantity = 1,
      deliveryType,
      addressId,
      shippingCost = 0,
      applyGatewaySurcharge = false,
    } = req.body as {
      productId?: string;
      quantity?: number;
      deliveryType?: 'DELIVERY' | 'PICKUP';
      addressId?: string;
      shippingCost?: number;
      applyGatewaySurcharge?: boolean;
    };

    if (!productId) {
      res.status(400).json({ error: 'productId es obligatorio.' });
      return;
    }

    const product = await prisma.product.findUnique({
      where: { id: String(productId) },
      select: {
        id: true,
        price: true,
        stock: true,
        type: true,
        deliveryMode: true,
        store: {
          select: {
            id: true,
            name: true,
            mpCollectorId: true,
            mpAccessToken: true,
            address: {
              select: {
                latitude: true,
                longitude: true,
              },
            },
          },
        },
      },
    });

    if (!product) {
      res.status(404).json({ error: 'Producto no encontrado.' });
      return;
    }

    const qtyCheck = parseOrderQuantity(quantity, product.type, product.stock);
    if (qtyCheck.error) {
      res.status(400).json({ error: qtyCheck.error });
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
      allowsPickupFallback: product.deliveryMode !== 'DELIVERY_ONLY',
    };

    if (deliveryType === 'DELIVERY' && product.type === 'PRODUCTO' && addressId && buyerId) {
      const destAddress = await prisma.address.findFirst({
        where: { id: String(addressId), userId: buyerId },
        select: { latitude: true, longitude: true },
      });

      const originAddress = product.store.address;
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
            allowsPickupFallback: product.deliveryMode !== 'DELIVERY_ONLY',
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

    const subtotal = round2(product.price * qtyCheck.quantity);

    const validMpToken =
      product.store.mpCollectorId && product.store.mpAccessToken
        ? await ensureValidStoreMpAccessToken(product.store.id)
        : null;

    const breakdown = calculateCheckoutAmounts({
      productPrice: subtotal,
      shippingCost: validShipping,
      applyGatewaySurcharge: Boolean(applyGatewaySurcharge),
    });

    res.json({
      productId: product.id,
      quantity: qtyCheck.quantity,
      unitPrice: product.price,
      subtotal,
      distanceKm,
      coverage: coverageInfo,
      maxQuantity:
        product.type === 'PRODUCTO' ? Math.min(product.stock, MAX_QUANTITY_PER_ORDER) : 1,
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
    quantity = 1,
    deliveryType = 'PICKUP',
    addressId,
    idempotencyKey,
    brickFormData,
  } = req.body as {
    productId?: string;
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

  if (!productId || !brickFormData?.payment_method_id) {
    res.status(400).json({ error: 'Faltan datos del producto o del método de pago del Brick.' });
    return;
  }

  let reservedQuantity = 0;

  try {
    const [product, buyer] = await Promise.all([
      prisma.product.findUnique({
        where: { id: String(productId) },
        select: {
          id: true,
          title: true,
          price: true,
          stock: true,
          status: true,
          type: true,
          deliveryMode: true,
          store: {
            select: {
              id: true,
              ownerId: true,
              mpCollectorId: true,
              mpAccessToken: true,
              address: {
                select: {
                  id: true,
                  latitude: true,
                  longitude: true,
                },
              },
            },
          },
        },
      }),
      prisma.user.findUnique({
        where: { id: buyerId },
        select: { email: true, dni: true },
      }),
    ]);

    if (!product) {
      res.status(404).json({ error: 'Publicación no encontrada.' });
      return;
    }

    if (product.store.ownerId === buyerId) {
      res.status(400).json({ error: 'No podés comprar tu propia publicación.' });
      return;
    }

    if (product.status !== 'DISPONIBLE' || (product.type === 'PRODUCTO' && product.stock <= 0)) {
      res.status(400).json({ error: 'El producto ya no tiene stock disponible.' });
      return;
    }

    const qtyCheck = parseOrderQuantity(quantity, product.type, product.stock);
    if (qtyCheck.error) {
      res.status(400).json({ error: qtyCheck.error });
      return;
    }
    const safeQuantity = qtyCheck.quantity;

    const deliveryError = validateProductDeliveryMode(
      product.type,
      product.deliveryMode,
      deliveryType
    );
    if (deliveryError) {
      res.status(400).json({ error: deliveryError });
      return;
    }

    const validMpToken = await ensureValidStoreMpAccessToken(product.store.id);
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

    if (deliveryType === 'DELIVERY') {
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

      const originAddress = product.store.address;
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
          allowsPickupFallback: product.deliveryMode !== 'DELIVERY_ONLY',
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

    const subtotal = round2(product.price * safeQuantity);
    const applySurcharge = brickFormData.payment_method_id !== 'account_money';
    const { amounts, prismaData } = buildTransactionFinancialData({
      productPrice: subtotal,
      shippingCost,
      applyGatewaySurcharge: applySurcharge,
    });

    const reservedUntil =
      product.type === 'PRODUCTO' ? new Date(Date.now() + BRICK_RESERVATION_TTL_MS) : null;

    const createdTx = await prisma.$transaction(async (tx) => {
      if (product.type === 'PRODUCTO') {
        await reserveProductStockAtomic(tx, product.id, safeQuantity);
      }

      const newTx = await tx.transaction.create({
        data: {
          buyerId,
          sellerId: product.store.ownerId,
          productId: product.id,
          paymentGateway: 'MERCADO_PAGO',
          state: 'PENDING',
          reservedUntil,
          ...prismaData,
          history: {
            create: {
              newState: 'PENDING',
              actorId: buyerId,
            },
          },
        },
      });

      if (deliveryType === 'DELIVERY' && originAddressId && destinationAddressId) {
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

    if (product.type === 'PRODUCTO') {
      reservedQuantity = safeQuantity;
    }

    const sellerMpClient = new MercadoPagoConfig({
      accessToken: validMpToken.accessToken,
      options: {
        idempotencyKey: idempotencyKey || `brick_${createdTx.id}`,
      },
    });
    const mpPayment = new Payment(sellerMpClient);

    const payerEmail = brickFormData.payer?.email || buyer?.email || 'comprador@missionvende.com.ar';
    const itemLabel = safeQuantity > 1 ? `${safeQuantity}x ${product.title}` : product.title;

    const mpResult = await mpPayment.create({
      body: {
        transaction_amount: round2(amounts.buyerTotal),
        application_fee: round2(amounts.applicationFee),
        description: `${itemLabel} — Mission Vende`,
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
      const pinMaterial =
        product.type === 'PRODUCTO' ? generateDeliveryPinMaterial(createdTx.id) : null;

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

      if (deliveryType === 'DELIVERY') {
        void dispatchShipmentToNeoMandados(createdTx.id).catch((e) =>
          console.error('⚠️ Error desacoplado despachando Neo Mandados post-Brick:', e)
        );
      }

      res.status(201).json({
        status: 'approved',
        mpStatus,
        mpStatusDetail: mpResult.status_detail || null,
        quantity: safeQuantity,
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
        quantity: safeQuantity,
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
      if (reservedQuantity > 0) {
        await restoreProductStock(product.id, reservedQuantity, tx);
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
        error: 'El stock disponible cambió mientras procesábamos tu compra. Actualizá la cantidad.',
      });
      return;
    }

    console.error('❌ [PaymentController]: Error procesando Brick:', error?.cause || error?.message);
    if (reservedQuantity > 0) {
      await restoreProductStock(String(productId), reservedQuantity).catch(() => {});
    }
    res.status(502).json({
      error: 'Error al procesar el pago con Mercado Pago.',
    });
  }
};