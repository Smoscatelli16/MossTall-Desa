// src/services/escrowPaymentHelper.ts
import { MercadoPagoConfig, PaymentRefund, Preference } from 'mercadopago';
import { Resend } from 'resend';
import { bindService } from './bindService';
import { ensureValidStoreMpAccessToken } from '../controllers/auth/mpOAuthController';
import { FRONTEND_URL } from '../utils/transactionState';

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY;

const platformMpClient = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN });
const platformRefundClient = new PaymentRefund(platformMpClient);
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

export const sendEscrowEmail = (params: {
  fromLabel: 'Mission Vende Pagos' | 'Mission Vende Fideicomiso';
  to?: string | null;
  subject: string;
  html: string;
}): void => {
  if (!resend || !params.to) return;
  void resend.emails
    .send({
      from: `${params.fromLabel} <no-reply@missionvende.com>`,
      to: params.to,
      subject: params.subject,
      html: params.html,
    })
    .catch((err) => console.error('❌ [EscrowEmail]: Error enviando correo:', err));
};

export const createMercadoPagoCheckoutPreference = async (params: {
  itemId: string;
  title: string;
  unitPrice: number;
  externalReference: string;
}): Promise<string | null> => {
  const preference = new Preference(platformMpClient);
  const mpResult = await preference.create({
    body: {
      items: [
        {
          id: params.itemId,
          title: params.title,
          quantity: 1,
          unit_price: params.unitPrice,
          currency_id: 'ARS',
        },
      ],
      back_urls: {
        success: `${FRONTEND_URL}/checkout/success`,
        failure: `${FRONTEND_URL}/checkout/failure`,
        pending: `${FRONTEND_URL}/checkout/pending`,
      },
      external_reference: params.externalReference,
    },
  });

  return mpResult.init_point || null;
};

export const executeMercadoPagoRefund = async (params: {
  mercadoPagoId: string;
  storeId?: string | null;
  idempotencyKey: string;
}): Promise<{ ok: true; refundId: string | number | undefined } | { ok: false; errorMessage: string }> => {
  try {
    let activeRefundClient = platformRefundClient;

    if (params.storeId) {
      const storeToken = await ensureValidStoreMpAccessToken(params.storeId);
      if (storeToken) {
        activeRefundClient = new PaymentRefund(
          new MercadoPagoConfig({ accessToken: storeToken.accessToken })
        );
      }
    }

    if (!MP_ACCESS_TOKEN && activeRefundClient === platformRefundClient) {
      return {
        ok: false,
        errorMessage: 'Credenciales de Mercado Pago no disponibles para reembolso.',
      };
    }

    const refundResult = await activeRefundClient.create({
      payment_id: params.mercadoPagoId,
      requestOptions: { idempotencyKey: params.idempotencyKey },
    });

    return { ok: true, refundId: refundResult.id };
  } catch (mpError: any) {
    console.error(`❌ [EscrowPaymentHelper]: Fallo MP refund (${params.idempotencyKey}):`, mpError?.message);
    return {
      ok: false,
      errorMessage: 'Error procesando el reembolso en Mercado Pago.',
    };
  }
};

export const executeStorePayoutIfConfigured = async (params: {
  transactionId: string;
  sellerPayout: number;
  targetCvuCbu: string | null | undefined;
  operatorId: string | undefined;
  concept: string;
  tagSuffix: string;
}): Promise<{ ok: true; forensicTag: string } | { ok: false; errorMessage: string }> => {
  const { transactionId, sellerPayout, targetCvuCbu, operatorId, concept, tagSuffix } = params;

  if (targetCvuCbu && process.env.BIND_API_URL) {
    const transferResult = await bindService.transferToCVU(
      targetCvuCbu,
      sellerPayout,
      concept,
      transactionId
    );
    if (!transferResult.success) {
      console.error(`❌ [EscrowPaymentHelper]: Fallo BIND en tx ${transactionId}:`, transferResult.error);
      return {
        ok: false,
        errorMessage: 'Fallo en la pasarela bancaria al transferir los fondos al vendedor.',
      };
    }
    return { ok: true, forensicTag: `ADMIN_${operatorId}_BIND_${tagSuffix}` };
  }

  return { ok: true, forensicTag: `ADMIN_${operatorId}_MANUAL_${tagSuffix}` };
};