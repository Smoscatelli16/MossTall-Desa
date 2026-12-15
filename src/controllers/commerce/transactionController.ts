// src/controllers/commerce/transactionController.ts
import { Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { bindService } from '../../services/bindService';
import { round2 } from '../../utils/checkoutCalculator';
import { inferOrderQuantityFromAmounts, parseOrderQuantity } from '../../utils/orderQuantity';
import { validateProductDeliveryMode } from '../../utils/shippingCalculator';
import {
  reserveOrderItemsStockAtomic,
  restoreOrderItemsStock,
  restoreProductStock,
  StockLineItem,
} from '../../services/stockService';
import { buildTransactionFinancialData, validateStateTransition } from '../../utils/transactionState';
import { generateDeliveryPinMaterial, revealBuyerDeliveryPin } from '../../services/deliveryPinService';
import { executePinValidatedDelivery } from '../../services/deliveryConfirmationService';
import {
  createMercadoPagoCheckoutPreference,
  executeMercadoPagoRefund,
  sendEscrowEmail,
} from '../../services/escrowPaymentHelper';

const PENDING_PRODUCT_RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CART_LINE_ITEMS = 25;

interface RawCartLineInput {
  productId?: unknown;
  variantId?: unknown;
  quantity?: unknown;
}

// 1. INIT TRANSACCIÓN (SIMPLE, CON VARIANTE O CARRITO MULTI-PRODUCTO POR TIENDA)
export const createTransaction = async (req: AuthRequest, res: Response) => {
  const {
    productId,
    variantId,
    items,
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

  let reservedStockItems: StockLineItem[] = [];

  try {
    let activeTransaction: any;
    let productTitle = 'Acuerdo Privado';
    let buyerTotalAmount = 0;
    let totalUnits = 1;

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
    } else if ((Array.isArray(items) && items.length > 0) || productId) {
      const rawLines: RawCartLineInput[] =
        Array.isArray(items) && items.length > 0
          ? items
          : [{ productId, variantId: variantId || null, quantity }];

      if (rawLines.length > MAX_CART_LINE_ITEMS) {
        return res.status(400).json({
          error: `El carrito admite hasta ${MAX_CART_LINE_ITEMS} artículos distintos por orden.`,
        });
      }

      // Consolidar líneas repetidas (mismo productId + variantId)
      const mergedLineMap = new Map<
        string,
        { productId: string; variantId: string | null; rawQty: number }
      >();

      for (const line of rawLines) {
        const pid = typeof line?.productId === 'string' ? line.productId.trim() : '';
        if (!pid) {
          return res.status(400).json({ error: 'Todos los ítems del carrito deben tener un producto válido.' });
        }
        const vid =
          typeof line?.variantId === 'string' && line.variantId.trim()
            ? line.variantId.trim()
            : null;
        const parsedQty = Number(line?.quantity ?? 1);
        if (!Number.isInteger(parsedQty) || parsedQty < 1) {
          return res.status(400).json({ error: 'La cantidad de cada ítem debe ser un entero positivo.' });
        }

        const key = `${pid}::${vid || ''}`;
        const existing = mergedLineMap.get(key);
        if (existing) {
          existing.rawQty += parsedQty;
        } else {
          mergedLineMap.set(key, { productId: pid, variantId: vid, rawQty: parsedQty });
        }
      }

      const consolidatedLines = Array.from(mergedLineMap.values());
      const uniqueProductIds = Array.from(new Set(consolidatedLines.map((l) => l.productId)));

      // Consulta única por lote (sin N+1)
      const fetchedProducts = await prisma.product.findMany({
        where: { id: { in: uniqueProductIds } },
        select: {
          id: true,
          title: true,
          price: true,
          currency: true,
          type: true,
          stock: true,
          status: true,
          deliveryMode: true,
          store: {
            select: {
              id: true,
              name: true,
              ownerId: true,
              isMerchantVerified: true,
            },
          },
          variants: {
            where: { isActive: true },
            select: {
              id: true,
              label: true,
              price: true,
              stock: true,
              isActive: true,
            },
          },
        },
      });

      const productById = new Map(fetchedProducts.map((p) => [p.id, p]));

      if (productById.size !== uniqueProductIds.length) {
        return res.status(404).json({ error: 'Uno o más productos del carrito no existen.' });
      }

      // Flujo especial para contratación de servicio único
      if (consolidatedLines.length === 1) {
        const onlyProduct = productById.get(consolidatedLines[0].productId)!;
        if (onlyProduct.type === 'SERVICIO') {
          if (!onlyProduct.store.isMerchantVerified) {
            return res.status(403).json({ error: 'La tienda aún no está verificada.' });
          }
          if (onlyProduct.store.ownerId === buyerId) {
            return res.status(400).json({ error: 'No puedes contratar tu propio servicio.' });
          }

          const { prismaData } = buildTransactionFinancialData({
            productPrice: round2(Math.max(0, onlyProduct.price)),
            shippingCost: 0,
            applyGatewaySurcharge: paymentGateway === 'MERCADO_PAGO',
          });

          activeTransaction = await prisma.transaction.create({
            data: {
              buyerId,
              sellerId: onlyProduct.store.ownerId,
              storeId: onlyProduct.store.id,
              productId: onlyProduct.id,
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
      }

      // Validación estricta de tienda única, moneda, variantes, stock y entrega
      const storeIds = new Set<string>();
      let targetStoreOwnerId = '';
      let targetStoreId = '';
      let targetStoreName = '';
      let hasPhysicalItem = false;

      const resolvedOrderItems: Array<{
        productId: string;
        variantId: string | null;
        titleSnapshot: string;
        variantLabelSnapshot: string | null;
        unitPrice: number;
        quantity: number;
        lineTotal: number;
        type: string;
      }> = [];

      for (const line of consolidatedLines) {
        const product = productById.get(line.productId)!;

        if (!product.store.isMerchantVerified) {
          return res.status(403).json({
            error: `La tienda "${product.store.name}" aún no completó su verificación comercial.`,
          });
        }

        storeIds.add(product.store.id);
        if (storeIds.size > 1) {
          return res.status(400).json({
            code: 'MULTI_STORE_CART_NOT_ALLOWED',
            error:
              'Todos los productos del carrito deben pertenecer a la misma tienda para operar en un único pago Split y un solo envío.',
          });
        }

        targetStoreId = product.store.id;
        targetStoreOwnerId = product.store.ownerId;
        targetStoreName = product.store.name;

        if (product.store.ownerId === buyerId) {
          return res.status(400).json({ error: 'No puedes comprar tus propios productos.' });
        }

        if (product.type === 'SERVICIO') {
          return res.status(400).json({
            error: 'Los servicios no pueden mezclarse dentro de un carrito multi-producto.',
          });
        }

        if (product.currency !== 'ARS') {
          return res.status(400).json({
            error: `La publicación "${product.title}" está en ${product.currency} y se coordina por fuera del checkout en pesos.`,
          });
        }

        if (product.status !== 'DISPONIBLE') {
          return res.status(400).json({ error: `"${product.title}" ya no está disponible.` });
        }

        if (product.type === 'PRODUCTO') {
          hasPhysicalItem = true;
          const deliveryError = validateProductDeliveryMode(
            product.type,
            product.deliveryMode,
            deliveryType
          );
          if (deliveryError) {
            return res.status(400).json({ error: `${product.title}: ${deliveryError}` });
          }
        }

        const hasActiveVariants = product.variants.length > 0;
        let selectedVariant: (typeof product.variants)[number] | null = null;

        if (hasActiveVariants) {
          if (!line.variantId) {
            return res.status(400).json({
              code: 'VARIANT_REQUIRED',
              error: `Seleccioná una variante disponible para "${product.title}".`,
            });
          }
          selectedVariant = product.variants.find((v) => v.id === line.variantId) || null;
          if (!selectedVariant) {
            return res.status(400).json({
              code: 'INVALID_VARIANT',
              error: `La variante elegida no pertenece a "${product.title}" o ya no está activa.`,
            });
          }
        } else if (line.variantId) {
          return res.status(400).json({
            code: 'INVALID_VARIANT',
            error: `"${product.title}" no utiliza variantes.`,
          });
        }

        const availableStock = selectedVariant ? selectedVariant.stock : product.stock;
        const qtyCheck = parseOrderQuantity(line.rawQty, product.type, availableStock);
        if (qtyCheck.error) {
          return res.status(400).json({ error: `${product.title}: ${qtyCheck.error}` });
        }

        const unitPrice = round2(
          selectedVariant && typeof selectedVariant.price === 'number' && selectedVariant.price > 0
            ? selectedVariant.price
            : product.price
        );

        if (unitPrice <= 0) {
          return res.status(400).json({ error: `Precio inválido para "${product.title}".` });
        }

        const lineTotal = round2(unitPrice * qtyCheck.quantity);
        resolvedOrderItems.push({
          productId: product.id,
          variantId: selectedVariant ? selectedVariant.id : null,
          titleSnapshot: product.title,
          variantLabelSnapshot: selectedVariant ? selectedVariant.label : null,
          unitPrice,
          quantity: qtyCheck.quantity,
          lineTotal,
          type: product.type,
        });
      }

      const subtotal = round2(resolvedOrderItems.reduce((sum, item) => sum + item.lineTotal, 0));
      totalUnits = resolvedOrderItems.reduce((sum, item) => sum + item.quantity, 0);
      const validShipping =
        hasPhysicalItem && deliveryType === 'SHIPPING'
          ? round2(Math.max(0, Number(shippingCost) || 0))
          : 0;

      const { amounts, prismaData } = buildTransactionFinancialData({
        productPrice: subtotal,
        shippingCost: validShipping,
        applyGatewaySurcharge: paymentGateway === 'MERCADO_PAGO',
      });

      buyerTotalAmount = amounts.buyerTotal;
      if (resolvedOrderItems.length === 1) {
        const only = resolvedOrderItems[0];
        const variantSuffix = only.variantLabelSnapshot ? ` (${only.variantLabelSnapshot})` : '';
        productTitle =
          only.quantity > 1
            ? `${only.quantity}x ${only.titleSnapshot}${variantSuffix}`
            : `${only.titleSnapshot}${variantSuffix}`;
      } else {
        productTitle = `Pedido ${targetStoreName} (${resolvedOrderItems.length} artículos)`;
      }

      const stockToReserve: StockLineItem[] = resolvedOrderItems
        .filter((i) => i.type === 'PRODUCTO')
        .map((i) => ({
          productId: i.productId,
          variantId: i.variantId,
          quantity: i.quantity,
        }));

      const reservedUntil = hasPhysicalItem
        ? new Date(Date.now() + PENDING_PRODUCT_RESERVATION_TTL_MS)
        : null;

      activeTransaction = await prisma.$transaction(async (tx) => {
        if (stockToReserve.length > 0) {
          await reserveOrderItemsStockAtomic(tx, stockToReserve);
        }

        return tx.transaction.create({
          data: {
            buyerId,
            sellerId: targetStoreOwnerId,
            storeId: targetStoreId,
            productId: resolvedOrderItems[0].productId,
            paymentGateway,
            ...prismaData,
            state: 'PENDING',
            reservedUntil,
            items: {
              create: resolvedOrderItems.map((i) => ({
                productId: i.productId,
                variantId: i.variantId,
                titleSnapshot: i.titleSnapshot,
                variantLabelSnapshot: i.variantLabelSnapshot,
                unitPrice: new Prisma.Decimal(i.unitPrice),
                quantity: i.quantity,
                lineTotal: new Prisma.Decimal(i.lineTotal),
              })),
            },
            history: { create: { newState: 'PENDING', actorId: buyerId } },
          },
          include: {
            items: true,
          },
        });
      });

      reservedStockItems = stockToReserve;
    } else {
      return res.status(400).json({ error: 'Se requiere productId, items o transactionId.' });
    }

    if (paymentGateway === 'MERCADO_PAGO') {
      const paymentUrl = await createMercadoPagoCheckoutPreference({
        itemId: activeTransaction.id,
        title: productTitle.slice(0, 220),
        unitPrice: buyerTotalAmount,
        externalReference: activeTransaction.id,
      });

      return res.status(201).json({
        transaction: activeTransaction,
        quantity: totalUnits,
        paymentUrl,
      });
    }

    return res.status(201).json({
      transaction: activeTransaction,
      quantity: totalUnits,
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
      return res.status(409).json({ error: 'Stock insuficiente. Actualizá las cantidades.' });
    }

    console.error('Error Transacción:', error?.message || error);
    if (reservedStockItems.length > 0) {
      await restoreOrderItemsStock(reservedStockItems).catch(() => {});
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

    const paymentUrl = await createMercadoPagoCheckoutPreference({
      itemId: transaction.productId || 'servicio',
      title:
        (typeof description === 'string' && description.trim().slice(0, 120)) ||
        transaction.product?.title ||
        'Servicio Profesional',
      unitPrice: amounts.buyerTotal,
      externalReference: transaction.id,
    });

    return res.json({
      message: 'Cobro generado exitosamente.',
      paymentUrl,
      amount: amounts.buyerTotal,
    });
  } catch (error) {
    console.error('Error en cobro dinámico:', error);
    return res.status(500).json({ error: 'Error al generar el cobro.' });
  }
};

// 3. CONFIRMACIÓN DE ENTREGA DEL COMPRADOR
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

// 3.1 VERIFICACIÓN DE PIN DE ENTREGA DE 4 DÍGITOS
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
        store: { select: { cvu: true, cbu: true } },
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

    const targetCvuCbu =
      transaction.store?.cvu ||
      transaction.store?.cbu ||
      transaction.product?.store?.cvu ||
      transaction.product?.store?.cbu;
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

    sendEscrowEmail({
      fromLabel: 'Mission Vende Pagos',
      to: transaction.seller.email,
      subject: '🎉 ¡Fondos Liberados a tu cuenta!',
      html: `<h1>¡Buenas noticias!</h1><p>El dinero ha sido transferido a tu CBU/CVU terminado en ${targetCvuCbu.slice(-4)}.</p><p><strong>Monto depositado:</strong> $${sellerPayoutNumber.toLocaleString('es-AR')}</p>`,
    });

    return res.json({ message: 'Fondos transferidos exitosamente.', transaction: updatedTransaction });
  } catch (error) {
    console.error('Error liberando fondos:', error);
    return res.status(500).json({ error: 'Error interno.' });
  }
};

// 5. CANCELACIÓN (Restaura todos los ítems/variantes reservados atómicamente)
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
        storeId: true,
        state: true,
        paymentGateway: true,
        mercadoPagoId: true,
        targetNetAmount: true,
        productId: true,
        product: { select: { type: true, price: true, storeId: true } },
        items: {
          select: {
            productId: true,
            variantId: true,
            quantity: true,
            product: { select: { type: true } },
          },
        },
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
      const refundOutcome = await executeMercadoPagoRefund({
        mercadoPagoId: transaction.mercadoPagoId,
        storeId: transaction.storeId || transaction.product?.storeId,
        idempotencyKey: `refund_cancel_${transaction.id}`,
      });
      if (!refundOutcome.ok) {
        return res.status(502).json({ error: refundOutcome.errorMessage });
      }
    }

    const itemsToRestore: StockLineItem[] = transaction.items
      .filter((i) => i.product.type === 'PRODUCTO')
      .map((i) => ({
        productId: i.productId,
        variantId: i.variantId,
        quantity: i.quantity,
      }));

    const legacyRestoredQty =
      itemsToRestore.length === 0 && transaction.product
        ? inferOrderQuantityFromAmounts(transaction.targetNetAmount, transaction.product.price)
        : 0;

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

      if (itemsToRestore.length > 0) {
        await restoreOrderItemsStock(itemsToRestore, tx);
      } else if (transaction.productId && transaction.product?.type === 'PRODUCTO' && legacyRestoredQty > 0) {
        await restoreProductStock(transaction.productId, legacyRestoredQty, tx);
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

// 7. POLLING / DETALLE POR ID (Incluye ítems/variantes y PIN exclusivo para comprador)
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
        storeId: true,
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
        items: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            productId: true,
            variantId: true,
            titleSnapshot: true,
            variantLabelSnapshot: true,
            unitPrice: true,
            quantity: true,
            lineTotal: true,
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
      deliveryPin: buyerOnlyPin,
    });
  } catch (error) {
    console.error('Error obteniendo transacción por ID:', error);
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
};

// 8. ATAJO DE TESTING (bloqueado en producción)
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