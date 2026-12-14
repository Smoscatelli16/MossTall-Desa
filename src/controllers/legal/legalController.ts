// src/controllers/legal/legalController.ts
import { Request, Response } from 'express';
import crypto from 'crypto';
import { WithdrawalRequestStatus } from '@prisma/client';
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

const extractClientIp = (req: Request): string | null => {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || null;
};

const generateTrackingCode = (): string => {
  const now = new Date();
  const ymd = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(
    now.getUTCDate()
  ).padStart(2, '0')}`;
  const randomSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `ARR-${ymd}-${randomSuffix}`;
};

export const submitWithdrawalRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderReference, email, reason } = req.body as {
      orderReference?: string;
      email?: string;
      reason?: string;
    };

    const cleanOrderRef =
      typeof orderReference === 'string' ? orderReference.trim().slice(0, 80) : '';
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : '';
    const cleanReason =
      typeof reason === 'string' && reason.trim().length > 0
        ? reason.trim().slice(0, 1000)
        : null;

    if (!cleanOrderRef || cleanOrderRef.length < 4) {
      res.status(400).json({
        error: 'Ingresá el número o código de referencia de tu orden (mínimo 4 caracteres).',
      });
      return;
    }

    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      res.status(400).json({ error: 'Ingresá un correo electrónico válido.' });
      return;
    }

    const trackingCode = generateTrackingCode();
    const clientIp = extractClientIp(req);

    const created = await prisma.withdrawalRequest.create({
      data: {
        trackingCode,
        orderReference: cleanOrderRef,
        email: cleanEmail,
        reason: cleanReason,
        status: WithdrawalRequestStatus.PENDING,
        ipAddress: clientIp,
      },
      select: {
        id: true,
        trackingCode: true,
        orderReference: true,
        status: true,
        createdAt: true,
      },
    });

    if (resend) {
      const safeOrder = escapeHtml(cleanOrderRef);
      const safeCode = escapeHtml(trackingCode);

      void resend.emails
        .send({
          from: 'Mission Vende Cumplimiento <no-reply@missionvende.com>',
          to: cleanEmail,
          subject: `Constancia de Botón de Arrepentimiento — Trámite ${trackingCode}`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #0f172a;">
              <h2 style="color: #1a237e;">Solicitud de Arrepentimiento Registrada</h2>
              <p>Conforme a la Resolución 424/2020 de Defensa del Consumidor, registramos tu solicitud de revocación de compra.</p>
              <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 12px; padding: 16px; margin: 16px 0;">
                <p style="margin: 0 0 6px 0;"><strong>Código de Trámite:</strong> ${safeCode}</p>
                <p style="margin: 0 0 6px 0;"><strong>Orden informada:</strong> ${safeOrder}</p>
                <p style="margin: 0;"><strong>Fecha y hora:</strong> ${created.createdAt.toLocaleString('es-AR')}</p>
              </div>
              <p style="font-size: 13px; color: #475569;">Nuestro equipo de cumplimiento verificará la operación dentro de las próximas 24 horas hábiles y te responderá a este correo.</p>
            </div>
          `,
        })
        .catch((err) => console.error('⚠️ Error enviando constancia de arrepentimiento:', err));
    }

    res.status(201).json({
      message:
        'Tu solicitud de arrepentimiento fue registrada. Guardá tu código de trámite como constancia legal.',
      trackingCode: created.trackingCode,
      createdAt: created.createdAt,
    });
  } catch (error) {
    console.error('❌ [LegalController]: Error en submitWithdrawalRequest:', error);
    res.status(500).json({ error: 'Error interno al registrar la solicitud de arrepentimiento.' });
  }
};

export const getWithdrawalRequests = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawStatus = String(req.query.status || 'OPEN').toUpperCase();

    const whereClause =
      rawStatus === 'CLOSED'
        ? {
            status: {
              in: [WithdrawalRequestStatus.RESOLVED, WithdrawalRequestStatus.REJECTED],
            },
          }
        : rawStatus === 'ALL'
          ? {}
          : {
              status: {
                in: [WithdrawalRequestStatus.PENDING, WithdrawalRequestStatus.IN_REVIEW],
              },
            };

    const requests = await prisma.withdrawalRequest.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      take: 80,
      select: {
        id: true,
        trackingCode: true,
        orderReference: true,
        email: true,
        reason: true,
        status: true,
        adminNotes: true,
        resolvedBy: true,
        resolvedAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    res.json({ data: requests, total: requests.length });
  } catch (error) {
    console.error('❌ [LegalController]: Error en getWithdrawalRequests:', error);
    res.status(500).json({ error: 'Error interno al consultar solicitudes de arrepentimiento.' });
  }
};

export const resolveWithdrawalRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { status, adminNotes } = req.body as {
      status?: 'IN_REVIEW' | 'RESOLVED' | 'REJECTED';
      adminNotes?: string;
    };
    const operatorId = req.userId;

    if (!operatorId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const allowedStatuses: WithdrawalRequestStatus[] = [
      WithdrawalRequestStatus.IN_REVIEW,
      WithdrawalRequestStatus.RESOLVED,
      WithdrawalRequestStatus.REJECTED,
    ];

    if (!status || !allowedStatuses.includes(status as WithdrawalRequestStatus)) {
      res.status(400).json({ error: 'Estado de resolución inválido.' });
      return;
    }

    const existing = await prisma.withdrawalRequest.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) {
      res.status(404).json({ error: 'Solicitud no encontrada.' });
      return;
    }

    const isFinal = status === 'RESOLVED' || status === 'REJECTED';
    const cleanNotes =
      typeof adminNotes === 'string' && adminNotes.trim().length > 0
        ? adminNotes.trim().slice(0, 1000)
        : null;

    const updated = await prisma.withdrawalRequest.update({
      where: { id },
      data: {
        status: status as WithdrawalRequestStatus,
        ...(cleanNotes !== null ? { adminNotes: cleanNotes } : {}),
        ...(isFinal ? { resolvedBy: operatorId, resolvedAt: new Date() } : {}),
      },
    });

    res.json({
      message: 'Solicitud de arrepentimiento actualizada.',
      request: updated,
    });
  } catch (error) {
    console.error('❌ [LegalController]: Error en resolveWithdrawalRequest:', error);
    res.status(500).json({ error: 'Error interno al actualizar la solicitud.' });
  }
};