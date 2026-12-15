// src/services/subscriptionEntitlementService.ts
import { EntitlementModule, EntitlementStatus } from '@prisma/client';
import { Resend } from 'resend';
import prisma from '../lib/prisma';
import { notifyUser } from './notificationService';

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;
const MAX_FOLLOWED_CATEGORIES = 15;
const MAX_HUNTER_RECIPIENTS_PER_NEED = 50;

const isReverseMarketEmailAlertsEnabled = (): boolean =>
  process.env.ENABLE_REVERSE_MARKET_EMAIL_ALERTS === 'true';

const escapeHtml = (raw: string): string => {
  const amp = String.fromCharCode(38);
  const map: Record<string, string> = {
    [amp]: amp + 'amp;',
    [String.fromCharCode(60)]: amp + 'lt;',
    [String.fromCharCode(62)]: amp + 'gt;',
    [String.fromCharCode(34)]: amp + 'quot;',
    [String.fromCharCode(39)]: amp + '#39;',
  };
  return raw.replace(/[&<>"']/g, (ch) => map[ch] || ch);
};

export const hasActiveEntitlement = async (
  userId: string,
  module: EntitlementModule,
  storeId?: string | null
): Promise<boolean> => {
  const now = new Date();
  const active = await prisma.userEntitlement.findFirst({
    where: {
      userId,
      module,
      status: EntitlementStatus.ACTIVE,
      ...(storeId ? { OR: [{ storeId }, { storeId: null }] } : {}),
      AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
    },
    select: { id: true },
  });
  return Boolean(active);
};

export const getHunterAlertPreferences = async (userId: string) => {
  const now = new Date();
  const existing = await prisma.userEntitlement.findFirst({
    where: {
      userId,
      module: EntitlementModule.REVERSE_MARKET_HUNTER,
    },
    orderBy: { updatedAt: 'desc' },
    select: {
      id: true,
      status: true,
      categoryIds: true,
      enablePriorityPush: true,
      enableEmailAlerts: true,
      startsAt: true,
      expiresAt: true,
    },
  });

  const isActive = Boolean(
    existing &&
      existing.status === EntitlementStatus.ACTIVE &&
      (!existing.expiresAt || existing.expiresAt > now)
  );

  return {
    module: EntitlementModule.REVERSE_MARKET_HUNTER,
    isActive,
    categoryIds: existing?.categoryIds || [],
    enablePriorityPush: existing ? existing.enablePriorityPush : true,
    enableEmailAlerts: existing ? existing.enableEmailAlerts : false,
    emailQuotaEnabledOnServer: isReverseMarketEmailAlertsEnabled(),
    expiresAt: existing?.expiresAt || null,
  };
};

export const upsertHunterAlertPreferences = async (
  userId: string,
  input: {
    categoryIds?: unknown;
    enablePriorityPush?: unknown;
    enableEmailAlerts?: unknown;
  }
): Promise<
  | { ok: true; preferences: Awaited<ReturnType<typeof getHunterAlertPreferences>> }
  | { ok: false; status: number; error: string }
> => {
  const rawCategories = Array.isArray(input.categoryIds) ? input.categoryIds : [];
  const cleanCategoryIds = Array.from(
    new Set(
      rawCategories
        .filter((c): c is string => typeof c === 'string')
        .map((c) => c.trim())
        .filter((c) => c.length > 0 && c.length <= 64)
    )
  ).slice(0, MAX_FOLLOWED_CATEGORIES);

  if (cleanCategoryIds.length > 0) {
    const validCount = await prisma.category.count({
      where: { id: { in: cleanCategoryIds } },
    });
    if (validCount !== cleanCategoryIds.length) {
      return {
        ok: false,
        status: 400,
        error: 'Una o más categorías seleccionadas para alertas no son válidas.',
      };
    }
  }

  const enablePriorityPush =
    typeof input.enablePriorityPush === 'boolean' ? input.enablePriorityPush : true;
  const requestedEmailAlerts =
    typeof input.enableEmailAlerts === 'boolean' ? input.enableEmailAlerts : false;

  const existing = await prisma.userEntitlement.findFirst({
    where: {
      userId,
      module: EntitlementModule.REVERSE_MARKET_HUNTER,
    },
    orderBy: { updatedAt: 'desc' },
    select: { id: true, status: true, expiresAt: true },
  });

  if (existing) {
    await prisma.userEntitlement.update({
      where: { id: existing.id },
      data: {
        categoryIds: cleanCategoryIds,
        enablePriorityPush,
        enableEmailAlerts: requestedEmailAlerts && isReverseMarketEmailAlertsEnabled(),
      },
    });
  } else {
    // Alta modular gratuita de alertas Web Push (sin consumir cuota de correo)
    await prisma.userEntitlement.create({
      data: {
        userId,
        module: EntitlementModule.REVERSE_MARKET_HUNTER,
        status: EntitlementStatus.ACTIVE,
        categoryIds: cleanCategoryIds,
        enablePriorityPush,
        enableEmailAlerts: false,
      },
    });
  }

  const updated = await getHunterAlertPreferences(userId);
  return { ok: true, preferences: updated };
};

export const dispatchReverseMarketHunterAlerts = async (params: {
  needId: string;
  requesterUserId: string;
  title: string;
  description: string;
  estimatedBudget: number | null;
  categoryId: string | null;
}): Promise<void> => {
  try {
    const now = new Date();
    const subscribers = await prisma.userEntitlement.findMany({
      where: {
        module: EntitlementModule.REVERSE_MARKET_HUNTER,
        status: EntitlementStatus.ACTIVE,
        userId: { not: params.requesterUserId },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      take: MAX_HUNTER_RECIPIENTS_PER_NEED,
      orderBy: { createdAt: 'asc' },
      select: {
        userId: true,
        categoryIds: true,
        enablePriorityPush: true,
        enableEmailAlerts: true,
        user: {
          select: {
            name: true,
            email: true,
          },
        },
      },
    });

    if (subscribers.length === 0) return;

    const matched = subscribers.filter((sub) => {
      if (sub.categoryIds.length === 0) return true;
      if (!params.categoryId) return true;
      return sub.categoryIds.includes(params.categoryId);
    });

    if (matched.length === 0) return;

    const formattedBudget = params.estimatedBudget
      ? `$${params.estimatedBudget.toLocaleString('es-AR')}`
      : 'A convenir';

    // 1. Prioridad Web Push + In-App (costo $0)
    for (const sub of matched) {
      if (!sub.enablePriorityPush) continue;
      notifyUser({
        userId: sub.userId,
        type: 'REVERSE_MARKET_OFFER',
        title: `🎯 Nuevo pedido: ${params.title.slice(0, 70)}`,
        body: `Presupuesto: ${formattedBudget}. ${params.description.slice(0, 110)}`,
        link: '/se-busca',
        metadata: { needId: params.needId, channel: 'HUNTER_PRIORITY' },
      });
    }

    // 2. Correo opcional controlado estrictamente por variable de entorno + suscripción
    if (!isReverseMarketEmailAlertsEnabled() || !resend) return;

    const emailTargets = matched
      .filter((sub) => sub.enableEmailAlerts && Boolean(sub.user.email))
      .slice(0, 10);

    if (emailTargets.length === 0) return;

    const safeTitle = escapeHtml(params.title);
    const safeDescription = escapeHtml(params.description);

    await Promise.allSettled(
      emailTargets.map((sub) => {
        const safeName = escapeHtml(sub.user.name || 'Comercio');
        return resend.emails.send({
          from: process.env.RESEND_FROM_EMAIL || 'Mission Vende <onboarding@resend.dev>',
          to: sub.user.email,
          subject: `🎯 Alerta Cazador: ${params.title.slice(0, 70)}`,
          html: `
            <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto;">
              <h3 style="color: #1a237e;">Hola ${safeName},</h3>
              <p>Se publicó un nuevo pedido en Mercado Inverso dentro de tus alertas:</p>
              <div style="background-color: #f8fafc; padding: 15px; border-left: 4px solid #1a237e; margin: 20px 0;">
                <strong>${safeTitle}</strong><br/>
                <p style="color: #64748b;">${safeDescription}</p>
                <p style="margin-top: 10px; font-weight: bold;">💰 Presupuesto: ${formattedBudget}</p>
              </div>
              <a href="https://mosstall-frontend.vercel.app/se-busca" style="display: inline-block; background-color: #1a237e; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold;">Enviar propuesta</a>
            </div>
          `,
        });
      })
    );
  } catch (err) {
    console.warn('⚠️ [EntitlementService]: Error despachando alertas de Mercado Inverso:', err);
  }
};

export const getStoreLeadsAnalytics30d = async (storeId: string, ownerId: string) => {
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    select: {
      id: true,
      name: true,
      ownerId: true,
      isMerchantVerified: true,
    },
  });

  if (!store) {
    return { ok: false as const, status: 404, error: 'Tienda no encontrada.' };
  }
  if (store.ownerId !== ownerId) {
    return {
      ok: false as const,
      status: 403,
      error: 'No tenés permisos para consultar las métricas de esta tienda.',
    };
  }

  const now = new Date();
  const since30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const since7d = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  // Consultas agregadas sobre índices [storeId, createdAt] sin N+1
  const [totalLeads30d, totalLeads7d, groupedByProduct, b2bEntitlement, featuredEntitlement] =
    await Promise.all([
      prisma.leadEvent.count({
        where: { storeId: store.id, createdAt: { gte: since30d } },
      }),
      prisma.leadEvent.count({
        where: { storeId: store.id, createdAt: { gte: since7d } },
      }),
      prisma.leadEvent.groupBy({
        by: ['productId'],
        where: { storeId: store.id, createdAt: { gte: since30d } },
        _count: { _all: true },
        orderBy: { _count: { productId: 'desc' } },
        take: 30,
      }),
      prisma.userEntitlement.findFirst({
        where: {
          userId: ownerId,
          module: EntitlementModule.MERCHANT_B2B_ANALYTICS,
          status: EntitlementStatus.ACTIVE,
          AND: [
            { OR: [{ storeId: store.id }, { storeId: null }] },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          ],
        },
        select: { id: true, expiresAt: true },
      }),
      prisma.userEntitlement.findFirst({
        where: {
          userId: ownerId,
          module: EntitlementModule.FEATURED_LISTING,
          status: EntitlementStatus.ACTIVE,
          AND: [
            { OR: [{ storeId: store.id }, { storeId: null }] },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          ],
        },
        select: { id: true, featuredSlots: true, expiresAt: true },
      }),
    ]);

  const productIds = groupedByProduct.map((row) => row.productId);
  const products =
    productIds.length > 0
      ? await prisma.product.findMany({
          where: { id: { in: productIds }, storeId: store.id },
          select: {
            id: true,
            title: true,
            price: true,
            currency: true,
            status: true,
            featuredUntil: true,
          },
        })
      : [];

  const productById = new Map(products.map((p) => [p.id, p]));

  const leadsByProduct = groupedByProduct
    .map((row) => {
      const prod = productById.get(row.productId);
      if (!prod) return null;
      return {
        productId: prod.id,
        title: prod.title,
        price: prod.price,
        currency: prod.currency,
        status: prod.status,
        isFeaturedActive: Boolean(prod.featuredUntil && prod.featuredUntil > now),
        featuredUntil: prod.featuredUntil,
        leads30d: row._count._all,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  return {
    ok: true as const,
    data: {
      storeId: store.id,
      storeName: store.name,
      isMerchantVerified: store.isMerchantVerified,
      windowDays: 30,
      totalLeads30d,
      totalLeads7d,
      leadsByProduct,
      entitlements: {
        hasB2bAnalyticsPlan: Boolean(b2bEntitlement),
        b2bExpiresAt: b2bEntitlement?.expiresAt || null,
        featuredSlotsAvailable: featuredEntitlement?.featuredSlots || 0,
        featuredExpiresAt: featuredEntitlement?.expiresAt || null,
      },
    },
  };
};