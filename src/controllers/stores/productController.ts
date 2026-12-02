// src/controllers/stores/productController.ts
import { Request, Response } from 'express';
import { DeliveryMode, ListingType, Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { MASTER_CATEGORY_SLUGS } from '../../services/categorySeedService';

const ALLOWED_CURRENCIES = ['ARS', 'USD'] as const;
type ProductCurrency = (typeof ALLOWED_CURRENCIES)[number];

const ALLOWED_DELIVERY_MODES: DeliveryMode[] = ['BOTH', 'DELIVERY_ONLY', 'PICKUP_ONLY'];

const normalizeCurrency = (rawCurrency: unknown): ProductCurrency | null => {
  if (rawCurrency === undefined || rawCurrency === null || rawCurrency === '') {
    return 'ARS';
  }
  const upper = String(rawCurrency).trim().toUpperCase();
  if (upper === 'ARS' || upper === 'USD') {
    return upper;
  }
  return null;
};

const normalizeDeliveryMode = (rawMode: unknown): DeliveryMode | null => {
  if (rawMode === undefined || rawMode === null || rawMode === '') {
    return 'BOTH';
  }
  const upper = String(rawMode).trim().toUpperCase() as DeliveryMode;
  return ALLOWED_DELIVERY_MODES.includes(upper) ? upper : null;
};

const normalizeImagesArray = (rawImages: unknown): string[] => {
  if (!Array.isArray(rawImages)) return [];
  return rawImages
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((url) => url.length > 0);
};

// Resuelve todos los IDs descendientes (hijos y nietos) de una categoría por ID o slug
const resolveCategoryBranchIds = async (categoryIdentifier: string): Promise<string[]> => {
  const allCategories = await prisma.category.findMany({
    select: { id: true, slug: true, parentId: true },
  });

  const target = allCategories.find(
    (c) => c.id === categoryIdentifier || c.slug === categoryIdentifier
  );
  if (!target) return [categoryIdentifier];

  const childrenByParent = new Map<string, string[]>();
  for (const cat of allCategories) {
    if (!cat.parentId) continue;
    const list = childrenByParent.get(cat.parentId) || [];
    list.push(cat.id);
    childrenByParent.set(cat.parentId, list);
  }

  const collected = new Set<string>([target.id]);
  const queue = [target.id];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const children = childrenByParent.get(currentId) || [];
    for (const childId of children) {
      if (!collected.has(childId)) {
        collected.add(childId);
        queue.push(childId);
      }
    }
  }

  return Array.from(collected);
};

