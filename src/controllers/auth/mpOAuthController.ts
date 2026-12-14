// src/controllers/auth/mpOAuthController.ts
import { Request, Response } from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { decryptSecret, encryptSecret } from '../../utils/tokenCrypto';

const MP_CLIENT_ID = process.env.MP_CLIENT_ID || '';
const MP_CLIENT_SECRET = process.env.MP_CLIENT_SECRET || '';
const MP_REDIRECT_URI =
  process.env.MP_OAUTH_REDIRECT_URI ||
  'https://mosstall-desa-production.up.railway.app/api/mercadopago/oauth/callback';
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://mosstall-frontend.vercel.app').replace(
  /\/$/,
  ''
);

const RAW_JWT_SECRET = process.env.JWT_SECRET;
if (!RAW_JWT_SECRET || RAW_JWT_SECRET.trim().length < 16) {
  throw new Error('FATAL: JWT_SECRET no configurado para firmar estado OAuth de Mercado Pago.');
}
const JWT_SECRET: string = RAW_JWT_SECRET;

const TOKEN_REFRESH_BUFFER_MS = 15 * 60 * 1000; // Renueva si falta menos de 15 minutos

export interface ValidStoreMpTokenResult {
  accessToken: string;
  collectorId: string;
  wasRefreshed: boolean;
}

/**
 * Obtiene un access_token OAuth válido de la tienda. Si está próximo a vencer o vencido,
 * lo renueva automáticamente usando mpRefreshToken cifrado y actualiza la base de datos.
 */
export const ensureValidStoreMpAccessToken = async (
  storeId: string
): Promise<ValidStoreMpTokenResult | null> => {
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    select: {
      id: true,
      mpCollectorId: true,
      mpAccessToken: true,
      mpRefreshToken: true,
      mpTokenExpiresAt: true,
    },
  });

  if (!store || !store.mpCollectorId || !store.mpAccessToken) {
    return null;
  }

  const nowMs = Date.now();
  const expiresAtMs = store.mpTokenExpiresAt ? store.mpTokenExpiresAt.getTime() : null;
  const needsRefresh = expiresAtMs !== null && expiresAtMs - nowMs <= TOKEN_REFRESH_BUFFER_MS;

  if (!needsRefresh) {
    try {
      const plainAccess = decryptSecret(store.mpAccessToken);
      if (!plainAccess) return null;
      return {
        accessToken: plainAccess,
        collectorId: store.mpCollectorId,
        wasRefreshed: false,
      };
    } catch {
      return null;
    }
  }

  if (!store.mpRefreshToken || !MP_CLIENT_ID || !MP_CLIENT_SECRET) {
    return null;
  }

  try {
    const plainRefresh = decryptSecret(store.mpRefreshToken);
    if (!plainRefresh) return null;

    const refreshRes = await axios.post(
      'https://api.mercadopago.com/oauth/token',
      {
        client_secret: MP_CLIENT_SECRET,
        client_id: MP_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: plainRefresh,
      },
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        timeout: 10000,
      }
    );

    const { access_token, refresh_token, expires_in } = refreshRes.data || {};
    if (!access_token) {
      return null;
    }

    const encryptedAccess = encryptSecret(String(access_token));
    const encryptedRefresh = refresh_token
      ? encryptSecret(String(refresh_token))
      : store.mpRefreshToken;
    const nextExpiresAt =
      typeof expires_in === 'number'
        ? new Date(Date.now() + expires_in * 1000)
        : new Date(Date.now() + 150 * 24 * 60 * 60 * 1000);

    await prisma.store.update({
      where: { id: store.id },
      data: {
        mpAccessToken: encryptedAccess,
        mpRefreshToken: encryptedRefresh,
        mpTokenExpiresAt: nextExpiresAt,
      },
    });

    return {
      accessToken: String(access_token),
      collectorId: store.mpCollectorId,
      wasRefreshed: true,
    };
  } catch (err: any) {
    console.error(
      `❌ [MpOAuth]: Falló renovación de token para tienda ${storeId}:`,
      err?.response?.data || err?.message
    );
    return null;
  }
};

