// src/services/cartEvaluationService.ts
import prisma from '../lib/prisma';
import { round2 } from '../utils/checkoutCalculator';
import { parseOrderQuantity } from '../utils/orderQuantity';
import { validateProductDeliveryMode } from '../utils/shippingCalculator';

export const MAX_CART_LINE_ITEMS = 25;

export interface RawCheckoutLine {
  productId?: unknown;
  variantId?: unknown;
  quantity?: unknown;
}

export interface ResolvedCartItem {
  productId: string;
  variantId: string | null;
  titleSnapshot: string;
  variantLabelSnapshot: string | null;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  type: string;
  availableStock: number;
}

export interface ResolvedCartStore {
  id: string;
  name: string;
  ownerId: string;
  mpCollectorId: string | null;
  mpAccessToken: string | null;
  address: { id: string; latitude: number | null; longitude: number | null } | null;
}

export interface ResolvedCartEvaluation {
  ok: true;
  isSingleService: boolean;
  store: ResolvedCartStore;
  items: ResolvedCartItem[];
  subtotal: number;
  totalUnits: number;
  hasPhysicalItem: boolean;
  allowsPickupFallback: boolean;
}

export type CartEvaluationResult =
  | ResolvedCartEvaluation
  | { ok: false; status: number; error: string; code?: string };

