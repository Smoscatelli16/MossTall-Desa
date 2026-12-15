// src/services/productVariantService.ts
import { Prisma } from '@prisma/client';

export const MAX_VARIANTS_PER_PRODUCT = 30;

export const PRODUCT_VARIANT_PUBLIC_SELECT = {
  id: true,
  label: true,
  sku: true,
  price: true,
  stock: true,
  isActive: true,
} as const;

export interface NormalizedVariantInput {
  id?: string;
  label: string;
  sku: string | null;
  price: number | null;
  stock: number;
}

export const normalizeVariantsInput = (
  rawVariants: unknown,
  listingType: string
): { variants: NormalizedVariantInput[] | null; error?: string } => {
  if (rawVariants === undefined || rawVariants === null) {
    return { variants: null };
  }
  if (!Array.isArray(rawVariants)) {
    return { variants: null, error: 'El formato de variantes es inválido.' };
  }
  if (rawVariants.length === 0) {
    return { variants: [] };
  }
  if (listingType !== 'PRODUCTO') {
    return {
      variants: null,
      error: 'Solo los productos físicos admiten variantes con stock propio.',
    };
  }
  if (rawVariants.length > MAX_VARIANTS_PER_PRODUCT) {
    return {
      variants: null,
      error: `Podés cargar hasta ${MAX_VARIANTS_PER_PRODUCT} variantes por publicación.`,
    };
  }

  const normalized: NormalizedVariantInput[] = [];
  const seenLabels = new Set<string>();

  for (const item of rawVariants) {
    if (!item || typeof item !== 'object') {
      return { variants: null, error: 'Cada variante debe incluir etiqueta y stock.' };
    }

    const rawLabel = typeof (item as any).label === 'string' ? (item as any).label.trim() : '';
    if (rawLabel.length < 1 || rawLabel.length > 80) {
      return {
        variants: null,
        error: 'Cada variante debe tener una etiqueta de entre 1 y 80 caracteres.',
      };
    }

    const labelKey = rawLabel.toLowerCase();
    if (seenLabels.has(labelKey)) {
      return { variants: null, error: `La variante "${rawLabel}" está duplicada.` };
    }
    seenLabels.add(labelKey);

    const parsedStock = Number((item as any).stock);
    if (!Number.isInteger(parsedStock) || parsedStock < 0 || parsedStock > 100000) {
      return {
        variants: null,
        error: `El stock de la variante "${rawLabel}" debe ser un entero entre 0 y 100000.`,
      };
    }

    const rawPrice = (item as any).price;
    let parsedPrice: number | null = null;
    if (rawPrice !== undefined && rawPrice !== null && rawPrice !== '') {
      const numPrice = Number(rawPrice);
      if (!Number.isFinite(numPrice) || numPrice <= 0) {
        return {
          variants: null,
          error: `El precio de la variante "${rawLabel}" debe ser mayor a 0.`,
        };
      }
      parsedPrice = numPrice;
    }

    const rawSku =
      typeof (item as any).sku === 'string' ? (item as any).sku.trim().slice(0, 60) : '';
    const rawId =
      typeof (item as any).id === 'string' && (item as any).id.trim()
        ? (item as any).id.trim()
        : undefined;

    normalized.push({
      id: rawId,
      label: rawLabel,
      sku: rawSku || null,
      price: parsedPrice,
      stock: parsedStock,
    });
  }

  return { variants: normalized };
};

export const syncProductVariantsInTx = async (
  tx: Prisma.TransactionClient,
  params: {
    productId: string;
    existingVariantIds: string[];
    nextVariants: NormalizedVariantInput[];
  }
): Promise<{ totalStock: number | null }> => {
  const { productId, existingVariantIds, nextVariants } = params;
  const existingSet = new Set(existingVariantIds);
  const keptIds = new Set<string>();

  for (const v of nextVariants) {
    if (v.id && existingSet.has(v.id)) {
      keptIds.add(v.id);
      await tx.productVariant.update({
        where: { id: v.id },
        data: {
          label: v.label,
          sku: v.sku,
          price: v.price,
          stock: v.stock,
          isActive: true,
        },
      });
    } else {
      await tx.productVariant.create({
        data: {
          productId,
          label: v.label,
          sku: v.sku,
          price: v.price,
          stock: v.stock,
          isActive: true,
        },
      });
    }
  }

  const idsToDeactivate = existingVariantIds.filter((vid) => !keptIds.has(vid));
  if (idsToDeactivate.length > 0) {
    await tx.productVariant.updateMany({
      where: { id: { in: idsToDeactivate }, productId },
      data: { isActive: false, stock: 0 },
    });
  }

  if (nextVariants.length === 0) {
    return { totalStock: null };
  }

  const totalStock = nextVariants.reduce((sum, v) => sum + v.stock, 0);
  return { totalStock };
};