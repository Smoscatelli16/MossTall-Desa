// src/controllers/stores/productController.ts
import { Request, Response } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { DeliveryMode, Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { scheduleOrphanStorageCleanup } from '../../services/storageCleanupService';
import {
  normalizeProductCondition,
  searchPublicProductsCatalog,
} from '../../services/productSearchService';

const ALLOWED_CURRENCIES = ['ARS', 'USD'] as const;
type ProductCurrency = (typeof ALLOWED_CURRENCIES)[number];
const ALLOWED_DELIVERY_MODES: DeliveryMode[] = ['BOTH', 'DELIVERY_ONLY', 'PICKUP_ONLY'];
const MAX_VARIANTS_PER_PRODUCT = 30;

const parsedPreKycLimit = Number(process.env.PRE_KYC_MAX_LISTINGS);
export const PRE_KYC_MAX_LISTINGS =
  Number.isFinite(parsedPreKycLimit) && parsedPreKycLimit >= 1
    ? Math.floor(parsedPreKycLimit)
    : 20;

interface NormalizedVariantInput {
  id?: string;
  label: string;
  sku: string | null;
  price: number | null;
  stock: number;
}

const normalizeVariantsInput = (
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
    return { variants: null, error: 'Solo los productos físicos admiten variantes con stock propio.' };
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

    const rawSku = typeof (item as any).sku === 'string' ? (item as any).sku.trim().slice(0, 60) : '';
    const rawId = typeof (item as any).id === 'string' && (item as any).id.trim() ? (item as any).id.trim() : undefined;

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

const extractOptionalViewerId = (req: Request): string | null => {
  const authHeader = req.headers.authorization;
  const secret = process.env.JWT_SECRET;
  if (!authHeader || !authHeader.startsWith('Bearer ') || !secret) return null;
  try {
    const token = authHeader.slice(7).trim();
    const decoded = jwt.verify(token, secret) as { userId?: string };
    return typeof decoded?.userId === 'string' ? decoded.userId : null;
  } catch {
    return null;
  }
};

const hashClientIp = (req: Request): string | null => {
  const forwarded = req.headers['x-forwarded-for'];
  const rawIp =
    typeof forwarded === 'string' && forwarded.trim()
      ? forwarded.split(',')[0].trim()
      : req.socket.remoteAddress || '';
  if (!rawIp) return null;
  const salt = process.env.JWT_SECRET || 'mosstall-lead-salt';
  return crypto.createHash('sha256').update(`${salt}:${rawIp}`).digest('hex').slice(0, 32);
};

const formatWhatsappDigits = (rawPhone: string | null | undefined): string | null => {
  if (!rawPhone) return null;
  let digits = String(rawPhone).replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('0')) digits = digits.slice(1);
  if (!digits.startsWith('54')) digits = `54${digits}`;
  if (digits.startsWith('54') && !digits.startsWith('549') && digits.length === 12) {
    digits = `549${digits.slice(2)}`;
  }
  return digits.length >= 12 ? digits : null;
};

const normalizeCurrency = (rawCurrency: unknown): ProductCurrency | null => {
  if (rawCurrency === undefined || rawCurrency === null || rawCurrency === '') return 'ARS';
  const upper = String(rawCurrency).trim().toUpperCase();
  return upper === 'ARS' || upper === 'USD' ? upper : null;
};

const normalizeDeliveryMode = (rawMode: unknown): DeliveryMode | null => {
  if (rawMode === undefined || rawMode === null || rawMode === '') return 'BOTH';
  const upper = String(rawMode).trim().toUpperCase() as DeliveryMode;
  return ALLOWED_DELIVERY_MODES.includes(upper) ? upper : null;
};

const normalizeImagesArray = (rawImages: unknown): string[] => {
  if (!Array.isArray(rawImages)) return [];
  return rawImages
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((url) => /^https?:\/\/.+/i.test(url))
    .slice(0, 12);
};

// --- PRODUCTOS PÚBLICOS ---
export const getPublicProducts = async (req: Request, res: Response) => {
  try {
    const result = await searchPublicProductsCatalog(req.query);
    return res.status(200).json(result);
  } catch (error) {
    console.error('❌ Error crítico en búsqueda:', error);
    return res.status(500).json({ error: 'Error interno al obtener los productos.' });
  }
};

export const getProductDetail = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const viewerId = extractOptionalViewerId(req);

    const product = await prisma.product.findUnique({
      where: { id },
      include: {
        variants: {
          where: { isActive: true },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            label: true,
            sku: true,
            price: true,
            stock: true,
            isActive: true,
          },
        },
        store: {
          select: {
            id: true,
            name: true,
            logoUrl: true,
            type: true,
            ownerId: true,
            isMerchantVerified: true,
            ratingAverage: true,
            totalReviews: true,
            totalSales: true,
            mpCollectorId: true,
            mpAccessToken: true,
            address: { select: { city: true, province: true } },
            owner: {
              select: {
                id: true,
                name: true,
                phone: true,
                avatarUrl: true,
                ratingAverage: true,
                totalReviews: true,
                reviewsReceived: {
                  take: 10,
                  orderBy: { createdAt: 'desc' },
                  select: {
                    id: true,
                    rating: true,
                    comment: true,
                    createdAt: true,
                    reviewer: { select: { name: true, avatarUrl: true } },
                  },
                },
              },
            },
          },
        },
        category: {
          select: {
            id: true,
            name: true,
            slug: true,
            level: true,
            parent: {
              select: {
                id: true,
                name: true,
                slug: true,
                level: true,
                parent: {
                  select: { id: true, name: true, slug: true, level: true },
                },
              },
            },
          },
        },
        questions: {
          take: 40,
          orderBy: { createdAt: 'desc' },
          include: { asker: { select: { name: true } } },
        },
      },
    });

    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });

    const isOwner = Boolean(viewerId && product.store.ownerId === viewerId);

    if (!product.store.isMerchantVerified && !isOwner) {
      return res.status(404).json({
        error: 'Producto no disponible o pendiente de verificación comercial.',
      });
    }

    if (isOwner && !product.store.isMerchantVerified) {
      res.setHeader('Cache-Control', 'no-store');
    }

    const [productSalesCount, storeSalesCount] = await Promise.all([
      prisma.transaction.count({
        where: { productId: product.id, state: 'FUNDS_RELEASED' },
      }),
      prisma.transaction.count({
        where: { sellerId: product.store.owner.id, state: 'FUNDS_RELEASED' },
      }),
    ]);

    const categoryBreadcrumb: Array<{ id: string; name: string; slug: string; level: number }> = [];
    if (product.category) {
      if (product.category.parent?.parent) {
        categoryBreadcrumb.push(product.category.parent.parent);
      }
      if (product.category.parent) {
        categoryBreadcrumb.push({
          id: product.category.parent.id,
          name: product.category.parent.name,
          slug: product.category.parent.slug,
          level: product.category.parent.level,
        });
      }
      categoryBreadcrumb.push({
        id: product.category.id,
        name: product.category.name,
        slug: product.category.slug,
        level: product.category.level,
      });
    }

    const { mpAccessToken, mpCollectorId, ...safeStore } = product.store;
    const { phone: ownerContactPhone, ...safeOwner } = product.store.owner;

    const effectiveRatingAverage =
      Number(product.store.ratingAverage) > 0
        ? Number(product.store.ratingAverage)
        : Number(product.store.owner.ratingAverage || 0);

    const effectiveTotalReviews =
      product.store.totalReviews > 0
        ? product.store.totalReviews
        : product.store.owner.totalReviews || 0;

    const effectiveTotalSales = Math.max(product.store.totalSales || 0, storeSalesCount);

    return res.status(200).json({
      ...product,
      categoryBreadcrumb,
      soldCount: productSalesCount,
      isOwnerPreview: isOwner && !product.store.isMerchantVerified,
      visibilityStatus: product.store.isMerchantVerified ? 'PUBLIC' : 'HIDDEN_UNTIL_KYC',
      store: {
        ...safeStore,
        owner: safeOwner,
        hasWhatsappContact: Boolean(formatWhatsappDigits(ownerContactPhone)),
        ratingAverage: effectiveRatingAverage,
        totalReviews: effectiveTotalReviews,
        totalSales: effectiveTotalSales,
        isMpConnected: Boolean(mpCollectorId && mpAccessToken),
      },
    });
  } catch (error) {
    console.error('Error al obtener el producto:', error);
    return res.status(500).json({ error: 'Error interno al obtener el producto.' });
  }
};

