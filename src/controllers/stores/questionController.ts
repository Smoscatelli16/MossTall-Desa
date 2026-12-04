// src/controllers/stores/questionController.ts
import { Response } from 'express';
import { Resend } from 'resend';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

const escapeHtml = (raw: string): string =>
  raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// 1. CREAR PREGUNTA (Soporta POST /products/:id/questions y POST /questions con productId en body)
export const createQuestion = async (req: AuthRequest, res: Response) => {
  try {
    const productId = String(req.params.id || req.body.productId || '').trim();
    const cleanContent = typeof req.body.content === 'string' ? req.body.content.trim() : '';
    const askerId = req.userId;

    if (!askerId) {
      return res.status(401).json({ error: 'Debes iniciar sesión para preguntar.' });
    }
    if (!productId) {
      return res.status(400).json({ error: 'Faltan datos.' });
    }
    if (cleanContent.length < 5) {
      return res.status(400).json({ error: 'La pregunta es muy corta.' });
    }

    const boundedContent = cleanContent.slice(0, 800);

    const product = await prisma.product.findUnique({
      where: { id: productId },
      select: {
        id: true,
        title: true,
        store: {
          select: {
            ownerId: true,
            owner: {
              select: {
                email: true,
              },
            },
          },
        },
      },
    });

    if (!product) {
      return res.status(404).json({ error: 'Producto no encontrado.' });
    }
    if (product.store.ownerId === askerId) {
      return res.status(400).json({ error: 'No puedes preguntarte a ti mismo.' });
    }

    const question = await prisma.question.create({
      data: {
        productId: product.id,
        askerId,
        content: boundedContent,
      },
      include: {
        asker: {
          select: {
            name: true,
          },
        },
      },
    });

    if (resend && product.store.owner.email) {
      const safeTitle = escapeHtml(product.title);
      const safeContent = escapeHtml(boundedContent);

      resend.emails
        .send({
          from: 'Mission Vende <onboarding@resend.dev>',
          to: product.store.owner.email,
          subject: `💬 Nueva pregunta en: ${product.title.slice(0, 80)}`,
          html: `<p>Te preguntaron sobre <strong>${safeTitle}</strong>:</p><blockquote>"${safeContent}"</blockquote>`,
        })
        .catch(console.error);
    }

    return res.status(201).json(question);
  } catch (error) {
    console.error('Error creando pregunta:', error);
    return res.status(500).json({ error: 'Error al enviar la pregunta.' });
  }
};

// Alias para compatibilidad con productRoutes.ts
export const askQuestion = createQuestion;

// 2. RESPONDER PREGUNTA
export const answerQuestion = async (req: AuthRequest, res: Response) => {
  try {
    const questionId = String(req.params.id || '').trim();
    const cleanAnswer = typeof req.body.answer === 'string' ? req.body.answer.trim() : '';
    const userId = req.userId;

    if (!userId) {
      return res.status(401).json({ error: 'No autorizado.' });
    }
    if (cleanAnswer.length < 2) {
      return res.status(400).json({ error: 'La respuesta es inválida.' });
    }

    const boundedAnswer = cleanAnswer.slice(0, 1200);

    const question = await prisma.question.findUnique({
      where: { id: questionId },
      select: {
        id: true,
        answer: true,
        asker: {
          select: {
            email: true,
          },
        },
        product: {
          select: {
            title: true,
            store: {
              select: {
                ownerId: true,
              },
            },
          },
        },
      },
    });

    if (!question) {
      return res.status(404).json({ error: 'Pregunta no encontrada.' });
    }
    if (question.product.store.ownerId !== userId) {
      return res.status(403).json({ error: 'Solo el dueño de la tienda puede responder.' });
    }
    if (question.answer) {
      return res.status(400).json({ error: 'Esta pregunta ya fue respondida.' });
    }

    const updatedQuestion = await prisma.question.update({
      where: { id: question.id },
      data: {
        answer: boundedAnswer,
        answeredAt: new Date(),
        isReadByAsker: false,
      },
    });

    if (resend && question.asker.email) {
      const safeTitle = escapeHtml(question.product.title);
      const safeAnswer = escapeHtml(boundedAnswer);

      resend.emails
        .send({
          from: 'Mission Vende <onboarding@resend.dev>',
          to: question.asker.email,
          subject: `✅ Te respondieron sobre: ${question.product.title.slice(0, 80)}`,
          html: `<p>Te respondieron sobre <strong>${safeTitle}</strong>:</p><p>Respuesta: <strong>${safeAnswer}</strong></p>`,
        })
        .catch(console.error);
    }

    return res.json(updatedQuestion);
  } catch (error) {
    console.error('Error respondiendo pregunta:', error);
    return res.status(500).json({ error: 'Error al enviar la respuesta.' });
  }
};

// 3. ELIMINAR PREGUNTA
export const deleteQuestion = async (req: AuthRequest, res: Response) => {
  try {
    const questionId = String(req.params.id || '').trim();
    const userId = req.userId;

    const question = await prisma.question.findUnique({
      where: { id: questionId },
      select: {
        id: true,
        askerId: true,
        product: {
          select: {
            store: {
              select: {
                ownerId: true,
              },
            },
          },
        },
      },
    });

    if (!question) {
      return res.status(404).json({ error: 'No encontrada.' });
    }

    const isAsker = question.askerId === userId;
    const isOwner = question.product.store.ownerId === userId;

    if (!isAsker && !isOwner) {
      return res.status(403).json({ error: 'Sin permiso.' });
    }

    await prisma.question.delete({ where: { id: question.id } });
    return res.json({ message: 'Eliminada.' });
  } catch (error) {
    console.error('Error eliminando pregunta:', error);
    return res.status(500).json({ error: 'Error al eliminar.' });
  }
};

// 4. ELIMINAR RESPUESTA
export const deleteAnswer = async (req: AuthRequest, res: Response) => {
  try {
    const questionId = String(req.params.id || '').trim();
    const userId = req.userId;

    const question = await prisma.question.findUnique({
      where: { id: questionId },
      select: {
        id: true,
        product: {
          select: {
            store: {
              select: {
                ownerId: true,
              },
            },
          },
        },
      },
    });

    if (!question) {
      return res.status(404).json({ error: 'No encontrada.' });
    }
    if (question.product.store.ownerId !== userId) {
      return res.status(403).json({ error: 'Sin permiso.' });
    }

    await prisma.question.update({
      where: { id: question.id },
      data: { answer: null, answeredAt: null },
    });
    return res.json({ message: 'Respuesta eliminada.' });
  } catch (error) {
    console.error('Error eliminando respuesta:', error);
    return res.status(500).json({ error: 'Error al eliminar respuesta.' });
  }
};

// 5. MARCAR COMO LEÍDA (POR EL PREGUNTADOR)
export const markQuestionAsRead = async (req: AuthRequest, res: Response) => {
  try {
    const questionId = String(req.params.id || '').trim();
    const userId = req.userId;

    const question = await prisma.question.findUnique({
      where: { id: questionId },
      select: { id: true, askerId: true },
    });
    if (!question) {
      return res.status(404).json({ error: 'No encontrada' });
    }
    if (question.askerId !== userId) {
      return res.status(403).json({ error: 'Sin permiso' });
    }

    await prisma.question.update({
      where: { id: question.id },
      data: { isReadByAsker: true },
    });
    return res.json({ message: 'Marcada como leída' });
  } catch (error) {
    console.error('Error marcando pregunta como leída:', error);
    return res.status(500).json({ error: 'Error al marcar como leído' });
  }
};