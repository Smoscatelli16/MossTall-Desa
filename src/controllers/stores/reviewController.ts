// src/controllers/stores/reviewController.ts
import { Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

export const createReview = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(401).json({ error: 'No autorizado.' });
    }

    const { transactionId, rating, comment } = req.body;
    const cleanTransactionId = typeof transactionId === 'string' ? transactionId.trim() : '';

    if (!cleanTransactionId || rating === undefined || rating === null) {
      return res.status(400).json({ error: 'Faltan datos obligatorios para la reseña.' });
    }

    const numericRating = Number(rating);
    if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
      return res
        .status(400)
        .json({ error: 'La calificación debe ser un número entero entre 1 y 5.' });
    }

    const cleanComment =
      typeof comment === 'string' && comment.trim().length > 0
        ? comment.trim().slice(0, 1000)
        : null;

    const transaction = await prisma.transaction.findUnique({
      where: { id: cleanTransactionId },
      select: {
        id: true,
        buyerId: true,
        sellerId: true,
        state: true,
        review: { select: { id: true } },
        product: { select: { storeId: true } },
      },
    });

    if (!transaction) {
      return res.status(404).json({ error: 'Transacción no encontrada.' });
    }
    if (transaction.buyerId !== userId) {
      return res.status(403).json({ error: 'Solo el comprador puede dejar una reseña.' });
    }
    if (transaction.state !== 'FUNDS_RELEASED') {
      return res.status(400).json({ error: 'Solo puedes calificar compras finalizadas.' });
    }
    if (transaction.review) {
      return res.status(409).json({ error: 'Ya has calificado esta compra.' });
    }

    const storeId = transaction.product?.storeId || null;

    const review = await prisma.$transaction(async (tx) => {
      const newReview = await tx.review.create({
        data: {
          rating: numericRating,
          comment: cleanComment,
          transactionId: transaction.id,
          reviewerId: userId,
          reviewedId: transaction.sellerId,
        },
      });

      const [userReviewsAgg, storeReviewsAgg] = await Promise.all([
        tx.review.aggregate({
          where: { reviewedId: transaction.sellerId },
          _avg: { rating: true },
          _count: { rating: true },
        }),
        storeId
          ? tx.review.aggregate({
              where: { transaction: { product: { storeId } } },
              _avg: { rating: true },
              _count: { rating: true },
            })
          : Promise.resolve(null),
      ]);

      const userAverage = Math.round((userReviewsAgg._avg.rating || 0) * 10) / 10;
      const userCount = userReviewsAgg._count.rating || 0;

      await Promise.all([
        tx.user.update({
          where: { id: transaction.sellerId },
          data: {
            ratingAverage: userAverage,
            totalReviews: userCount,
          },
        }),
        storeId && storeReviewsAgg
          ? tx.store.update({
              where: { id: storeId },
              data: {
                ratingAverage: Math.round((storeReviewsAgg._avg.rating || 0) * 10) / 10,
                totalReviews: storeReviewsAgg._count.rating || 0,
              },
            })
          : Promise.resolve(),
      ]);

      return newReview;
    });

    return res.status(201).json({ message: 'Reseña guardada con éxito', review });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ error: 'Ya has calificado esta compra.' });
    }
    console.error('Error al crear reseña:', error);
    return res.status(500).json({ error: 'Error interno al procesar la calificación.' });
  }
};