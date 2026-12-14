// src/controllers/auth/authController.ts
import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import {
  buildPhoneLookupVariants,
  normalizeArgentineMobile,
} from '../../utils/phoneNormalizer';

const RAW_JWT_SECRET = process.env.JWT_SECRET;
if (!RAW_JWT_SECRET || RAW_JWT_SECRET.trim().length < 16) {
  throw new Error(
    'FATAL: JWT_SECRET no está definido o es demasiado corto. Abortando arranque por seguridad.'
  );
}
const JWT_SECRET: string = RAW_JWT_SECRET;

const ACCESS_TOKEN_TTL = '30m';
const REFRESH_TOKEN_DAYS = 60;
const FRONTEND_URL = (
  process.env.FRONTEND_URL ||
  process.env.NEXT_PUBLIC_APP_URL ||
  'https://mosstall-frontend.vercel.app'
).replace(/\/$/, '');

const escapeHtml = (raw: string): string =>
  raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const hashToken = (rawToken: string): string =>
  crypto.createHash('sha256').update(rawToken).digest('hex');

const timingSafeCodeEqual = (expected: string, provided: string): boolean => {
  const bufA = Buffer.from(String(expected), 'utf8');
  const bufB = Buffer.from(String(provided), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const extractClientIp = (req: Request): string | null => {
  const ipHeader = req.headers['x-forwarded-for'];
  if (typeof ipHeader === 'string' && ipHeader.trim()) {
    return ipHeader.split(',')[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || null;
};

const purgeStaleRefreshTokensAsync = (): void => {
  const now = new Date();
  const revokedCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  void prisma.refreshToken
    .deleteMany({
      where: {
        OR: [{ expiresAt: { lt: now } }, { revokedAt: { lt: revokedCutoff } }],
      },
    })
    .catch(() => {});
};

const computeIsProfileComplete = async (user: {
  id: string;
  phone: string | null;
  dni: string | null;
}): Promise<boolean> => {
  if (!user.phone || !user.dni) return false;
  const addressCount = await prisma.address.count({ where: { userId: user.id } });
  return addressCount > 0;
};

const issueSessionTokens = async (
  user: {
    id: string;
    email: string;
    name: string | null;
    role: string;
    isEmailVerified: boolean;
    avatarUrl: string | null;
    phone: string | null;
    dni: string | null;
  },
  req: Request
) => {
  const isProfileComplete = await computeIsProfileComplete(user);

  const accessToken = jwt.sign(
    {
      userId: user.id,
      email: user.email,
      role: user.role,
      isEmailVerified: user.isEmailVerified,
      isProfileComplete,
    },
    JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_TTL }
  );

  const rawRefreshToken = crypto.randomBytes(48).toString('hex');
  const tokenHash = hashToken(rawRefreshToken);
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);

  await prisma.refreshToken.create({
    data: {
      tokenHash,
      userId: user.id,
      expiresAt,
      ipAddress: extractClientIp(req),
      userAgent: req.headers['user-agent']?.slice(0, 255) || null,
    },
  });

  purgeStaleRefreshTokensAsync();

  return {
    token: accessToken,
    refreshToken: rawRefreshToken,
    isProfileComplete,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      isEmailVerified: user.isEmailVerified,
      avatarUrl: user.avatarUrl,
      isProfileComplete,
    },
  };
};

const sendVerificationEmailAsync = (email: string, name: string | null, activationToken: string) => {
  if (!process.env.RESEND_API_KEY) return;

  const verifyLink = `${FRONTEND_URL}/auth/verify-email?token=${encodeURIComponent(
    activationToken
  )}`;
  const safeName = name ? escapeHtml(name) : null;

  void fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'Mission Vende <no-reply@missionvende.com>',
      to: email,
      subject: 'Confirmá tu correo en Mission Vende',
      html: `
        <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto; color: #0f172a;">
          <h2 style="color: #1a237e;">¡Bienvenido a Mission Vende${safeName ? `, ${safeName}` : ''}!</h2>
          <p>Ya podés explorar la plataforma. Para habilitar publicaciones y cobros protegidos, confirmá tu dirección de correo electrónico haciendo clic en el botón:</p>
          <a href="${verifyLink}" style="padding: 12px 24px; background-color: #1a237e; color: #ffffff; text-decoration: none; border-radius: 10px; display: inline-block; font-weight: bold; margin: 16px 0;">
            Confirmar mi correo
          </a>
          <p style="font-size: 12px; color: #64748b;">Si no creaste esta cuenta, podés ignorar este mensaje.</p>
        </div>
      `,
    }),
  }).catch((mailError) => {
    console.error('Error despachando correo con Resend:', mailError);
  });
};