export const getMercadoPagoOAuthUrl = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.userId;
    const storeId = String(req.query.storeId || '').trim();

    if (!userId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    if (!MP_CLIENT_ID) {
      res.status(500).json({ error: 'MP_CLIENT_ID no está configurado en el servidor.' });
      return;
    }

    const store = storeId
      ? await prisma.store.findFirst({
          where: { id: storeId, ownerId: userId },
          select: { id: true, mpCollectorId: true, mpAccessToken: true },
        })
      : await prisma.store.findFirst({
          where: { ownerId: userId },
          orderBy: { createdAt: 'asc' },
          select: { id: true, mpCollectorId: true, mpAccessToken: true },
        });

    if (!store) {
      res.status(404).json({ error: 'No se encontró una tienda asociada a tu cuenta.' });
      return;
    }

    const stateToken = jwt.sign({ storeId: store.id, userId }, JWT_SECRET, { expiresIn: '15m' });

    const authUrl = new URL('https://auth.mercadopago.com.ar/authorization');
    authUrl.searchParams.set('client_id', MP_CLIENT_ID);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('platform_id', 'mp');
    authUrl.searchParams.set('state', stateToken);
    authUrl.searchParams.set('redirect_uri', MP_REDIRECT_URI);

    res.json({
      url: authUrl.toString(),
      storeId: store.id,
      isMpConnected: Boolean(store.mpCollectorId && store.mpAccessToken),
    });
  } catch (error) {
    console.error('❌ [MpOAuthController]: Error generando URL OAuth:', error);
    res.status(500).json({ error: 'Error interno al generar enlace de vinculación.' });
  }
};

export const handleMercadoPagoOAuthCallback = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const code = String(req.query.code || '').trim();
    const state = String(req.query.state || '').trim();

    if (!code || !state) {
      res.redirect(`${FRONTEND_URL}/dashboard?mp_oauth=error&reason=missing_params`);
      return;
    }

    let decoded: { storeId: string; userId: string };
    try {
      decoded = jwt.verify(state, JWT_SECRET) as { storeId: string; userId: string };
    } catch {
      res.redirect(`${FRONTEND_URL}/dashboard?mp_oauth=error&reason=invalid_state`);
      return;
    }

    const store = await prisma.store.findFirst({
      where: { id: decoded.storeId, ownerId: decoded.userId },
      select: { id: true },
    });

    if (!store) {
      res.redirect(`${FRONTEND_URL}/dashboard?mp_oauth=error&reason=store_not_found`);
      return;
    }

    const tokenResponse = await axios.post(
      'https://api.mercadopago.com/oauth/token',
      {
        client_secret: MP_CLIENT_SECRET,
        client_id: MP_CLIENT_ID,
        grant_type: 'authorization_code',
        code,
        redirect_uri: MP_REDIRECT_URI,
      },
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        timeout: 10000,
      }
    );

    const { access_token, refresh_token, user_id, expires_in } = tokenResponse.data || {};

    if (!access_token || !user_id) {
      res.redirect(`${FRONTEND_URL}/dashboard?mp_oauth=error&reason=invalid_mp_response`);
      return;
    }

    const encryptedAccess = encryptSecret(String(access_token));
    const encryptedRefresh = refresh_token ? encryptSecret(String(refresh_token)) : null;
    const expiresAt =
      typeof expires_in === 'number' ? new Date(Date.now() + expires_in * 1000) : null;

    await prisma.store.update({
      where: { id: store.id },
      data: {
        mpCollectorId: String(user_id),
        mpAccessToken: encryptedAccess,
        mpRefreshToken: encryptedRefresh,
        mpTokenExpiresAt: expiresAt,
        mpConnectedAt: new Date(),
      },
    });

    res.redirect(`${FRONTEND_URL}/dashboard?mp_oauth=connected&storeId=${encodeURIComponent(store.id)}`);
  } catch (error: any) {
    console.error(
      '❌ [MpOAuthController]: Error en callback OAuth:',
      error?.response?.data || error.message
    );
    res.redirect(`${FRONTEND_URL}/dashboard?mp_oauth=error&reason=exchange_failed`);
  }
};