export const evaluateCartItemsForCheckout = async (params: {
  rawLines: RawCheckoutLine[];
  buyerId?: string;
  deliveryType?: string;
  requirePurchaseChecks: boolean;
  allowSingleServiceBypass?: boolean;
}): Promise<CartEvaluationResult> => {
  const {
    rawLines,
    buyerId,
    deliveryType,
    requirePurchaseChecks,
    allowSingleServiceBypass = false,
  } = params;

  if (rawLines.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'Se requiere al menos un producto para cotizar o pagar.',
    };
  }
  if (rawLines.length > MAX_CART_LINE_ITEMS) {
    return {
      ok: false,
      status: 400,
      error: `El carrito admite hasta ${MAX_CART_LINE_ITEMS} artículos distintos por orden.`,
    };
  }

  // Consolidar líneas repetidas (mismo productId + variantId)
  const mergedMap = new Map<
    string,
    { productId: string; variantId: string | null; rawQty: number }
  >();

  for (const line of rawLines) {
    const pid = typeof line?.productId === 'string' ? line.productId.trim() : '';
    if (!pid) {
      return {
        ok: false,
        status: 400,
        error: 'Todos los ítems deben tener un productId válido.',
      };
    }
    const vid =
      typeof line?.variantId === 'string' && line.variantId.trim()
        ? line.variantId.trim()
        : null;
    const qty = Number(line?.quantity ?? 1);
    if (!Number.isInteger(qty) || qty < 1) {
      return {
        ok: false,
        status: 400,
        error: 'La cantidad de cada ítem debe ser un número entero positivo.',
      };
    }

    const key = `${pid}::${vid || ''}`;
    const prev = mergedMap.get(key);
    if (prev) {
      prev.rawQty += qty;
    } else {
      mergedMap.set(key, { productId: pid, variantId: vid, rawQty: qty });
    }
  }

  const lines = Array.from(mergedMap.values());
  const uniqueProductIds = Array.from(new Set(lines.map((l) => l.productId)));

  // Consulta única por lote (sin N+1)
  const products = await prisma.product.findMany({
    where: { id: { in: uniqueProductIds } },
    select: {
      id: true,
      title: true,
      price: true,
      currency: true,
      stock: true,
      status: true,
      type: true,
      deliveryMode: true,
      store: {
        select: {
          id: true,
          name: true,
          ownerId: true,
          isMerchantVerified: true,
          mpCollectorId: true,
          mpAccessToken: true,
          address: { select: { id: true, latitude: true, longitude: true } },
        },
      },
      variants: {
        where: { isActive: true },
        select: { id: true, label: true, price: true, stock: true, isActive: true },
      },
    },
  });

  const byId = new Map(products.map((p) => [p.id, p]));
  if (byId.size !== uniqueProductIds.length) {
    return { ok: false, status: 404, error: 'Uno o más productos no fueron encontrados.' };
  }

  // Flujo especial para contratación directa de un único servicio
  if (allowSingleServiceBypass && lines.length === 1) {
    const onlyProduct = byId.get(lines[0].productId)!;
    if (onlyProduct.type === 'SERVICIO') {
      if (!onlyProduct.store.isMerchantVerified) {
        return { ok: false, status: 403, error: 'La tienda aún no está verificada.' };
      }
      if (requirePurchaseChecks && buyerId && onlyProduct.store.ownerId === buyerId) {
        return { ok: false, status: 400, error: 'No podés contratar tu propio servicio.' };
      }

      const safePrice = round2(Math.max(0, onlyProduct.price));
      return {
        ok: true,
        isSingleService: true,
        store: onlyProduct.store,
        items: [
          {
            productId: onlyProduct.id,
            variantId: null,
            titleSnapshot: onlyProduct.title,
            variantLabelSnapshot: null,
            unitPrice: safePrice,
            quantity: 1,
            lineTotal: safePrice,
            type: onlyProduct.type,
            availableStock: 1,
          },
        ],
        subtotal: safePrice,
        totalUnits: 1,
        hasPhysicalItem: false,
        allowsPickupFallback: true,
      };
    }
  }

  let storeRef: ResolvedCartStore | null = null;
  let hasPhysicalItem = false;
  let allowsPickupFallback = true;
  const resolvedItems: ResolvedCartItem[] = [];

  for (const line of lines) {
    const product = byId.get(line.productId)!;

    if (!product.store.isMerchantVerified) {
      return {
        ok: false,
        status: 403,
        error: `La tienda "${product.store.name}" aún no completó su verificación comercial.`,
      };
    }

    if (!storeRef) {
      storeRef = product.store;
    } else if (storeRef.id !== product.store.id) {
      return {
        ok: false,
        status: 400,
        code: 'MULTI_STORE_CART_NOT_ALLOWED',
        error:
          'Todos los productos de la orden deben pertenecer a la misma tienda para operar en un único pago Split y un solo envío.',
      };
    }

    if (requirePurchaseChecks && buyerId && product.store.ownerId === buyerId) {
      return { ok: false, status: 400, error: 'No podés comprar tus propios productos.' };
    }

    if (lines.length > 1 && product.type === 'SERVICIO') {
      return {
        ok: false,
        status: 400,
        error: 'Los servicios no pueden mezclarse dentro de un carrito multi-producto.',
      };
    }

    if (product.currency !== 'ARS') {
      return {
        ok: false,
        status: 400,
        error: `"${product.title}" está publicada en ${product.currency} y no opera por checkout en pesos.`,
      };
    }

    if (requirePurchaseChecks && product.status !== 'DISPONIBLE') {
      return { ok: false, status: 400, error: `"${product.title}" ya no se encuentra disponible.` };
    }

    if (product.type === 'PRODUCTO') {
      hasPhysicalItem = true;
      if (product.deliveryMode === 'DELIVERY_ONLY') {
        allowsPickupFallback = false;
      }
      if (deliveryType) {
        const deliveryError = validateProductDeliveryMode(
          product.type,
          product.deliveryMode,
          deliveryType
        );
        if (deliveryError) {
          return { ok: false, status: 400, error: `${product.title}: ${deliveryError}` };
        }
      }
    }

    const hasVariants = product.variants.length > 0;
    let chosenVariant: (typeof product.variants)[number] | null = null;

    if (hasVariants) {
      if (!line.variantId) {
        return {
          ok: false,
          status: 400,
          code: 'VARIANT_REQUIRED',
          error: `Seleccioná una variante disponible para "${product.title}".`,
        };
      }
      chosenVariant = product.variants.find((v) => v.id === line.variantId) || null;
      if (!chosenVariant) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_VARIANT',
          error: `La variante elegida no pertenece a "${product.title}" o ya no está activa.`,
        };
      }
    } else if (line.variantId) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_VARIANT',
        error: `"${product.title}" no utiliza variantes.`,
      };
    }

    const availableStock = chosenVariant ? chosenVariant.stock : product.stock;
    const qtyCheck = parseOrderQuantity(line.rawQty, product.type, availableStock);
    if (qtyCheck.error) {
      return { ok: false, status: 400, error: `${product.title}: ${qtyCheck.error}` };
    }

    const unitPrice = round2(
      chosenVariant && typeof chosenVariant.price === 'number' && chosenVariant.price > 0
        ? chosenVariant.price
        : product.price
    );

    if (unitPrice <= 0) {
      return { ok: false, status: 400, error: `Precio inválido para "${product.title}".` };
    }

    resolvedItems.push({
      productId: product.id,
      variantId: chosenVariant ? chosenVariant.id : null,
      titleSnapshot: product.title,
      variantLabelSnapshot: chosenVariant ? chosenVariant.label : null,
      unitPrice,
      quantity: qtyCheck.quantity,
      lineTotal: round2(unitPrice * qtyCheck.quantity),
      type: product.type,
      availableStock,
    });
  }

  const subtotal = round2(resolvedItems.reduce((sum, i) => sum + i.lineTotal, 0));
  const totalUnits = resolvedItems.reduce((sum, i) => sum + i.quantity, 0);

  return {
    ok: true,
    isSingleService: false,
    store: storeRef!,
    items: resolvedItems,
    subtotal,
    totalUnits,
    hasPhysicalItem,
    allowsPickupFallback,
  };
};

export const buildOrderDisplayTitle = (
  storeName: string,
  items: ResolvedCartItem[]
): string => {
  if (items.length === 1) {
    const only = items[0];
    const variantSuffix = only.variantLabelSnapshot ? ` (${only.variantLabelSnapshot})` : '';
    return only.quantity > 1
      ? `${only.quantity}x ${only.titleSnapshot}${variantSuffix}`
      : `${only.titleSnapshot}${variantSuffix}`;
  }
  return `Pedido ${storeName} (${items.length} artículos)`;
};