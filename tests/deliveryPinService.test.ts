// tests/deliveryPinService.test.ts
import { describe, expect, it } from 'vitest';
import {
  generateDeliveryPinMaterial,
  revealBuyerDeliveryPin,
  verifyDeliveryPinHash,
} from '../src/services/deliveryPinService';

describe('deliveryPinService (PIN de entrega de 4 dígitos)', () => {
  it('genera un PIN de 4 dígitos cifrado y hasheado verificable en tiempo constante', () => {
    const txId = 'tx-test-pin-001';
    const material = generateDeliveryPinMaterial(txId);

    expect(material.plainPin).toMatch(/^\d{4}$/);
    expect(revealBuyerDeliveryPin(material.deliveryPinEncrypted)).toBe(material.plainPin);
    expect(verifyDeliveryPinHash(material.plainPin, txId, material.deliveryPinHash)).toBe(true);
  });

  it('rechaza PIN incorrecto, de otra transacción o con formato inválido', () => {
    const material = generateDeliveryPinMaterial('tx-a');
    const wrongPin = material.plainPin === '1234' ? '9876' : '1234';

    expect(verifyDeliveryPinHash(wrongPin, 'tx-a', material.deliveryPinHash)).toBe(false);
    expect(verifyDeliveryPinHash(material.plainPin, 'tx-b', material.deliveryPinHash)).toBe(false);
    expect(verifyDeliveryPinHash('12', 'tx-a', material.deliveryPinHash)).toBe(false);
  });
});