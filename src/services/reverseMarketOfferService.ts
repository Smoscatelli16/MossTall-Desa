// src/services/reverseMarketOfferService.ts
import prisma from '../lib/prisma';
import { notifyUser } from './notificationService';
import { buildTransactionFinancialData } from '../utils/transactionState';

export const canAccessNeedChatRoom = async (params: {
  chatRoomId: string;
  needOwnerId: string;
  userId: string;
  isAdmin: boolean;
}): Promise<boolean> => {
  const { chatRoomId, needOwnerId, userId, isAdmin } = params;
  if (isAdmin || needOwnerId === userId) return true;

  const otherOffererMsg = await prisma.message.findFirst({
    where: {
      chatRoomId,
      senderId: { not: needOwnerId },
    },
    select: { senderId: true },
  });

  return !otherOffererMsg || otherOffererMsg.senderId === userId;
};

export const createReverseMarketPaymentOffer = async (params: {
  chatRoomId: string;
  sellerId: string;
  amount: unknown;
  description?: unknown;
}): Promise<
  { ok: true; transaction: any } | { ok: false; status: number; error: string }
> => {
  const { chatRoomId, sellerId, amount, description } = params;

  const chatRoom = await prisma.chatRoom.findUnique({
    where: { id: String(chatRoomId) },
    include: { needListing: true, transaction: true },
  });

  if (!chatRoom || !chatRoom.needListing) {
    return { ok: false, status: 404, error: 'Sala no válida para generar ofertas.' };
  }

  if (chatRoom.transaction) {
    return { ok: false, status: 400, error: 'Ya existe una oferta de pago activa en esta sala.' };
  }

  if (chatRoom.needListing.userId === sellerId) {
    return {
      ok: false,
      status: 403,
      error: 'El creador de la necesidad no puede auto-cobrarse.',
    };
  }

  const amountNum = parseFloat(String(amount));
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    return { ok: false, status: 400, error: 'Monto inválido.' };
  }

  const buyerId = chatRoom.needListing.userId;

  const sellerStore = await prisma.store.findFirst({
    where: { ownerId: sellerId },
    orderBy: { isMerchantVerified: 'desc' },
  });

  if (!sellerStore) {
    return {
      ok: false,
      status: 403,
      error: 'Debés crear tu perfil comercial antes de generar una oferta de cobro.',
    };
  }

  const cleanDescription =
    typeof description === 'string' && description.trim()
      ? description.trim().slice(0, 180)
      : `Acuerdo a medida: ${chatRoom.needListing.title}`.slice(0, 180);

  const { prismaData } = buildTransactionFinancialData({
    productPrice: amountNum,
    shippingCost: 0,
    applyGatewaySurcharge: true,
  });

  const transaction = await prisma.$transaction(async (tx) => {
    const phantomProduct = await tx.product.create({
      data: {
        title: cleanDescription,
        description: 'Acuerdo privado generado desde el Mercado Inverso.',
        price: amountNum,
        storeId: sellerStore.id,
        type: 'SERVICIO',
        status: 'PAUSADO',
        stock: 1,
      },
    });

    const createdTx = await tx.transaction.create({
      data: {
        buyerId,
        sellerId,
        storeId: sellerStore.id,
        productId: phantomProduct.id,
        paymentGateway: 'MERCADO_PAGO',
        state: 'PENDING',
        isReverseMarket: true,
        ...prismaData,
        history: { create: { newState: 'PENDING', actorId: sellerId } },
      },
    });

    await tx.chatRoom.update({
      where: { id: chatRoom.id },
      data: { transactionId: createdTx.id, updatedAt: new Date() },
    });

    await tx.needListing.update({
      where: { id: chatRoom.needListing!.id },
      data: { status: 'FULFILLED', lastActivityAt: new Date() },
    });

    await tx.message.create({
      data: {
        chatRoomId: chatRoom.id,
        senderId: sellerId,
        content: `💳 He generado un botón de pago seguro por $${amountNum.toLocaleString('es-AR')}. Al pagarlo el dinero quedará protegido por Mission Vende hasta que finalice la operación.`,
        isRead: false,
      },
    });

    return createdTx;
  });

  notifyUser({
    userId: buyerId,
    type: 'REVERSE_MARKET_OFFER',
    title: 'Nueva oferta lista para pagar',
    body: `Te enviaron una propuesta por "${chatRoom.needListing.title}" ($${amountNum.toLocaleString('es-AR')}).`,
    link: `/chat/${transaction.id}`,
  });

  return { ok: true, transaction };
};