// --- CATEGORÍAS JERÁRQUICAS MULTINIVEL (GET /api/categories y GET /api/categories/tree) ---
export const getCategories = async (req: Request, res: Response) => {
  try {
    const rawStoreType = String(req.query.storeType || '').trim().toUpperCase();
    const validStoreTypes: ListingType[] = ['PRODUCTO', 'SERVICIO', 'INFOPRODUCTO'];
    const storeTypeFilter = validStoreTypes.includes(rawStoreType as ListingType)
      ? (rawStoreType as ListingType)
      : undefined;

    const officialSlugs = Array.from(MASTER_CATEGORY_SLUGS);

    const categories = await prisma.category.findMany({
      where: {
        parentId: null,
        slug: { in: officialSlugs },
        ...(storeTypeFilter ? { storeType: storeTypeFilter } : {}),
      },
      include: {
        children: {
          where: { slug: { in: officialSlugs } },
          orderBy: { name: 'asc' },
          include: {
            children: {
              where: { slug: { in: officialSlugs } },
              orderBy: { name: 'asc' },
            },
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    res.setHeader('Cache-Control', 'public, max-age=120, stale-while-revalidate=300');
    res.status(200).json(categories);
  } catch (error) {
    console.error('Error al obtener categorías:', error);
    res.status(500).json({ error: 'Error interno al obtener categorías.' });
  }
};

// --- PRODUCTOS PÚBLICOS (BÚSQUEDA DESCENDENTE POR RAMA, FILTROS Y PAGINACIÓN) ---
export const getPublicProducts = async (req: Request, res: Response) => {
  try {
    const {
      search,
      categoryId,
      minPrice,
      maxPrice,
      sort,
      condition,
      brand,
      minYear,
      maxYear,
      maxKm,
      page,
      type,
      currency,
    } = req.query;

    const whereClause: Prisma.ProductWhereInput = {
      status: 'DISPONIBLE',
      stock: { gt: 0 },
    };

    if (search) {
      const terms = String(search).trim().split(/\s+/);
      if (terms.length > 0) {
        whereClause.AND = terms.map((term) => ({
          OR: [
            { title: { contains: term, mode: 'insensitive' } },
            { description: { contains: term, mode: 'insensitive' } },
            { brand: { contains: term, mode: 'insensitive' } },
            { model: { contains: term, mode: 'insensitive' } },
            { category: { name: { contains: term, mode: 'insensitive' } } },
          ],
        }));
      }
    }

    if (categoryId && String(categoryId).trim() !== '') {
      const branchIds = await resolveCategoryBranchIds(String(categoryId).trim());
      whereClause.categoryId = { in: branchIds };
    }

    if (type) {
      const types = String(type).split(',');
      whereClause.type = { in: types as any[] };
    }

    if (currency) {
      const upperCurrency = String(currency).trim().toUpperCase();
      if (upperCurrency === 'ARS' || upperCurrency === 'USD') {
        whereClause.currency = upperCurrency;
      }
    }

    if (minPrice || maxPrice) {
      whereClause.price = {};
      if (minPrice) whereClause.price.gte = Number(minPrice);
      if (maxPrice) whereClause.price.lte = Number(maxPrice);
    }

    if (condition) whereClause.condition = condition as any;
    if (brand) whereClause.brand = { contains: String(brand), mode: 'insensitive' };

    if (minYear || maxYear) {
      whereClause.year = {};
      if (minYear) whereClause.year.gte = Number(minYear);
      if (maxYear) whereClause.year.lte = Number(maxYear);
    }

    if (maxKm) whereClause.mileage = { lte: Number(maxKm) };

    let orderBy: Prisma.ProductOrderByWithRelationInput = { createdAt: 'desc' };
    if (sort === 'price_asc') orderBy = { price: 'asc' };
    if (sort === 'price_desc') orderBy = { price: 'desc' };
    if (sort === 'oldest') orderBy = { createdAt: 'asc' };

    const currentPage = Number(page) || 1;
    const take = 20;
    const skip = (currentPage - 1) * take;

    const [products, totalItems] = await Promise.all([
      prisma.product.findMany({
        where: whereClause,
        orderBy: orderBy,
        take: take,
        skip: skip,
        include: {
          store: {
            select: {
              id: true,
              name: true,
              logoUrl: true,
              type: true,
              ownerId: true,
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
                    select: {
                      id: true,
                      name: true,
                      slug: true,
                      level: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.product.count({ where: whereClause }),
    ]);

    const totalPages = Math.ceil(totalItems / take);

    res.status(200).json({
      products,
      pagination: {
        currentPage,
        totalPages,
        totalItems,
      },
    });
  } catch (error) {
    console.error('❌ Error crítico en búsqueda:', error);
    res.status(500).json({ error: 'Error interno al obtener los productos.' });
  }
};

export const getProductDetail = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const product = await prisma.product.findUnique({
      where: { id: id },
      include: {
        store: {
          select: {
            id: true,
            name: true,
            logoUrl: true,
            type: true,
            isMerchantVerified: true,
            ratingAverage: true,
            totalReviews: true,
            totalSales: true,
            mpCollectorId: true,
            mpAccessToken: true,
            address: {
              select: {
                city: true,
                province: true,
              },
            },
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
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    level: true,
                  },
                },
              },
            },
          },
        },
        questions: {
          orderBy: { createdAt: 'desc' },
          include: {
            asker: { select: { name: true } },
          },
        },
      },
    });

    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });

    const [productSalesCount, storeSalesCount] = await Promise.all([
      prisma.transaction.count({
        where: {
          productId: product.id,
          state: 'FUNDS_RELEASED',
        },
      }),
      prisma.transaction.count({
        where: {
          sellerId: product.store.owner.id,
          state: 'FUNDS_RELEASED',
        },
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

    res.status(200).json({
      ...product,
      categoryBreadcrumb,
      soldCount: productSalesCount,
      store: {
        ...safeStore,
        owner: safeOwner,
        contactPhone: ownerContactPhone || null,
        ratingAverage: effectiveRatingAverage,
        totalReviews: effectiveTotalReviews,
        totalSales: effectiveTotalSales,
        isMpConnected: Boolean(mpCollectorId && mpAccessToken),
      },
    });
  } catch (error) {
    console.error('Error al obtener el producto:', error);
    res.status(500).json({ error: 'Error interno al obtener el producto.' });
  }
};

// --- GESTIÓN DE INVENTARIO (PROTEGIDO) ---

export const getUserInventory = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const products = await prisma.product.findMany({
      where: {
        store: { ownerId: userId },
      },
      orderBy: { createdAt: 'desc' },
      include: { store: { select: { name: true, type: true, logoUrl: true } } },
    });
    res.json(products);
  } catch (error) {
    console.error('Error cargando inventario:', error);
    res.status(500).json({ error: 'Error al cargar tus productos.' });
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

    const store = await prisma.store.findUnique({
      where: { id: storeId },
    });

    if (!store) {
      return res.status(404).json({ error: 'La tienda seleccionada no existe.' });
    }

    if (store.ownerId !== userId) {
      return res.status(403).json({ error: 'No tienes permisos para publicar en esta tienda.' });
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

    let finalPrice = 0;
    if (price !== undefined && price !== null && price !== '') {
      finalPrice = Number(price);
    }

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
    const orderedImages = normalizeImagesArray(images);

    const newProduct = await prisma.product.create({
      data: {
        title: String(title).trim(),
        description: String(description).trim(),
        price: finalPrice,
        currency: validCurrency,
        deliveryMode: type === 'PRODUCTO' ? validDeliveryMode : 'BOTH',
        images: orderedImages,
        storeId: storeId,
        categoryId,
        type,
        condition: condition || null,
        brand: brand ? String(brand).trim() : null,
        model: model ? String(model).trim() : null,
        year: parsedYear,
        mileage: parsedMileage,
        stock: stock ? parseInt(String(stock), 10) : 1,
        suggestedCategory: suggestedCategory ? String(suggestedCategory).trim() : null,
      },
    });

    res.status(201).json(newProduct);
  } catch (error) {
    console.error('Error al crear producto:', error);
    res.status(500).json({ error: 'Error interno al crear el producto.' });
  }
};

export const deleteProduct = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId;

    const product = await prisma.product.findUnique({
      where: { id },
      include: { store: true },
    });
    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
    if (product.store.ownerId !== userId)
      return res.status(403).json({ error: 'No tienes permiso.' });

    const activeTransactions = await prisma.transaction.count({
      where: {
        productId: id,
        state: { in: ['PENDING', 'PAID_HELD', 'DELIVERY_CONFIRMED', 'DISPUTED'] },
      },
    });

    if (activeTransactions > 0) {
      return res
        .status(400)
        .json({ error: 'No puedes eliminar un producto con ventas/trabajos en curso.' });
    }

    await prisma.product.delete({ where: { id } });
    res.json({ message: 'Producto eliminado.' });
  } catch (error) {
    console.error('Error eliminando producto:', error);
    res.status(500).json({ error: 'Error al eliminar producto.' });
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
    } = req.body;

    const product = await prisma.product.findUnique({
      where: { id },
      include: { store: true },
    });
    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
    if (product.store.ownerId !== userId)
      return res.status(403).json({ error: 'No tienes permiso.' });

    const updateData: Prisma.ProductUpdateInput = {};

    if (status !== undefined) updateData.status = String(status);
    if (stock !== undefined) updateData.stock = Math.max(0, Number(stock));
    if (title !== undefined && String(title).trim()) updateData.title = String(title).trim();
    if (description !== undefined && String(description).trim()) {
      updateData.description = String(description).trim();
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

    if (images !== undefined) {
      updateData.images = normalizeImagesArray(images);
    }

    if (categoryId !== undefined && categoryId) {
      updateData.category = { connect: { id: String(categoryId) } };
    }

    if (condition !== undefined) updateData.condition = condition || null;
    if (brand !== undefined) updateData.brand = brand ? String(brand).trim() : null;
    if (model !== undefined) updateData.model = model ? String(model).trim() : null;
    if (year !== undefined) updateData.year = year ? parseInt(String(year), 10) : null;
    if (mileage !== undefined) updateData.mileage = mileage ? parseInt(String(mileage), 10) : null;
    if (suggestedCategory !== undefined) {
      updateData.suggestedCategory = suggestedCategory ? String(suggestedCategory).trim() : null;
    }

    const updatedProduct = await prisma.product.update({
      where: { id },
      data: updateData,
    });

    res.json(updatedProduct);
  } catch (error) {
    console.error('Error actualizando producto:', error);
    res.status(500).json({ error: 'Error al actualizar producto.' });
  }
};

// --- MÓDULO DE PREGUNTAS Y RESPUESTAS (Q&A) ---

export const askQuestion = async (req: AuthRequest, res: Response) => {
  try {
    const { id: productId } = req.params;
    const { content } = req.body;
    const askerId = req.userId;

    if (!askerId) return res.status(401).json({ error: 'Debes iniciar sesión para preguntar.' });
    if (!content || content.trim().length < 5)
      return res.status(400).json({ error: 'La pregunta es muy corta.' });

    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { store: true },
    });
    if (!product) return res.status(404).json({ error: 'Producto no encontrado.' });
    if (product.store.ownerId === askerId)
      return res.status(400).json({ error: 'No puedes preguntarte a ti mismo.' });

    const newQuestion = await prisma.question.create({
      data: {
        content: content.trim(),
        productId,
        askerId,
      },
      include: { asker: { select: { name: true } } },
    });

    res.status(201).json(newQuestion);
  } catch (error) {
    console.error('Error creando pregunta:', error);
    res.status(500).json({ error: 'Error al enviar la pregunta.' });
  }
};

export const answerQuestion = async (req: AuthRequest, res: Response) => {
  try {
    const { id: questionId } = req.params;
    const { answer } = req.body;
    const userId = req.userId;

    if (!answer || answer.trim().length < 2)
      return res.status(400).json({ error: 'La respuesta es inválida.' });

    const question = await prisma.question.findUnique({
      where: { id: questionId },
      include: { product: { include: { store: true } } },
    });

    if (!question) return res.status(404).json({ error: 'Pregunta no encontrada.' });
    if (question.product.store.ownerId !== userId)
      return res.status(403).json({ error: 'Solo el dueño de la tienda puede responder.' });
    if (question.answer) return res.status(400).json({ error: 'Esta pregunta ya fue respondida.' });

    const updatedQuestion = await prisma.question.update({
      where: { id: questionId },
      data: {
        answer: answer.trim(),
        answeredAt: new Date(),
        isReadByAsker: false,
      },
    });

    res.json(updatedQuestion);
  } catch (error) {
    console.error('Error respondiendo pregunta:', error);
    res.status(500).json({ error: 'Error al enviar la respuesta.' });
  }
};