// --- 1. REGISTRO ÁGIL CON VERIFICACIÓN OBLIGATORIA DE OTP DE UN SOLO USO (TASK 65.1) ---
export const register = async (req: Request, res: Response) => {
  try {
    const { email, name, password, phone, otp, termsAccepted, turnstileToken, birthDate } = req.body;

    if (!email || !name || !password || !phone) {
      return res.status(400).json({ error: 'Faltan datos obligatorios.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    if (normalizedEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ error: 'Ingresá un correo electrónico válido.' });
    }

    const cleanName = String(name).trim();
    if (cleanName.length < 2 || cleanName.length > 100) {
      return res.status(400).json({ error: 'El nombre debe tener entre 2 y 100 caracteres.' });
    }

    if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
      return res
        .status(400)
        .json({ error: 'La contraseña debe tener entre 8 y 72 caracteres.' });
    }

    const canonicalPhone = normalizeArgentineMobile(phone);
    if (!canonicalPhone) {
      return res.status(400).json({
        error: 'Ingresá un número de WhatsApp argentino válido (código de área + 10 dígitos).',
      });
    }

    if (!birthDate) {
      return res.status(400).json({ error: 'La fecha de nacimiento es obligatoria.' });
    }

    const birthDateObj = new Date(birthDate);
    if (Number.isNaN(birthDateObj.getTime())) {
      return res.status(400).json({ error: 'La fecha de nacimiento no es válida.' });
    }

    const today = new Date();
    let age = today.getFullYear() - birthDateObj.getFullYear();
    const monthDiff = today.getMonth() - birthDateObj.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDateObj.getDate())) {
      age--;
    }

    if (age < 18) {
      return res
        .status(400)
        .json({ error: 'Debes ser mayor de 18 años para operar en Mission Vende.' });
    }

    if (!termsAccepted) {
      return res
        .status(400)
        .json({ error: 'Debes aceptar los Términos de Fideicomiso para operar.' });
    }

    // Validación Anti-Bot (Cloudflare Turnstile)
    if (!turnstileToken || typeof turnstileToken !== 'string') {
      return res.status(400).json({ error: 'Falló la validación de seguridad (Anti-Bot).' });
    }

    if (process.env.TURNSTILE_SECRET_KEY) {
      const formData = new URLSearchParams();
      formData.append('secret', process.env.TURNSTILE_SECRET_KEY);
      formData.append('response', turnstileToken);

      const cfResponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        body: formData,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      const cfData = await cfResponse.json();

      if (!cfData.success) {
        return res
          .status(400)
          .json({ error: 'Verificación de seguridad fallida. Sesión detectada como bot.' });
      }
    }

    // Validación obligatoria de OTP verificado y no consumido en base de datos
    const cleanOtp = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';
    if (!/^\d{6}$/.test(cleanOtp)) {
      return res
        .status(400)
        .json({ error: 'Debés verificar tu número de WhatsApp con el código de 6 dígitos.' });
    }

    const now = new Date();
    const phoneVariants = buildPhoneLookupVariants(canonicalPhone);

    const [verifiedOtpRecord, existingAccount] = await Promise.all([
      prisma.otpVerification.findFirst({
        where: {
          phone: { in: phoneVariants },
          verified: true,
          consumedAt: null,
          expiresAt: { gt: now },
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.user.findFirst({
        where: {
          OR: [{ email: normalizedEmail }, { phone: { in: phoneVariants } }],
        },
        select: { id: true },
      }),
    ]);

    if (!verifiedOtpRecord || !timingSafeCodeEqual(verifiedOtpRecord.code, cleanOtp)) {
      return res.status(400).json({
        error: 'El código de verificación de WhatsApp es inválido, expiró o ya fue utilizado.',
      });
    }

    // Mensaje unificado para prevenir enumeración de emails o teléfonos registrados
    if (existingAccount) {
      return res.status(409).json({
        error:
          'No se pudo completar el registro con los datos ingresados. Si ya tenés cuenta, iniciá sesión.',
      });
    }

    const salt = await bcrypt.genSalt(12);
    const hashedPassword = await bcrypt.hash(password, salt);
    const activationToken = crypto.randomUUID();
    const clientIp = extractClientIp(req);

    const newUser = await prisma.$transaction(async (tx) => {
      const otpConsume = await tx.otpVerification.updateMany({
        where: {
          id: verifiedOtpRecord.id,
          consumedAt: null,
          verified: true,
        },
        data: {
          consumedAt: now,
        },
      });

      if (otpConsume.count === 0) {
        throw new Error('OTP_ALREADY_CONSUMED');
      }

      return tx.user.create({
        data: {
          email: normalizedEmail,
          name: cleanName,
          password: hashedPassword,
          phone: canonicalPhone,
          birthDate: birthDateObj,
          termsAccepted: true,
          termsAcceptedAt: now,
          acceptedTermsAt: now,
          termsVersion: '1.0',
          registrationIp: clientIp,
          isEmailVerified: false,
          activationToken,
        },
      });
    });

    sendVerificationEmailAsync(newUser.email, newUser.name, activationToken);

    const session = await issueSessionTokens(newUser, req);

    return res.status(201).json({
      ...session,
      message: '¡Cuenta creada! Ya podés explorar Mission Vende. Revisá tu correo para confirmarlo.',
    });
  } catch (error: any) {
    if (error?.message === 'OTP_ALREADY_CONSUMED') {
      return res
        .status(400)
        .json({ error: 'Este código de verificación ya fue utilizado. Solicitá uno nuevo.' });
    }
    if (error?.code === 'P2002') {
      return res.status(409).json({
        error:
          'No se pudo completar el registro con los datos ingresados. Si ya tenés cuenta, iniciá sesión.',
      });
    }
    console.error('Error en el registro:', error);
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
};

// --- 2. LOGIN CON MENSAJE UNIFICADO ANTI-ENUMERACIÓN ---
export const login = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email y contraseña son obligatorios.' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (!user || !user.password) {
      return res.status(401).json({ error: 'Credenciales inválidas.' });
    }

    const passwordMatch = await bcrypt.compare(password, user.password);
    if (!passwordMatch) {
      return res.status(401).json({ error: 'Credenciales inválidas.' });
    }

    const session = await issueSessionTokens(user, req);
    return res.status(200).json(session);
  } catch (error) {
    console.error('Error en el login:', error);
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
};

// --- 3. RENOVACIÓN SILENCIOSA DE SESIÓN CON ROTACIÓN ---
export const refreshSession = async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body as { refreshToken?: string };

    if (!refreshToken || typeof refreshToken !== 'string') {
      return res.status(401).json({ code: 'REFRESH_REQUIRED', error: 'Refresh token requerido.' });
    }

    const tokenHash = hashToken(refreshToken.trim());
    const storedToken = await prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!storedToken) {
      return res.status(401).json({ code: 'REFRESH_INVALID', error: 'Sesión inválida.' });
    }

    if (storedToken.revokedAt) {
      await prisma.refreshToken.updateMany({
        where: { userId: storedToken.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return res
        .status(401)
        .json({ code: 'REFRESH_REVOKED', error: 'Sesión revocada. Iniciá sesión nuevamente.' });
    }

    if (storedToken.expiresAt <= new Date()) {
      await prisma.refreshToken.update({
        where: { id: storedToken.id },
        data: { revokedAt: new Date() },
      });
      return res
        .status(401)
        .json({ code: 'REFRESH_EXPIRED', error: 'La sesión caducó. Iniciá sesión nuevamente.' });
    }

    const newRawRefresh = crypto.randomBytes(48).toString('hex');
    const newHash = hashToken(newRawRefresh);
    const nextExpiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);

    await prisma.$transaction([
      prisma.refreshToken.update({
        where: { id: storedToken.id },
        data: {
          revokedAt: new Date(),
          replacedByTokenHash: newHash,
        },
      }),
      prisma.refreshToken.create({
        data: {
          tokenHash: newHash,
          userId: storedToken.userId,
          expiresAt: nextExpiresAt,
          ipAddress: extractClientIp(req),
          userAgent: req.headers['user-agent']?.slice(0, 255) || null,
        },
      }),
    ]);

    const isProfileComplete = await computeIsProfileComplete(storedToken.user);

    const accessToken = jwt.sign(
      {
        userId: storedToken.user.id,
        email: storedToken.user.email,
        role: storedToken.user.role,
        isEmailVerified: storedToken.user.isEmailVerified,
        isProfileComplete,
      },
      JWT_SECRET,
      { expiresIn: ACCESS_TOKEN_TTL }
    );

    return res.status(200).json({
      token: accessToken,
      refreshToken: newRawRefresh,
      isProfileComplete,
      user: {
        id: storedToken.user.id,
        email: storedToken.user.email,
        name: storedToken.user.name,
        role: storedToken.user.role,
        isEmailVerified: storedToken.user.isEmailVerified,
        avatarUrl: storedToken.user.avatarUrl,
        isProfileComplete,
      },
    });
  } catch (error) {
    console.error('Error en refreshSession:', error);
    return res.status(500).json({ error: 'Error interno renovando sesión.' });
  }
};

