// src/controllers/commerce/webhookController.ts
import { Request, Response } from 'express';
import crypto from 'crypto';
import { MercadoPagoConfig, Payment } from 'mercadopago';
import { Resend } from 'resend';
import prisma from '../../lib/prisma';
import { createOrder } from '../../services/neoMandadosService';
import { validateStateTransition } from '../../utils/transactionState';
import { ensureValidStoreMpAccessToken } from '../auth/mpOAuthController';

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const WEBHOOK_SECRET = process.env.MP_WEBHOOK_SECRET || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

const verifyMercadoPagoSignature = (req: Request, dataId: string): boolean => {
  if (!WEBHOOK_SECRET) {
    return process.env.NODE_ENV !== 'production';
  }
  const xSignature = req.headers['x-signature'] as string | undefined;
  const xRequestId = req.headers['x-request-id'] as string | undefined;

  if (!xSignature || !xRequestId) return false;

  const parts = Object.fromEntries(
    xSignature.split(',').map((part) => {
      const [k, v] = part.trim().split('=');
      return [k, v];
    })
  );

  const ts = parts.ts;
  const v1 = parts.v1;
  if (!ts || !v1) return false;

  const manifest = `id:${dataId};request-id:${xRequestId};ts:${ts};`;
  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(manifest).digest('hex');

  try {
    const expectedBuf = Buffer.from(expected, 'hex');
    const receivedBuf = Buffer.from(v1, 'hex');
    if (expectedBuf.length !== receivedBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, receivedBuf);
  } catch {
    return false;
  }
};

export const handleMercadoPagoWebhook = async (req: Request, res: Response): Promise<void> => {
  let body: any;
  try {
    body = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8')) : req.body;
  } catch {
    res.status(400).send('Invalid Payload');
    return;
  }

  try {
    const topic = body?.type || body?.topic;
    const dataId = String(body?.data?.id || req.query['data.id'] || req.query.id || '').trim();

    if (topic !== 'payment' || !dataId) {
      res.status(200).send('OK');
      return;
    }

    if (!verifyMercadoPagoSignature(req, dataId)) {
      console.warn(`🚨 [WebhookMP]: Firma x-signature inválida para payment ${dataId}`);
      res.status(401).send('Invalid Signature');
      return;
    }

    // Idempotencia rápida por índice único mercadoPagoId
    const alreadyProcessed = await prisma.transaction.findUnique({
      where: { mercadoPagoId: dataId },
      select: { id: true, state: true },
    });

    if (
      alreadyProcessed &&
      (alreadyProcessed.state === 'PAID_HELD' ||
        alreadyProcessed.state === 'DELIVERY_CONFIRMED' ||
        alreadyProcessed.state === 'FUNDS_RELEASED')
    ) {
      res.status(200).send('OK');
      return;
    }

    let paymentInfo: any = null;

    if (MP_ACCESS_TOKEN) {
      try {
        const platformClient = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN });
        paymentInfo = await new Payment(platformClient).get({ id: dataId });
      } catch {
        // Fallback a token OAuth del vendedor
      }
    }

    if (!paymentInfo) {
      const candidateTx = await prisma.transaction.findFirst({
        where: { mercadoPagoId: dataId },
        select: {
          product: {
            select: {
              storeId: true,
            },
          },
        },
      });

      if (candidateTx?.product?.storeId) {
        const storeToken = await ensureValidStoreMpAccessToken(candidateTx.product.storeId);
        if (storeToken) {
          const sellerClient = new MercadoPagoConfig({ accessToken: storeToken.accessToken });
          paymentInfo = await new Payment(sellerClient).get({ id: dataId });
        }
      }
    }

    if (!paymentInfo || paymentInfo.status !== 'approved' || !paymentInfo.external_reference) {
      res.status(200).send('OK');
      return;
    }

    const transactionId = String(paymentInfo.external_reference);

    const existingTx = await prisma.transaction.findUnique({
      where: { id: transactionId },
      select: {
        id: true,
        state: true,
        amount: true,
        buyer: { select: { email: true } },
        seller: { select: { email: true } },
        shipment: {
          select: {
            id: true,
            trackingNumber: true,
            originAddress: {
              select: {
                street: true,
                number: true,
                latitude: true,
                longitude: true,
              },
            },
            destinationAddress: {
              select: {
                street: true,
                number: true,
                latitude: true,
                longitude: true,
              },
            },
          },
        },
      },
    });

    if (!existingTx) {
      res.status(200).send('OK');
      return;
    }

    if (!validateStateTransition(existingTx.state, 'PAID_HELD')) {
      res.status(200).send('OK');
      return;
    }

    try {
      await prisma.transaction.update({
        where: { id: existingTx.id },
        data: {
          state: 'PAID_HELD',
          mercadoPagoId: dataId,
          reservedUntil: null,
          history: {
            create: {
              oldState: existingTx.state,
              newState: 'PAID_HELD',
              actorId: `WEBHOOK_MP_${dataId}`,
            },
          },
        },
      });
    } catch (updateErr: any) {
      if (updateErr?.code === 'P2002') {
        res.status(200).send('OK');
        return;
      }
      throw updateErr;
    }

    if (
      existingTx.shipment &&
      !existingTx.shipment.trackingNumber &&
      existingTx.shipment.originAddress.latitude &&
      existingTx.shipment.destinationAddress.latitude
    ) {
      void createOrder({
        pickup: {
          lat: existingTx.shipment.originAddress.latitude,
          lng: existingTx.shipment.originAddress.longitude!,
          address: `${existingTx.shipment.originAddress.street} ${existingTx.shipment.originAddress.number ?? ''}`.trim(),
        },
        dropoff: {
          lat: existingTx.shipment.destinationAddress.latitude,
          lng: existingTx.shipment.destinationAddress.longitude!,
          address: `${existingTx.shipment.destinationAddress.street} ${existingTx.shipment.destinationAddress.number ?? ''}`.trim(),
        },
        reference: existingTx.id,
      })
        .then(async (neoRes) => {
          if (neoRes.success && neoRes.trackingNumber) {
            await prisma.shipment.update({
              where: { id: existingTx.shipment!.id },
              data: {
                status: 'READY_FOR_PICKUP',
                trackingNumber: neoRes.trackingNumber,
              },
            });
          }
        })
        .catch((err) => console.error('⚠️ Error silencioso Neo Mandados en webhook MP:', err));
    }

    if (resend) {
      if (existingTx.seller?.email) {
        void resend.emails
          .send({
            from: 'Mission Vende Pagos <no-reply@missionvende.com>',
            to: existingTx.seller.email,
            subject: '💸 ¡Nueva venta acreditada y protegida en Mission Vende!',
            html: `<p>Se acreditó el pago de la orden <strong>#${existingTx.id.slice(-6).toUpperCase()}</strong>. Prepará el despacho.</p>`,
          })
          .catch(console.error);
      }
      if (existingTx.buyer?.email) {
        void resend.emails
          .send({
            from: 'Mission Vende Pagos <no-reply@missionvende.com>',
            to: existingTx.buyer.email,
            subject: '🔒 Tu compra está protegida en el Fideicomiso',
            html: `<p>Recibimos tu pago por $${Number(existingTx.amount).toLocaleString('es-AR')}. Tu dinero queda resguardado hasta la entrega.</p>`,
          })
          .catch(console.error);
      }
    }

    res.status(200).send('OK');
  } catch (error) {
    console.error('❌ [WebhookController]: Error procesando webhook MP:', error);
    res.status(500).send('Error interno');
  }
};

export const handlePaymentWebhook = handleMercadoPagoWebhook;