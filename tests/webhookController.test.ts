// tests/webhookController.test.ts
import crypto from 'crypto';
import { describe, expect, it } from 'vitest';
import { verifyMercadoPagoSignature } from '../src/controllers/commerce/webhookController';

describe('webhookController (Verificación HMAC SHA-256)', () => {
  const secret = process.env.MP_WEBHOOK_SECRET || 'test-mp-webhook-secret-066';

  const sign = (dataId: string, requestId: string, ts: string, key = secret) => {
    const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
    return crypto.createHmac('sha256', key).update(manifest).digest('hex');
  };

  it('acepta una firma x-signature HMAC SHA-256 válida', () => {
    const dataId = '123456789';
    const requestId = 'req-abc-001';
    const ts = '1765740000';
    const v1 = sign(dataId, requestId, ts);

    const mockReq = {
      headers: {
        'x-signature': `ts=${ts},v1=${v1}`,
        'x-request-id': requestId,
      },
    } as any;

    expect(verifyMercadoPagoSignature(mockReq, dataId)).toBe(true);
  });

  it('rechaza firma alterada o firmada con secreto incorrecto', () => {
    const dataId = '123456789';
    const requestId = 'req-abc-001';
    const ts = '1765740000';
    const badV1 = sign(dataId, requestId, ts, 'wrong-secret');

    const mockReq = {
      headers: {
        'x-signature': `ts=${ts},v1=${badV1}`,
        'x-request-id': requestId,
      },
    } as any;

    expect(verifyMercadoPagoSignature(mockReq, dataId)).toBe(false);
  });

  it('rechaza solicitudes sin headers x-signature o x-request-id', () => {
    const mockReq = { headers: {} } as any;
    expect(verifyMercadoPagoSignature(mockReq, '123456789')).toBe(false);
  });
});