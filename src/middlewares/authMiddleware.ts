// src/middlewares/authMiddleware.ts
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';

const JWT_SECRET = process.env.JWT_SECRET;

export interface AuthRequest extends Request {
  userId?: string;
}

export const authMiddleware = (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if (!JWT_SECRET) {
      console.error('FATAL: JWT_SECRET no definido en variables de entorno.');
      return res.status(500).json({ error: 'Error de configuración del servidor.' });
    }

    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
      return res.status(401).json({
        code: 'NO_TOKEN',
        error: 'Acceso no autorizado. Se requiere un token.',
      });
    }

    jwt.verify(token, JWT_SECRET, (err: any, decodedToken: any) => {
      if (err) {
        const isExpired = err?.name === 'TokenExpiredError';
        return res.status(401).json({
          code: isExpired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
          error: isExpired ? 'Sesión expirada. Renovando...' : 'Token inválido.',
        });
      }
      req.userId = decodedToken.userId;
      next();
    });
  } catch (error) {
    res.status(500).json({ error: 'Error interno del servidor.' });
  }
};

// Middleware exclusivo para Administradores (RBAC - Brief #019)
export const adminMiddleware = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if (!req.userId) {
      return res.status(401).json({ error: 'Acceso denegado. Usuario no identificado.' });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.userId },
      select: { role: true },
    });

    if (!user || user.role !== 'ADMIN') {
      return res.status(403).json({
        error: 'Acceso denegado (HTTP 403 Forbidden). Privilegios de administrador requeridos.',
      });
    }

    next();
  } catch (error) {
    console.error('Error validando rol de administrador:', error);
    res.status(500).json({ error: 'Error interno validando credenciales.' });
  }
};

// Middleware para acciones sensibles que exigen correo confirmado (Task 61A.3)
export const requireVerifiedEmailMiddleware = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.userId) {
      return res.status(401).json({ error: 'Acceso denegado. Usuario no identificado.' });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.userId },
      select: { isEmailVerified: true },
    });

    if (!user || !user.isEmailVerified) {
      return res.status(403).json({
        code: 'EMAIL_VERIFICATION_REQUIRED',
        error: 'Confirmá tu correo electrónico antes de publicar o gestionar cobros.',
      });
    }

    next();
  } catch (error) {
    console.error('Error validando verificación de email:', error);
    res.status(500).json({ error: 'Error validando estado de cuenta.' });
  }
};

// --- MURO KYC COMERCIAL ---
export const requireKycMiddleware = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if (!req.userId) {
      return res.status(401).json({ error: 'Acceso denegado. Usuario no identificado.' });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.userId },
      select: { dni: true },
    });

    if (!user || !user.dni) {
      return res.status(403).json({
        error: 'KYC_REQUIRED',
        message: 'Para operar comercialmente, debes validar tu identidad proporcionando tu DNI.',
      });
    }

    next();
  } catch (error) {
    console.error('Error en middleware KYC:', error);
    res.status(500).json({ error: 'Error validando identidad comercial.' });
  }
};