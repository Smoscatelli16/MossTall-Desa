// src/controllers/mpOAuthController.ts
import { Request, Response } from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { encryptSecret } from '../utils/tokenCrypto';

const MP_CLIENT_ID = process.env.MP_CLIENT_ID || '';
const MP_CLIENT_SECRET = process.env.MP_CLIENT_SECRET || '';
const MP_REDIRECT_URI =
  process.env.MP_OAUTH_REDIRECT_URI ||
  'https://mosstall-desa-production.up.railway.app/api/mercadopago/oauth/callback';
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://mosstall-frontend.vercel.app';
const JWT_SECRET = process.env.JWT_SECRET || 'mosstall-oauth-state-secret';

// GET /api/mercadopago/oauth/url?storeId=...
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
      ? await prisma.store.findFirst({ where: { id: storeId, ownerId: userId } })
      : await prisma.store.findFirst({ where: { ownerId: userId }, orderBy: { createdAt: 'asc' } });

    if (!store) {
      res.status(404).json({ error: 'No se encontró una tienda asociada a tu cuenta.' });
      return;
    }

    const stateToken = jwt.sign(
      { storeId: store.id, userId },
      JWT_SECRET,
      { expiresIn: '15m' }
    );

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

// GET /api/mercadopago/oauth/callback?code=...&state=...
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

    console.log(`✅ [MpOAuth]: Tienda ${store.id} vinculada al collector ${user_id}.`);
    res.redirect(`${FRONTEND_URL}/dashboard?mp_oauth=connected&storeId=${store.id}`);
  } catch (error: any) {
    console.error(
      '❌ [MpOAuthController]: Error en callback OAuth:',
      error?.response?.data || error.message
    );
    res.redirect(`${FRONTEND_URL}/dashboard?mp_oauth=error&reason=exchange_failed`);
  }
};