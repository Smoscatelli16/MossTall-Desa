// src/controllers/auth/otpController.ts
import { Request, Response } from 'express';
import crypto from 'crypto';
import prisma from '../../lib/prisma';
import { sendOtpMessage } from '../../services/whatsappService';
import {
  buildPhoneLookupVariants,
  normalizeArgentineMobile,
} from '../../utils/phoneNormalizer';

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutos
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 segundos entre envíos al mismo número
const MAX_OTP_ATTEMPTS = 3;

const timingSafeCodeEqual = (expected: string, provided: string): boolean => {
  const bufA = Buffer.from(String(expected), 'utf8');
  const bufB = Buffer.from(String(provided), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

export const sendOtp = async (req: Request, res: Response) => {
  try {
    const canonicalPhone = normalizeArgentineMobile(req.body?.phone);

    if (!canonicalPhone) {
      return res.status(400).json({
        error: 'Ingresá un número de WhatsApp argentino válido (código de área + 10 dígitos).',
      });
    }

    const now = new Date();
    const phoneVariants = buildPhoneLookupVariants(canonicalPhone);

    // Purga silenciosa de registros expirados y chequeo paralelo de unicidad + cooldown
    const [existingUser, latestOtp] = await Promise.all([
      prisma.user.findFirst({
        where: { phone: { in: phoneVariants } },
        select: { id: true },
      }),
      prisma.otpVerification.findFirst({
        where: { phone: { in: phoneVariants } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, createdAt: true },
      }),
      prisma.otpVerification.deleteMany({
        where: { expiresAt: { lt: now } },
      }),
    ]);

    if (latestOtp) {
      const elapsedMs = now.getTime() - latestOtp.createdAt.getTime();
      if (elapsedMs < OTP_RESEND_COOLDOWN_MS) {
        const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsedMs) / 1000);
        return res.status(429).json({
          error: `Esperá ${waitSec} segundos antes de solicitar un nuevo código.`,
        });
      }
    }

    // Respuesta uniforme anti-enumeración si el teléfono ya tiene cuenta activa
    if (existingUser) {
      return res.status(200).json({
        message: 'Si el número es válido y está disponible, recibirás un código por WhatsApp.',
      });
    }

    await prisma.otpVerification.deleteMany({
      where: {
        phone: { in: phoneVariants },
        consumedAt: null,
      },
    });

    const code = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(now.getTime() + OTP_TTL_MS);

    await prisma.otpVerification.create({
      data: {
        phone: canonicalPhone,
        code,
        expiresAt,
      },
    });

    const isDevSimulationAllowed =
      process.env.NODE_ENV !== 'production' && process.env.DEV_MODE_SHOW_OTP === 'true';

    if (isDevSimulationAllowed) {
      return res.status(200).json({
        message: 'Código generado (Modo Simulación).',
        devOtp: code,
      });
    }

    await sendOtpMessage(canonicalPhone, code);

    return res.status(200).json({
      message: 'Si el número es válido y está disponible, recibirás un código por WhatsApp.',
    });
  } catch (error) {
    console.error('Error al generar OTP:', error);
    return res.status(500).json({ error: 'No se pudo enviar el código de verificación.' });
  }
};

export const verifyOtp = async (req: Request, res: Response) => {
  try {
    const canonicalPhone = normalizeArgentineMobile(req.body?.phone);
    const rawCode = typeof req.body?.code === 'string' || typeof req.body?.code === 'number'
      ? String(req.body.code).trim()
      : '';

    if (!canonicalPhone || !/^\d{6}$/.test(rawCode)) {
      return res.status(400).json({ error: 'Teléfono y código de 6 dígitos son obligatorios.' });
    }

    const phoneVariants = buildPhoneLookupVariants(canonicalPhone);
    const otpRecord = await prisma.otpVerification.findFirst({
      where: { phone: { in: phoneVariants } },
      orderBy: { createdAt: 'desc' },
    });

    if (!otpRecord) {
      return res.status(400).json({ error: 'Código inválido o expirado. Solicitá uno nuevo.' });
    }

    const now = new Date();

    if (otpRecord.consumedAt) {
      return res
        .status(400)
        .json({ error: 'Este código ya fue utilizado. Por favor, solicitá uno nuevo.' });
    }

    if (now > otpRecord.expiresAt) {
      await prisma.otpVerification.delete({ where: { id: otpRecord.id } }).catch(() => {});
      return res
        .status(400)
        .json({ error: 'El código ha expirado. Por favor, solicitá uno nuevo.' });
    }

    if (otpRecord.attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({
        error: 'Demasiados intentos fallidos. Por favor, solicitá un nuevo código.',
      });
    }

    const isMatch = timingSafeCodeEqual(otpRecord.code, rawCode);

    if (!isMatch) {
      const nextAttempts = otpRecord.attempts + 1;
      await prisma.otpVerification.update({
        where: { id: otpRecord.id },
        data: { attempts: nextAttempts },
      });
      return res.status(400).json({ error: 'Código incorrecto.' });
    }

    if (!otpRecord.verified) {
      await prisma.otpVerification.update({
        where: { id: otpRecord.id },
        data: { verified: true },
      });
    }

    return res.status(200).json({ message: 'Identidad verificada correctamente.' });
  } catch (error) {
    console.error('Error verificando OTP:', error);
    return res.status(500).json({ error: 'Ocurrió un error al verificar el código.' });
  }
};