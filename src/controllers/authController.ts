// src/controllers/authController.ts
import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import prisma from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

const JWT_SECRET = process.env.JWT_SECRET || 'secret-fallback';
const ACCESS_TOKEN_TTL = '30m';
const REFRESH_TOKEN_DAYS = 60;
const FRONTEND_URL =
  process.env.FRONTEND_URL ||
  process.env.NEXT_PUBLIC_APP_URL ||
  'https://mosstall-frontend.vercel.app';

const hashToken = (rawToken: string): string =>
  crypto.createHash('sha256').update(rawToken).digest('hex');

const extractClientIp = (req: Request): string | null => {
  const ipHeader = req.headers['x-forwarded-for'];
  if (typeof ipHeader === 'string') return ipHeader.split(',')[0].trim();
  return req.socket.remoteAddress || null;
};

// BRIEF #061B (Task 61B.1): Calcula si el usuario ya completó teléfono, DNI y al menos una dirección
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

  const verifyLink = `${FRONTEND_URL.replace(/\/$/, '')}/auth/verify-email?token=${encodeURIComponent(
    activationToken
  )}`;

  void fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'Mission Vende <onboarding@missionvende.com>',
      to: email,
      subject: 'Confirmá tu correo en Mission Vende',
      html: `
        <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto; color: #0f172a;">
          <h2 style="color: #1a237e;">¡Bienvenido a Mission Vende${name ? `, ${name}` : ''}!</h2>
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

// --- 1. REGISTRO ÁGIL (TASK 61A.3) ---
export const register = async (req: Request, res: Response) => {
  try {
    const { email, name, password, phone, otp, termsAccepted, turnstileToken, birthDate } = req.body;

    if (!email || !name || !password || !phone) {
      return res.status(400).json({ error: 'Faltan datos obligatorios.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();

    if (!birthDate) {
      return res.status(400).json({ error: 'La fecha de nacimiento es obligatoria.' });
    }

    // TASK 52.3: Validación estricta de mayoría de edad (+18)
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

    // TASK 49.4: Validación Anti-Bot (Cloudflare Turnstile)
    if (!turnstileToken) {
      return res.status(400).json({ error: 'Falló la validación de seguridad (Anti-Bot).' });
    }

    if (process.env.TURNSTILE_SECRET_KEY) {
      const formData = new URLSearchParams();
      formData.append('secret', process.env.TURNSTILE_SECRET_KEY);
      formData.append('response', turnstileToken);

      const cfResponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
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

    if (otp && String(otp).length !== 6) {
      return res.status(400).json({ error: 'Código OTP inválido.' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);
    const activationToken = crypto.randomUUID();

    const newUser = await prisma.user.create({
      data: {
        email: normalizedEmail,
        name: String(name).trim(),
        password: hashedPassword,
        phone: String(phone).trim(),
        birthDate: birthDateObj,
        termsAccepted: true,
        termsAcceptedAt: new Date(),
        acceptedTermsAt: new Date(),
        termsVersion: '1.0',
        registrationIp: extractClientIp(req),
        isEmailVerified: false,
        activationToken,
      },
    });

    sendVerificationEmailAsync(newUser.email, newUser.name, activationToken);

    const session = await issueSessionTokens(newUser, req);

    return res.status(201).json({
      ...session,
      message: '¡Cuenta creada! Ya podés explorar Mission Vende. Revisá tu correo para confirmarlo.',
    });
  } catch (error: any) {
    if (error.code === 'P2002') {
      if (error.meta?.target?.includes('email')) {
        return res.status(409).json({ error: 'El email ya está en uso.' });
      }
      if (error.meta?.target?.includes('phone')) {
        return res
          .status(409)
          .json({ error: 'Este número de teléfono ya está asociado a otra cuenta.' });
      }
      return res.status(409).json({ error: 'Un dato único ya está en uso.' });
    }
    console.error('Error en el registro:', error);
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
};

// --- 2. LOGIN CON EMISIÓN DE ACCESS + REFRESH TOKEN + isProfileComplete ---
export const login = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email y contraseña son obligatorios.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (!user) {
      return res.status(401).json({ error: 'Credenciales inválidas.' });
    }

    if (!user.password) {
      return res.status(401).json({
        error: 'Esta cuenta está vinculada a Google. Por favor, iniciá sesión con Google.',
      });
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

// --- 3. RENOVACIÓN SILENCIOSA DE SESIÓN CON ROTACIÓN (TASK 61A.2) ---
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

// --- 5. INTERCAMBIO GOOGLE OAUTH + SYNC DE AVATAR DE GMAIL + isProfileComplete (TASKS 61A.1 / 61B.1 / 61B.2) ---
export const googleOAuthSync = async (req: Request, res: Response) => {
  try {
    const { supabaseAccessToken } = req.body as { supabaseAccessToken?: string };

    if (!supabaseAccessToken) {
      return res.status(400).json({ error: 'Token de autenticación de Google/Supabase requerido.' });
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
      typeof googleAvatarRaw === 'string' && googleAvatarRaw.trim().startsWith('http')
        ? googleAvatarRaw.trim()
        : null;

    let user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
      user = await prisma.user.create({
        data: {
          email,
          name: String(fullName).trim(),
          avatarUrl: googleAvatar,
          password: null,
          isEmailVerified: true,
          termsAccepted: true,
          termsAcceptedAt: new Date(),
          acceptedTermsAt: new Date(),
          termsVersion: '1.0',
          registrationIp: extractClientIp(req),
        },
      });
    } else {
      const updates: { isEmailVerified?: boolean; avatarUrl?: string } = {};
      if (!user.isEmailVerified) updates.isEmailVerified = true;
      // Solo heredamos foto de Gmail si el usuario aún no tiene avatar personalizado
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
    if (!token) {
      return res.status(400).json({ error: 'Token de activación faltante.' });
    }

    const user = await prisma.user.findFirst({
      where: { activationToken: token },
    });

    if (!user) {
      return res.status(400).json({ error: 'El enlace de verificación es inválido o ya fue usado.' });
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

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ error: 'Usuario no encontrado.' });
    }

    if (user.isEmailVerified) {
      return res.status(200).json({ alreadyVerified: true, message: 'Tu correo ya está confirmado.' });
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