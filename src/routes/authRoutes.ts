// src/routes/authRoutes.ts
import { Router } from 'express';
import {
  register,
  login,
  refreshSession,
  logout,
  googleOAuthSync,
  verifyEmail,
  resendVerificationEmail,
} from '../controllers/auth/authController';
import { sendOtp, verifyOtp } from '../controllers/auth/otpController';
import { authMiddleware } from '../middlewares/authMiddleware';
import { createRateLimiter } from '../middlewares/rateLimitMiddleware';
import { normalizeArgentineMobile } from '../utils/phoneNormalizer';

const router = Router();

const authAttemptLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 15,
  keyPrefix: 'auth_attempt',
  errorMessage: 'Demasiados intentos de acceso. Esperá 15 minutos antes de volver a intentar.',
});

const otpSendLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
  keyPrefix: 'otp_send',
  keyExtractor: (req) => normalizeArgentineMobile(req.body?.phone),
  errorMessage: 'Alcanzaste el límite de envíos de código por WhatsApp. Intentá más tarde.',
});

const otpVerifyLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  keyPrefix: 'otp_verify',
  keyExtractor: (req) => normalizeArgentineMobile(req.body?.phone),
  errorMessage: 'Demasiados intentos de verificación. Solicitá un nuevo código más tarde.',
});

// Rutas principales de acceso y registro ágil (Brief #061A + #065)
router.post('/register', authAttemptLimiter, register);
router.post('/login', authAttemptLimiter, login);
router.post('/refresh', refreshSession);
router.post('/logout', logout);
router.post('/google', authAttemptLimiter, googleOAuthSync);
router.get('/verify-email', verifyEmail);
router.post('/verify-email', verifyEmail);
router.post('/resend-verification', authMiddleware, resendVerificationEmail);

// Rutas de Verificación OTP vía WhatsApp (Brief #050 + #065)
router.post('/send-otp', otpSendLimiter, sendOtp);
router.post('/verify-otp', otpVerifyLimiter, verifyOtp);

export default router;