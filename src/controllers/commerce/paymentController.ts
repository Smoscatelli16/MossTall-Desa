// src/controllers/commerce/paymentController.ts
import { Response } from 'express';
import { MercadoPagoConfig, Payment } from 'mercadopago';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { calculateCheckoutAmounts, round2 } from '../../utils/checkoutCalculator';
import { decryptSecret } from '../../utils/tokenCrypto';
import { createOrder } from '../../services/neoMandadosService';

const BASE_FEE = 1500;
const PER_KM_RATE = 350;
const MIN_SHIPPING_COST = 2000;
const ROUTE_MULTIPLIER = 1.3;
const MAX_QUANTITY_PER_ORDER = 20;

const parseValidatedQuantity = (
  rawQuantity: unknown,
  productType: string,
  availableStock: number
): { quantity: number; error?: string } => {
  if (productType !== 'PRODUCTO') {
    return { quantity: 1 };
  }

  if (rawQuantity === undefined || rawQuantity === null || rawQuantity === '') {
    return { quantity: 1 };
  }

  const numeric = Number(rawQuantity);
  if (!Number.isInteger(numeric) || numeric < 1) {
    return { quantity: 1, error: 'La cantidad debe ser un número entero mayor o igual a 1.' };
  }

  const maxAllowed = Math.min(Math.max(availableStock, 0), MAX_QUANTITY_PER_ORDER);
  if (maxAllowed < 1) {
    return { quantity: 1, error: 'El producto ya no tiene stock disponible.' };
  }

  if (numeric > maxAllowed) {
    return {
      quantity: maxAllowed,
      error: `Solo podés comprar hasta ${maxAllowed} ${maxAllowed === 1 ? 'unidad' : 'unidades'} en esta operación.`,
    };
  }

  return { quantity: numeric };
};

const calculateHaversineShipping = (
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): { distanceKm: number; shippingCost: number } => {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distanceKm = Math.round(R * c * ROUTE_MULTIPLIER * 100) / 100;
  const shippingCost = Math.max(MIN_SHIPPING_COST, Math.round(BASE_FEE + distanceKm * PER_KM_RATE));
  return { distanceKm, shippingCost };
};