export const createProductWhatsappLead = async (req: Request, res: Response) => {
  try {
    const productId = String(req.params.id || '').trim();
    if (!productId) {
      return res.status(400).json({ error: 'Identificador de publicación inválido.' });
    }

    const viewerUserId = extractOptionalViewerId(req);
    const rawSource = typeof req.body?.source === 'string' ? req.body.source.trim() : 'PRODUCT_DETAIL';
    const cleanSource = rawSource.slice(0, 40) || 'PRODUCT_DETAIL';

    const product = await prisma.product.findUnique({
      where: { id: productId },
      select: {
        id: true,
        title: true,
        status: true,
        stock: true,
        store: {
          select: {
            id: true,
            name: true,
            isMerchantVerified: true,
            owner: { select: { phone: true } },
          },
        },
      },
    });

    if (!product || !product.store.isMerchantVerified) {
      return res.status(404).json({ error: 'Publicación no disponible.' });
    }

    if (product.status !== 'DISPONIBLE' || product.stock <= 0) {
      return res.status(409).json({ error: 'Esta publicación ya no se encuentra disponible.' });
    }

    const whatsappDigits = formatWhatsappDigits(product.store.owner.phone);
    if (!whatsappDigits) {
      return res.status(422).json({
        error: 'El comercio aún no tiene un número de WhatsApp habilitado para consultas.',
      });
    }

    const userAgent =
      typeof req.headers['user-agent'] === 'string'
        ? req.headers['user-agent'].slice(0, 240)
        : null;

    const lead = await prisma.leadEvent.create({
      data: {
        productId: product.id,
        storeId: product.store.id,
        viewerUserId,
        channel: 'WHATSAPP',
        source: cleanSource,
        ipHash: hashClientIp(req),
        userAgent,
      },
      select: { id: true, createdAt: true },
    });

    const messageText = `Hola ${product.store.name}, te consulto por "${product.title}" que vi en Mission Vende.`;
    const whatsappUrl = `https://wa.me/${whatsappDigits}?text=${encodeURIComponent(messageText)}`;

    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json({ leadId: lead.id, whatsappUrl });
  } catch (error) {
    console.error('❌ [ProductController]: Error registrando lead de WhatsApp:', error);
    return res.status(500).json({ error: 'Error interno al generar el contacto por WhatsApp.' });
  }
};

