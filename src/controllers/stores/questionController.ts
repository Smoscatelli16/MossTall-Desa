// src/controllers/stores/questionController.ts
import { Response } from 'express';
import { Resend } from 'resend';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { notifyUser } from '../../services/notificationService';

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

const CLASSIFIED_CATEGORY_KEYWORDS = [
  'vehiculo',
  'inmueble',
  'clasificado',
  'automotor',
  'propiedad',
  'alquiler',
  'terreno',
];

const normalizeToken = (val?: string | null): string =>
  String(val || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

const isClassifiedProduct = (product: {
  currency?: string | null;
  category?: {
    name?: string | null;
    slug?: string | null;
    parent?: {
      name?: string | null;
      slug?: string | null;
      parent?: { name?: string | null; slug?: string | null } | null;
    } | null;
  } | null;
}): boolean => {
  if (product.currency === 'USD') return true;
  const hierarchyText = normalizeToken(
    [
      product.category?.name,
      product.category?.slug,
      product.category?.parent?.name,
      product.category?.parent?.slug,
      product.category?.parent?.parent?.name,
      product.category?.parent?.parent?.slug,
    ].join(' ')
  );
  return CLASSIFIED_CATEGORY_KEYWORDS.some((kw) => hierarchyText.includes(kw));
};

const detectExternalContactAttempt = (text: string): string | null => {
  const normalized = normalizeToken(text);

  if (
    /\b(whatsapp|whatsap|wasap|wsp|telegram|instagram|insta|facebook|face|tiktok|mercado\s*libre)\b/i.test(
      normalized
    )
  ) {
    return 'Por seguridad, no se permite mencionar redes sociales ni mensajería externa en preguntas de artículos con Compra Protegida.';
  }

  if (
    /(https?:\/\/|www\.|wa\.me\/|t\.me\/|instagram\.com|facebook\.com|\b[a-z0-9-]+\.(com|com\.ar|net|org|ar|io|me|ly)\b)/i.test(
      text
    )
  ) {
    return 'Por seguridad, no se permiten enlaces o sitios externos en la sección de preguntas.';
  }

  if (/(^|\s)@[a-z0-9._]{3,}/i.test(text)) {
    return 'Por seguridad, no se permiten usuarios o arrobas de contacto externo en las preguntas.';
  }

  const digitGroups = text.match(/(?:\+?\d[\s().-]*){8,}/g);
  if (digitGroups) {
    for (const candidate of digitGroups) {
      const onlyDigits = candidate.replace(/\D/g, '');
      if (onlyDigits.length >= 8) {
        return 'Por seguridad de ambas partes, no se permite publicar números de teléfono en productos protegidos por Fideicomiso.';
      }
    }
  }

  return null;
};

const CATEGORY_HIERARCHY_SELECT = {
  select: {
    name: true,
    slug: true,
    parent: {
      select: {
        name: true,
        slug: true,
        parent: {
          select: {
            name: true,
            slug: true,
          },
        },
      },
    },
  },
} as const;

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
        currency: true,
        category: CATEGORY_HIERARCHY_SELECT,
        store: {
          select: {
            ownerId: true,
            isMerchantVerified: true,
            owner: {
              select: {
                email: true,
              },
            },
          },
        },
      },
    });

    if (!product || !product.store.isMerchantVerified) {
      return res.status(404).json({ error: 'Producto no encontrado.' });
    }
    if (product.store.ownerId === askerId) {
      return res.status(400).json({ error: 'No puedes preguntarte a ti mismo.' });
    }

    if (!isClassifiedProduct(product)) {
      const blockedReason = detectExternalContactAttempt(boundedContent);
      if (blockedReason) {
        return res.status(400).json({
          code: 'EXTERNAL_CONTACT_BLOCKED',
          error: blockedReason,
        });
      }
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

    notifyUser({
      userId: product.store.ownerId,
      type: 'QUESTION_RECEIVED',
      title: `Nueva pregunta en ${product.title.slice(0, 60)}`,
      body: boundedContent.slice(0, 140),
      link: `/product/${product.id}`,
    });

    if (resend && product.store.owner.email) {
      const safeTitle = escapeHtml(product.title);
      const safeContent = escapeHtml(boundedContent);

      resend.emails
        .send({
          from: process.env.RESEND_FROM_EMAIL || 'Mission Vende <onboarding@resend.dev>',
          to: product.store.owner.email,
          subject: 'Nueva pregunta en: ' + product.title.slice(0, 80),
          html:
            '<p>Te preguntaron sobre <strong>' +
            safeTitle +
            '</strong>:</p><blockquote>' +
            safeContent +
            '</blockquote>',
        })
        .catch(console.error);
    }

    return res.status(201).json(question);
  } catch (error) {
    console.error('Error creando pregunta:', error);
    return res.status(500).json({ error: 'Error al enviar la pregunta.' });
  }
};

export const askQuestion = createQuestion;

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
        askerId: true,
        productId: true,
        answer: true,
        asker: {
          select: {
            email: true,
          },
        },
        product: {
          select: {
            title: true,
            currency: true,
            category: CATEGORY_HIERARCHY_SELECT,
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

    if (!isClassifiedProduct(question.product)) {
      const blockedReason = detectExternalContactAttempt(boundedAnswer);
      if (blockedReason) {
        return res.status(400).json({
          code: 'EXTERNAL_CONTACT_BLOCKED',
          error: blockedReason,
        });
      }
    }

    const updatedQuestion = await prisma.question.update({
      where: { id: question.id },
      data: {
        answer: boundedAnswer,
        answeredAt: new Date(),
        isReadByAsker: false,
      },
    });

    notifyUser({
      userId: question.askerId,
      type: 'QUESTION_ANSWERED',
      title: `Te respondieron sobre ${question.product.title.slice(0, 60)}`,
      body: boundedAnswer.slice(0, 140),
      link: `/product/${question.productId}`,
    });

    if (resend && question.asker.email) {
      const safeTitle = escapeHtml(question.product.title);
      const safeAnswer = escapeHtml(boundedAnswer);

      resend.emails
        .send({
          from: process.env.RESEND_FROM_EMAIL || 'Mission Vende <onboarding@resend.dev>',
          to: question.asker.email,
          subject: 'Te respondieron sobre: ' + question.product.title.slice(0, 80),
          html:
            '<p>Te respondieron sobre <strong>' +
            safeTitle +
            '</strong>:</p><p>Respuesta: <strong>' +
            safeAnswer +
            '</strong></p>',
        })
        .catch(console.error);
    }

    return res.json(updatedQuestion);
  } catch (error) {
    console.error('Error respondiendo pregunta:', error);
    return res.status(500).json({ error: 'Error al enviar la respuesta.' });
  }
};

export const deleteQuestion = async (req: AuthRequest, res: Response) => {
  try {
    const questionId = String(req.params.id || '').trim();
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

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

export const deleteAnswer = async (req: AuthRequest, res: Response) => {
  try {
    const questionId = String(req.params.id || '').trim();
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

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

export const markQuestionAsRead = async (req: AuthRequest, res: Response) => {
  try {
    const questionId = String(req.params.id || '').trim();
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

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