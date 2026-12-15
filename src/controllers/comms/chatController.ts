// src/controllers/comms/chatController.ts
import { Response } from 'express';
import { Resend } from 'resend';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { notifyUser } from '../../services/notificationService';
import {
  canAccessNeedChatRoom,
  createReverseMarketPaymentOffer,
} from '../../services/reverseMarketOfferService';

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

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

// 1. OBTENER MIS CHATS (INBOX)
export const getInbox = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const chats = await prisma.chatRoom.findMany({
      where: {
        OR: [
          { transaction: { buyerId: userId } },
          { transaction: { sellerId: userId } },
          { needListing: { userId } },
          { messages: { some: { senderId: userId } } },
        ],
      },
      take: 50,
      include: {
        transaction: {
          include: {
            product: { select: { title: true, type: true } },
            buyer: { select: { name: true, id: true } },
            seller: { select: { name: true, id: true } },
          },
        },
        needListing: {
          include: {
            user: { select: { name: true, id: true } },
          },
        },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        _count: {
          select: {
            messages: {
              where: {
                senderId: { not: userId },
                isRead: false,
              },
            },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return res.json(chats);
  } catch (error) {
    console.error('Error fetching chats:', error);
    return res.status(500).json({ error: 'Error al cargar chats.' });
  }
};

// 2. ENTRAR A UNA SALA (GET OR CREATE - Híbrido Completo)
export const getOrCreateChatRoom = async (req: AuthRequest, res: Response) => {
  try {
    const { transactionId } = req.params;
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    const isAdmin = user?.role === 'ADMIN';

    const existingChatRoom = await prisma.chatRoom.findUnique({
      where: { id: transactionId },
      include: {
        transaction: {
          include: {
            product: { select: { title: true, type: true, price: true, images: true } },
            buyer: { select: { name: true, id: true, email: true } },
            seller: { select: { name: true, id: true, email: true } },
          },
        },
        needListing: {
          include: { user: { select: { name: true, id: true } } },
        },
      },
    });

    if (existingChatRoom) {
      if (existingChatRoom.transaction) {
        if (
          existingChatRoom.transaction.buyerId !== userId &&
          existingChatRoom.transaction.sellerId !== userId &&
          !isAdmin
        ) {
          return res.status(403).json({ error: 'No tienes permiso para ver este chat.' });
        }
      } else if (existingChatRoom.needListing) {
        const allowed = await canAccessNeedChatRoom({
          chatRoomId: existingChatRoom.id,
          needOwnerId: existingChatRoom.needListing.userId,
          userId,
          isAdmin,
        });
        if (!allowed) {
          return res.status(403).json({ error: 'No tienes permiso para ver este chat.' });
        }
      }
      return res.json(existingChatRoom);
    }

    const transaction = await prisma.transaction.findUnique({
      where: { id: transactionId },
      select: { id: true, buyerId: true, sellerId: true },
    });

    if (transaction) {
      if (transaction.buyerId !== userId && transaction.sellerId !== userId && !isAdmin) {
        return res.status(403).json({ error: 'No tienes permiso para ver este chat.' });
      }

      const chatInclude = {
        transaction: {
          include: {
            product: { select: { title: true, type: true, price: true, images: true } },
            buyer: { select: { name: true, id: true, email: true } },
            seller: { select: { name: true, id: true, email: true } },
          },
        },
      };

      let chatRoom = await prisma.chatRoom.findUnique({
        where: { transactionId },
        include: chatInclude,
      });

      if (!chatRoom) {
        chatRoom = await prisma.chatRoom.create({
          data: { transactionId },
          include: chatInclude,
        });
      }
      return res.json(chatRoom);
    }

    const needListing = await prisma.needListing.findUnique({
      where: { id: transactionId },
      select: { id: true, userId: true, status: true },
    });

    if (needListing) {
      if (needListing.userId === userId) {
        return res
          .status(400)
          .json({ error: 'Eres el creador de este anuncio. Revisa tu buzón para ver las ofertas.' });
      }
      if (needListing.status !== 'OPEN') {
        return res.status(400).json({ error: 'Esta búsqueda ya no está abierta.' });
      }

      let chatRoom = await prisma.chatRoom.findFirst({
        where: {
          needListingId: needListing.id,
          messages: { some: { senderId: userId } },
        },
        include: { needListing: { include: { user: { select: { name: true, id: true } } } } },
      });

      if (!chatRoom) {
        chatRoom = await prisma.chatRoom.create({
          data: { needListingId: needListing.id },
          include: { needListing: { include: { user: { select: { name: true, id: true } } } } },
        });
      }
      return res.json(chatRoom);
    }

    return res.status(404).json({ error: 'Referencia no encontrada.' });
  } catch (error) {
    console.error('Error accessing chat:', error);
    return res.status(500).json({ error: 'Error al acceder al chat.' });
  }
};

// 3. ENVIAR MENSAJE
export const sendMessage = async (req: AuthRequest, res: Response) => {
  try {
    const { chatRoomId, content } = req.body;
    const senderId = req.userId;
    if (!senderId) return res.status(401).json({ error: 'No autorizado.' });

    const cleanContent = typeof content === 'string' ? content.trim().slice(0, 2000) : '';
    if (!cleanContent) return res.status(400).json({ error: 'Mensaje vacío.' });

    const chatRoom = await prisma.chatRoom.findUnique({
      where: { id: String(chatRoomId) },
      include: {
        transaction: {
          select: {
            id: true,
            state: true,
            buyerId: true,
            sellerId: true,
            buyer: { select: { id: true, name: true, email: true } },
            seller: { select: { id: true, name: true, email: true } },
          },
        },
        needListing: {
          select: {
            id: true,
            title: true,
            userId: true,
            user: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    if (!chatRoom) return res.status(404).json({ error: 'Sala de chat no encontrada.' });

    let receiverId: string | undefined;
    let receiverEmail: string | undefined;
    let senderName = 'Usuario';

    if (chatRoom.transaction) {
      if (chatRoom.transaction.state === 'REFUNDED') {
        return res
          .status(403)
          .json({ error: 'La transacción fue cancelada. No se pueden enviar mensajes.' });
      }

      const isBuyer = chatRoom.transaction.buyerId === senderId;
      const isSeller = chatRoom.transaction.sellerId === senderId;

      if (!isBuyer && !isSeller) {
        return res.status(403).json({ error: 'No perteneces a este chat.' });
      }

      receiverId = isBuyer ? chatRoom.transaction.sellerId : chatRoom.transaction.buyerId;
      receiverEmail = isBuyer ? chatRoom.transaction.seller.email : chatRoom.transaction.buyer.email;
      senderName = isBuyer
        ? chatRoom.transaction.buyer?.name || 'Usuario'
        : chatRoom.transaction.seller?.name || 'Usuario';
    } else if (chatRoom.needListing) {
      const allowed = await canAccessNeedChatRoom({
        chatRoomId: chatRoom.id,
        needOwnerId: chatRoom.needListing.userId,
        userId: senderId,
        isAdmin: false,
      });
      if (!allowed) {
        return res.status(403).json({ error: 'No perteneces a este chat.' });
      }

      const isCreator = chatRoom.needListing.userId === senderId;
      if (isCreator) {
        const otherMessage = await prisma.message.findFirst({
          where: { chatRoomId: chatRoom.id, senderId: { not: senderId } },
          include: { sender: { select: { id: true, email: true } } },
        });
        receiverId = otherMessage?.sender?.id;
        receiverEmail = otherMessage?.sender?.email;
        senderName = chatRoom.needListing.user.name || 'Usuario';
      } else {
        receiverId = chatRoom.needListing.userId;
        receiverEmail = chatRoom.needListing.user.email;
        const offerer = await prisma.user.findUnique({
          where: { id: senderId },
          select: { name: true },
        });
        senderName = offerer?.name || 'Usuario';
      }
    } else {
      return res.status(400).json({ error: 'Sala inválida.' });
    }

    const now = new Date();
    const message = await prisma.message.create({
      data: {
        chatRoomId: chatRoom.id,
        senderId,
        content: cleanContent,
        isRead: false,
      },
    });

    await prisma.chatRoom.update({
      where: { id: chatRoom.id },
      data: { updatedAt: now },
    });

    if (chatRoom.needListing) {
      await prisma.needListing
        .update({
          where: { id: chatRoom.needListing.id },
          data: { lastActivityAt: now },
        })
        .catch(() => {});
    }

    if (receiverId && receiverId !== senderId) {
      notifyUser({
        userId: receiverId,
        type: 'CHAT_MESSAGE',
        title: `Nuevo mensaje de ${senderName}`,
        body: cleanContent.slice(0, 140),
        link: `/chat/${chatRoom.transaction?.id || chatRoom.id}`,
      });
    }

    if (resend && receiverEmail) {
      const safeSender = escapeHtml(senderName);
      const safeContent = escapeHtml(cleanContent);
      resend.emails
        .send({
          from: process.env.RESEND_FROM_EMAIL || 'Mission Vende Chat <onboarding@resend.dev>',
          to: receiverEmail,
          subject: `💬 Nuevo mensaje de ${senderName.slice(0, 60)}`,
          html: `<p><strong>${safeSender}</strong> te escribió:</p><blockquote>"${safeContent}"</blockquote><p>Entra a Mission Vende para responder.</p>`,
        })
        .catch(console.error);
    }

    return res.status(201).json(message);
  } catch (error) {
    console.error('Error sending message:', error);
    return res.status(500).json({ error: 'Error al enviar mensaje.' });
  }
};

// 4. OBTENER MENSAJES DE UNA SALA
export const getMessages = async (req: AuthRequest, res: Response) => {
  try {
    const { chatRoomId } = req.params;
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const chatRoom = await prisma.chatRoom.findUnique({
      where: { id: chatRoomId },
      include: {
        transaction: { select: { buyerId: true, sellerId: true } },
        needListing: { select: { userId: true } },
      },
    });

    if (!chatRoom) return res.status(404).json({ error: 'Sala no encontrada.' });

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    const isAdmin = user?.role === 'ADMIN';

    if (chatRoom.transaction) {
      if (
        chatRoom.transaction.buyerId !== userId &&
        chatRoom.transaction.sellerId !== userId &&
        !isAdmin
      ) {
        return res.status(403).json({ error: 'Sin permiso.' });
      }
    } else if (chatRoom.needListing) {
      const allowed = await canAccessNeedChatRoom({
        chatRoomId,
        needOwnerId: chatRoom.needListing.userId,
        userId,
        isAdmin,
      });
      if (!allowed) {
        return res.status(403).json({ error: 'Sin permiso.' });
      }
    }

    if (!isAdmin) {
      await prisma.message.updateMany({
        where: {
          chatRoomId,
          senderId: { not: userId },
          isRead: false,
        },
        data: { isRead: true },
      });
    }

    const messages = await prisma.message.findMany({
      where: { chatRoomId },
      orderBy: { createdAt: 'asc' },
      take: 120,
      include: { sender: { select: { name: true, id: true } } },
    });

    return res.json(messages);
  } catch (error) {
    console.error('Error fetching messages:', error);
    return res.status(500).json({ error: 'Error al cargar mensajes.' });
  }
};

// 5. GENERAR OFERTA DE PAGO Y CERRAR ANUNCIO
export const generatePaymentOffer = async (req: AuthRequest, res: Response) => {
  try {
    const { chatRoomId, amount, description } = req.body;
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const outcome = await createReverseMarketPaymentOffer({
      chatRoomId: String(chatRoomId || ''),
      sellerId: userId,
      amount,
      description,
    });

    if (!outcome.ok) {
      return res.status(outcome.status).json({ error: outcome.error });
    }

    return res.status(200).json({
      message: 'Oferta generada con éxito.',
      transaction: outcome.transaction,
    });
  } catch (error) {
    console.error('Error al generar oferta:', error);
    return res.status(500).json({ error: 'Error interno al generar la oferta.' });
  }
};