export const quoteCheckoutBreakdown = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      productId,
      quantity = 1,
      shippingCost = 0,
      applyGatewaySurcharge = false,
    } = req.body as {
      productId?: string;
      quantity?: number;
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
        store: {
          select: {
            id: true,
            name: true,
            mpCollectorId: true,
            mpAccessToken: true,
          },
        },
      },
    });

    if (!product) {
      res.status(404).json({ error: 'Producto no encontrado.' });
      return;
    }

    const qtyCheck = parseValidatedQuantity(quantity, product.type, product.stock);
    if (qtyCheck.error) {
      res.status(400).json({ error: qtyCheck.error });
      return;
    }

    const safeShipping = Number(shippingCost);
    const validShipping = Number.isFinite(safeShipping) && safeShipping >= 0 ? safeShipping : 0;
    const subtotal = round2(product.price * qtyCheck.quantity);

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
      maxQuantity: product.type === 'PRODUCTO' ? Math.min(product.stock, MAX_QUANTITY_PER_ORDER) : 1,
      isMpSplitEnabled: Boolean(product.store.mpCollectorId && product.store.mpAccessToken),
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
        include: {
          store: {
            include: { address: true },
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

    const qtyCheck = parseValidatedQuantity(quantity, product.type, product.stock);
    if (qtyCheck.error) {
      res.status(400).json({ error: qtyCheck.error });
      return;
    }
    const safeQuantity = qtyCheck.quantity;

    if (product.type === 'PRODUCTO') {
      if (product.deliveryMode === 'PICKUP_ONLY' && deliveryType === 'DELIVERY') {
        res.status(400).json({ error: 'Este artículo solo permite retiro en local.' });
        return;
      }
      if (product.deliveryMode === 'DELIVERY_ONLY' && deliveryType !== 'DELIVERY') {
        res.status(400).json({ error: 'Este artículo solo permite envío a domicilio.' });
        return;
      }
    }

    if (!product.store.mpCollectorId || !product.store.mpAccessToken) {
      res.status(409).json({
        error: 'MP_OAUTH_NOT_LINKED',
        message:
          'Este comercio aún no vinculó su cuenta de Mercado Pago para cobros directos. Podés abonar por transferencia.',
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

      const calc = calculateHaversineShipping(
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
    const amounts = calculateCheckoutAmounts({
      productPrice: subtotal,
      shippingCost,
      applyGatewaySurcharge: applySurcharge,
    });

    const createdTx = await prisma.$transaction(async (tx) => {
      if (product.type === 'PRODUCTO') {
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
      }

      const newTx = await tx.transaction.create({
        data: {
          buyerId,
          sellerId: product.store.ownerId,
          productId: product.id,
          paymentGateway: 'MERCADO_PAGO',
          state: 'PENDING',
          amount: new Prisma.Decimal(amounts.buyerTotal),
          grossAmount: new Prisma.Decimal(amounts.buyerTotal),
          targetNetAmount: new Prisma.Decimal(amounts.productPrice),
          platformFee: new Prisma.Decimal(amounts.applicationFee),
          netPlatformFeeAmount: new Prisma.Decimal(amounts.sellerCommission),
          taxFeeAmount: new Prisma.Decimal(amounts.buyerServiceTax),
          gatewayFeeAmount: new Prisma.Decimal(amounts.gatewayFinancialFee),
          sellerPayout: new Prisma.Decimal(amounts.sellerNetPayout),
          sellerFinalAmount: new Prisma.Decimal(amounts.sellerNetPayout),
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

    const sellerAccessToken = decryptSecret(product.store.mpAccessToken);
    const sellerMpClient = new MercadoPagoConfig({
      accessToken: sellerAccessToken,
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
      const updatedTx = await prisma.$transaction(async (tx) => {
        const current = await tx.transaction.findUnique({ where: { id: createdTx.id } });
        if (!current || current.state === 'PAID_HELD') return current;

        return tx.transaction.update({
          where: { id: createdTx.id },
          data: {
            state: 'PAID_HELD',
            mercadoPagoId: mpPaymentId,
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
        const shipment = await prisma.shipment.findUnique({
          where: { transactionId: createdTx.id },
          include: { originAddress: true, destinationAddress: true },
        });
        if (shipment && shipment.originAddress.latitude && shipment.destinationAddress.latitude) {
          void createOrder({
            pickup: {
              lat: shipment.originAddress.latitude,
              lng: shipment.originAddress.longitude!,
              address: `${shipment.originAddress.street} ${shipment.originAddress.number ?? ''}`.trim(),
            },
            dropoff: {
              lat: shipment.destinationAddress.latitude,
              lng: shipment.destinationAddress.longitude!,
              address: `${shipment.destinationAddress.street} ${shipment.destinationAddress.number ?? ''}`.trim(),
            },
            reference: createdTx.id,
          })
            .then(async (neoRes) => {
              if (neoRes.success && neoRes.trackingNumber) {
                await prisma.shipment.update({
                  where: { id: shipment.id },
                  data: {
                    status: 'READY_FOR_PICKUP',
                    trackingNumber: neoRes.trackingNumber,
                  },
                });
              }
            })
            .catch((e) => console.error('⚠️ Error silencioso despachando Neo Mandados post-Brick:', e));
        }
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
        await tx.product.update({
          where: { id: product.id },
          data: { stock: { increment: reservedQuantity }, status: 'DISPONIBLE' },
        });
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
      await prisma.product
        .update({
          where: { id: String(productId) },
          data: { stock: { increment: reservedQuantity }, status: 'DISPONIBLE' },
        })
        .catch(() => {});
    }
    res.status(502).json({
      error: 'Error al procesar el pago con Mercado Pago.',
    });
  }
};