// --- GESTIÓN DE INVENTARIO (PROTEGIDO) ---

export const getUserInventory = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const products = await prisma.product.findMany({
      where: { store: { ownerId: userId } },
      take: 200,
      orderBy: { createdAt: 'desc' },
      include: {
        variants: {
          where: { isActive: true },
          orderBy: { createdAt: 'asc' },
          select: { id: true, label: true, sku: true, price: true, stock: true, isActive: true },
        },
        store: {
          select: {
            id: true,
            name: true,
            type: true,
            logoUrl: true,
            isMerchantVerified: true,
          },
        },
      },
    });

    const enriched = products.map((item) => ({
      ...item,
      visibilityStatus: item.store.isMerchantVerified ? 'PUBLIC' : 'HIDDEN_UNTIL_KYC',
      preKycLimit: PRE_KYC_MAX_LISTINGS,
    }));

    return res.json(enriched);
  } catch (error) {
    console.error('Error cargando inventario:', error);
    return res.status(500).json({ error: 'Error al cargar tus productos.' });
  }
};

export const createProduct = async (req: AuthRequest, res: Response) => {
  try {
    const {
      storeId,
      title,
      description,
      price,
      currency,
      deliveryMode,
      images,
      categoryId,
      type,
      condition,
      brand,
      model,
      year,
      mileage,
      stock,
      suggestedCategory,
      variants,
    } = req.body;

    const userId = req.userId;

    if (!title || !description || !categoryId || !type || !storeId) {
      return res.status(400).json({ error: 'Faltan campos obligatorios.' });
    }
    if (!userId) {
      return res.status(401).json({ error: 'No se pudo identificar al usuario.' });
    }

    const validCurrency = normalizeCurrency(currency);
    if (!validCurrency) {
      return res.status(400).json({ error: 'Moneda no válida. Seleccioná ARS o USD.' });
    }

    const validDeliveryMode = normalizeDeliveryMode(deliveryMode);
    if (!validDeliveryMode) {
      return res.status(400).json({ error: 'Modalidad de entrega no válida.' });
    }

    const variantCheck = normalizeVariantsInput(variants, String(type));
    if (variantCheck.error) {
      return res.status(400).json({ error: variantCheck.error });
    }

    const [store, currentStoreProductsCount] = await Promise.all([
      prisma.store.findUnique({
        where: { id: String(storeId) },
        select: { id: true, ownerId: true, type: true, isMerchantVerified: true },
      }),
      prisma.product.count({ where: { storeId: String(storeId) } }),
    ]);

    if (!store) return res.status(404).json({ error: 'La tienda seleccionada no existe.' });
    if (store.ownerId !== userId) {
      return res.status(403).json({ error: 'No tienes permisos para publicar en esta tienda.' });
    }

    if (!store.isMerchantVerified && currentStoreProductsCount >= PRE_KYC_MAX_LISTINGS) {
      return res.status(403).json({
        error: 'PRE_KYC_LIMIT_REACHED',
        message: `Mientras tu tienda está en verificación KYC podés preparar hasta ${PRE_KYC_MAX_LISTINGS} publicaciones. Una vez aprobada tu identidad, podrás cargar publicaciones ilimitadas.`,
        limit: PRE_KYC_MAX_LISTINGS,
        currentCount: currentStoreProductsCount,
      });
    }

    if (store.type === 'PRODUCT_STORE' && type !== 'PRODUCTO') {
      return res
        .status(400)
        .json({ error: 'Las Tiendas de Productos solo pueden publicar PRODUCTOS físicos.' });
    }
    if (store.type === 'SERVICE_PROFESSIONAL' && type !== 'SERVICIO') {
      return res
        .status(400)
        .json({ error: 'Los Perfiles Profesionales solo pueden publicar SERVICIOS.' });
    }
    if (store.type === 'DIGITAL_CREATOR' && type !== 'INFOPRODUCTO') {
      return res
        .status(400)
        .json({ error: 'Los Creadores Digitales solo pueden publicar INFOPRODUCTOS.' });
    }

    const finalPrice = price !== undefined && price !== null && price !== '' ? Number(price) : 0;
    if (!Number.isFinite(finalPrice) || finalPrice < 0) {
      return res.status(400).json({ error: 'El precio ingresado no es válido.' });
    }
    if (type === 'PRODUCTO' && finalPrice <= 0) {
      return res
        .status(400)
        .json({ error: 'Para vender un Producto Físico, debes colocar un precio válido.' });
    }

    const parsedYear = year ? parseInt(String(year), 10) : null;
    const parsedMileage = mileage ? parseInt(String(mileage), 10) : null;
    const validVariants = variantCheck.variants && variantCheck.variants.length > 0 ? variantCheck.variants : null;

    const effectiveStock = validVariants
      ? validVariants.reduce((sum, v) => sum + v.stock, 0)
      : stock
        ? Math.max(1, parseInt(String(stock), 10) || 1)
        : 1;

    const newProduct = await prisma.product.create({
      data: {
        title: String(title).trim().slice(0, 180),
        description: String(description).trim().slice(0, 4000),
        price: finalPrice,
        currency: validCurrency,
        deliveryMode: type === 'PRODUCTO' ? validDeliveryMode : 'BOTH',
        images: normalizeImagesArray(images),
        storeId: store.id,
        categoryId: String(categoryId),
        type,
        condition: normalizeProductCondition(condition),
        brand: brand ? String(brand).trim().slice(0, 80) : null,
        model: model ? String(model).trim().slice(0, 80) : null,
        year: parsedYear && Number.isFinite(parsedYear) ? parsedYear : null,
        mileage: parsedMileage !== null && Number.isFinite(parsedMileage) ? parsedMileage : null,
        stock: effectiveStock,
        status: effectiveStock > 0 ? 'DISPONIBLE' : 'PAUSADO',
        suggestedCategory: suggestedCategory
          ? String(suggestedCategory).trim().slice(0, 100)
          : null,
        ...(validVariants
          ? {
              variants: {
                create: validVariants.map((v) => ({
                  label: v.label,
                  sku: v.sku,
                  price: v.price,
                  stock: v.stock,
                  isActive: true,
                })),
              },
            }
          : {}),
      },
      include: {
        variants: {
          where: { isActive: true },
          orderBy: { createdAt: 'asc' },
          select: { id: true, label: true, sku: true, price: true, stock: true, isActive: true },
        },
      },
    });

    return res.status(201).json({
      ...newProduct,
      visibilityStatus: store.isMerchantVerified ? 'PUBLIC' : 'HIDDEN_UNTIL_KYC',
      preKycRemaining: store.isMerchantVerified
        ? null
        : Math.max(0, PRE_KYC_MAX_LISTINGS - (currentStoreProductsCount + 1)),
    });
  } catch (error) {
    console.error('Error al crear producto:', error);
    return res.status(500).json({ error: 'Error interno al crear el producto.' });
  }
};