// --- 4. CIERRE DE SESIÓN Y REVOCACIÓN EXPLÍCITA ---
export const logout = async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body as { refreshToken?: string };
    if (refreshToken && typeof refreshToken === 'string') {
      const tokenHash = hashToken(refreshToken.trim());
      await prisma.refreshToken
        .updateMany({
          where: { tokenHash, revokedAt: null },
          data: { revokedAt: new Date() },
        })
        .catch(() => {});
    }
    return res.status(200).json({ message: 'Sesión cerrada correctamente.' });
  } catch (error) {
    console.error('Error en logout:', error);
    return res.status(200).json({ message: 'Sesión cerrada.' });
  }
};

// --- 5. INTERCAMBIO GOOGLE OAUTH CON TIMEOUT ---
export const googleOAuthSync = async (req: Request, res: Response) => {
  try {
    const { supabaseAccessToken } = req.body as { supabaseAccessToken?: string };

    if (!supabaseAccessToken || typeof supabaseAccessToken !== 'string') {
      return res
        .status(400)
        .json({ error: 'Token de autenticación de Google/Supabase requerido.' });
    }

    const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseKey) {
      return res
        .status(500)
        .json({ error: 'Configuración de Supabase incompleta en el servidor.' });
    }

    const sbUserRes = await fetch(`${supabaseUrl.replace(/\/$/, '')}/auth/v1/user`, {
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: `Bearer ${supabaseAccessToken}`,
        apikey: supabaseKey,
      },
    });

    if (!sbUserRes.ok) {
      return res
        .status(401)
        .json({ error: 'No se pudo verificar la sesión de Google con Supabase.' });
    }

    const sbUser = await sbUserRes.json();
    const email = sbUser?.email ? String(sbUser.email).trim().toLowerCase() : null;

    if (!email) {
      return res.status(400).json({ error: 'La cuenta de Google no devolvió un correo válido.' });
    }

    const fullName =
      sbUser?.user_metadata?.full_name ||
      sbUser?.user_metadata?.name ||
      email.split('@')[0];

    const googleAvatarRaw =
      sbUser?.user_metadata?.avatar_url || sbUser?.user_metadata?.picture || null;
    const googleAvatar =
      typeof googleAvatarRaw === 'string' && /^https?:\/\/.+/i.test(googleAvatarRaw.trim())
        ? googleAvatarRaw.trim()
        : null;

    let user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
      const now = new Date();
      user = await prisma.user.create({
        data: {
          email,
          name: String(fullName).trim().slice(0, 100),
          avatarUrl: googleAvatar,
          password: null,
          isEmailVerified: true,
          termsAccepted: true,
          termsAcceptedAt: now,
          acceptedTermsAt: now,
          termsVersion: '1.0',
          registrationIp: extractClientIp(req),
        },
      });
    } else {
      const updates: { isEmailVerified?: boolean; avatarUrl?: string } = {};
      if (!user.isEmailVerified) updates.isEmailVerified = true;
      if (!user.avatarUrl && googleAvatar) updates.avatarUrl = googleAvatar;

      if (Object.keys(updates).length > 0) {
        user = await prisma.user.update({
          where: { id: user.id },
          data: updates,
        });
      }
    }

    const session = await issueSessionTokens(user, req);
    return res.status(200).json(session);
  } catch (error) {
    console.error('Error en googleOAuthSync:', error);
    return res.status(500).json({ error: 'Error interno sincronizando cuenta de Google.' });
  }
};

