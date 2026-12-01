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

const router = Router();

// Rutas principales de acceso y registro ágil (Brief #061A)
router.post('/register', register);
router.post('/login', login);
router.post('/refresh', refreshSession);
router.post('/logout', logout);
router.post('/google', googleOAuthSync);
router.get('/verify-email', verifyEmail);
router.post('/verify-email', verifyEmail);
router.post('/resend-verification', authMiddleware, resendVerificationEmail);

// Rutas de Verificación OTP vía WhatsApp (Brief #050)
router.post('/send-otp', sendOtp);
router.post('/verify-otp', verifyOtp);

export default router;