export const deleteProduct = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId;

    const product = await prisma.product.findUnique({
      where: { id },
      select: { id: true, images: true, store: { select: { ownerId: true } } },
    });
    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
    if (product.store.ownerId !== userId) {
      return res.status(403).json({ error: 'No tienes permiso.' });
    }

    const activeTransactions = await prisma.transaction.count({
      where: {
        OR: [{ productId: id }, { items: { some: { productId: id } } }],
        state: { in: ['PENDING', 'PAID_HELD', 'DELIVERY_CONFIRMED', 'DISPUTED'] },
      },
    });

    if (activeTransactions > 0) {
      return res
        .status(400)
        .json({ error: 'No puedes eliminar un producto con ventas/trabajos en curso.' });
    }

    await prisma.product.delete({ where: { id } });
    scheduleOrphanStorageCleanup(product.images);

    return res.json({ message: 'Producto eliminado.' });
  } catch (error) {
    console.error('Error eliminando producto:', error);
    return res.status(500).json({ error: 'Error al eliminar producto.' });
  }
};

export const updateProduct = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId;
    const {
      status,
      stock,
      title,
      description,
      price,
      currency,
      deliveryMode,
      images,
      categoryId,
      condition,
      brand,
      model,
      year,
      mileage,
      suggestedCategory,
      variants,
    } = req.body;

    const product = await prisma.product.findUnique({
      where: { id },
      select: {
        id: true,
        type: true,
        images: true,
        store: { select: { ownerId: true } },
        variants: {
          where: { isActive: true },
          select: { id: true },
        },
      },
    });
    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
    if (product.store.ownerId !== userId) {
      return res.status(403).json({ error: 'No tienes permiso.' });
    }

    const variantCheck = normalizeVariantsInput(variants, product.type);
    if (variantCheck.error) {
      return res.status(400).json({ error: variantCheck.error });
    }

    const updateData: Prisma.ProductUpdateInput = {};

    if (status !== undefined) {
      const upperStatus = String(status).trim().toUpperCase();
      if (upperStatus === 'DISPONIBLE' || upperStatus === 'PAUSADO') {
        updateData.status = upperStatus;
      }
    }
    if (stock !== undefined && variantCheck.variants === null) {
      const parsed = Number(stock);
      if (Number.isFinite(parsed)) updateData.stock = Math.max(0, Math.floor(parsed));
    }
    if (title !== undefined && String(title).trim()) {
      updateData.title = String(title).trim().slice(0, 180);
    }
    if (description !== undefined && String(description).trim()) {
      updateData.description = String(description).trim().slice(0, 4000);
    }

    if (price !== undefined && price !== null && price !== '') {
      const parsedPrice = Number(price);
      if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
        return res.status(400).json({ error: 'El precio ingresado no es válido.' });
      }
      if (product.type === 'PRODUCTO' && parsedPrice <= 0) {
        return res.status(400).json({ error: 'El precio del producto debe ser mayor a 0.' });
      }
      updateData.price = parsedPrice;
    }

    if (currency !== undefined) {
      const validCurrency = normalizeCurrency(currency);
      if (!validCurrency) {
        return res.status(400).json({ error: 'Moneda no válida. Seleccioná ARS o USD.' });
      }
      updateData.currency = validCurrency;
    }

    if (deliveryMode !== undefined) {
      const validDeliveryMode = normalizeDeliveryMode(deliveryMode);
      if (!validDeliveryMode) {
        return res.status(400).json({ error: 'Modalidad de entrega no válida.' });
      }
      updateData.deliveryMode = validDeliveryMode;
    }

    let nextImagesList: string[] | null = null;
    if (images !== undefined) {
      nextImagesList = normalizeImagesArray(images);
      updateData.images = nextImagesList;
    }
    if (categoryId !== undefined && categoryId) {
      updateData.category = { connect: { id: String(categoryId) } };
    }
    if (condition !== undefined) updateData.condition = normalizeProductCondition(condition);
    if (brand !== undefined) updateData.brand = brand ? String(brand).trim().slice(0, 80) : null;
    if (model !== undefined) updateData.model = model ? String(model).trim().slice(0, 80) : null;
    if (year !== undefined) {
      const parsed = year ? parseInt(String(year), 10) : null;
      updateData.year = parsed && Number.isFinite(parsed) ? parsed : null;
    }
    if (mileage !== undefined) {
      const parsed = mileage !== null && mileage !== '' ? parseInt(String(mileage), 10) : null;
      updateData.mileage = parsed !== null && Number.isFinite(parsed) ? parsed : null;
    }
    if (suggestedCategory !== undefined) {
      updateData.suggestedCategory = suggestedCategory
        ? String(suggestedCategory).trim().slice(0, 100)
        : null;
    }

    const updatedProduct = await prisma.$transaction(async (tx) => {
      if (variantCheck.variants !== null) {
        const existingIds = new Set(product.variants.map((v) => v.id));
        const keptIds = new Set<string>();

        for (const v of variantCheck.variants) {
          if (v.id && existingIds.has(v.id)) {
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
                productId: id,
                label: v.label,
                sku: v.sku,
                price: v.price,
                stock: v.stock,
                isActive: true,
              },
            });
          }
        }

        const idsToDeactivate = Array.from(existingIds).filter((vid) => !keptIds.has(vid));
        if (idsToDeactivate.length > 0) {
          await tx.productVariant.updateMany({
            where: { id: { in: idsToDeactivate }, productId: id },
            data: { isActive: false, stock: 0 },
          });
        }

        if (variantCheck.variants.length > 0) {
          const totalVariantStock = variantCheck.variants.reduce((sum, v) => sum + v.stock, 0);
          updateData.stock = totalVariantStock;
          if (totalVariantStock <= 0) {
            updateData.status = 'PAUSADO';
          }
        }
      }

      return tx.product.update({
        where: { id },
        data: updateData,
        include: {
          variants: {
            where: { isActive: true },
            orderBy: { createdAt: 'asc' },
            select: { id: true, label: true, sku: true, price: true, stock: true, isActive: true },
          },
        },
      });
    });

    if (nextImagesList !== null) {
      const removedImages = product.images.filter((oldUrl) => !nextImagesList!.includes(oldUrl));
      if (removedImages.length > 0) {
        scheduleOrphanStorageCleanup(removedImages);
      }
    }

    return res.json(updatedProduct);
  } catch (error) {
    console.error('Error actualizando producto:', error);
    return res.status(500).json({ error: 'Error al actualizar producto.' });
  }
};