// --- 6. VERIFICACIÓN DE EMAIL Y REENVÍO ---
export const verifyEmail = async (req: Request, res: Response) => {
  try {
    const token = String(req.query.token || req.body?.token || '').trim();
    if (!token || token.length > 128) {
      return res.status(400).json({ error: 'Token de activación faltante o inválido.' });
    }

    const user = await prisma.user.findFirst({
      where: { activationToken: token },
      select: { id: true },
    });

    if (!user) {
      return res
        .status(400)
        .json({ error: 'El enlace de verificación es inválido o ya fue usado.' });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        isEmailVerified: true,
        activationToken: null,
      },
    });

    return res.status(200).json({ message: '¡Correo confirmado con éxito!' });
  } catch (error) {
    console.error('Error verificando email:', error);
    return res.status(500).json({ error: 'Error interno al verificar correo.' });
  }
};

export const resendVerificationEmail = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(401).json({ error: 'No autorizado.' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true, isEmailVerified: true, activationToken: true },
    });
    if (!user) {
      return res.status(404).json({ error: 'Usuario no encontrado.' });
    }

    if (user.isEmailVerified) {
      return res
        .status(200)
        .json({ alreadyVerified: true, message: 'Tu correo ya está confirmado.' });
    }

    const nextToken = user.activationToken || crypto.randomUUID();
    if (!user.activationToken) {
      await prisma.user.update({
        where: { id: user.id },
        data: { activationToken: nextToken },
      });
    }

    sendVerificationEmailAsync(user.email, user.name, nextToken);

    return res.status(200).json({
      message: `Enviamos un nuevo correo de confirmación a ${user.email}.`,
    });
  } catch (error) {
    console.error('Error reenviando correo de verificación:', error);
    return res.status(500).json({ error: 'Error interno al reenviar el correo.' });
  }
};