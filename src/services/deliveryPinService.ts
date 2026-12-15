// src/services/deliveryPinService.ts
import crypto from 'crypto';
import { decryptSecret, encryptSecret } from '../utils/tokenCrypto';

export const MAX_DELIVERY_PIN_ATTEMPTS = 5;
export const DELIVERY_PIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutos

const getPinPepper = (): string => {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.trim().length < 16) {
    throw new Error('FATAL: JWT_SECRET requerido para derivar hash de PIN de entrega.');
  }
  return secret;
};

export const hashDeliveryPin = (pin: string, transactionId: string): string =>
  crypto
    .createHmac('sha256', getPinPepper())
    .update(`${transactionId}:${pin.trim()}`)
    .digest('hex');

export const generateDeliveryPinMaterial = (
  transactionId: string
): {
  plainPin: string;
  deliveryPinHash: string;
  deliveryPinEncrypted: string;
} => {
  const plainPin = String(crypto.randomInt(1000, 10000));
  return {
    plainPin,
    deliveryPinHash: hashDeliveryPin(plainPin, transactionId),
    deliveryPinEncrypted: encryptSecret(plainPin),
  };
};

export const revealBuyerDeliveryPin = (
  deliveryPinEncrypted: string | null | undefined
): string | null => {
  if (!deliveryPinEncrypted) return null;
  try {
    const plain = decryptSecret(deliveryPinEncrypted);
    return /^\d{4}$/.test(plain) ? plain : null;
  } catch {
    return null;
  }
};

export const verifyDeliveryPinHash = (
  providedPin: string,
  transactionId: string,
  storedHash: string | null | undefined
): boolean => {
  if (!storedHash || !/^\d{4}$/.test(providedPin.trim())) return false;
  const candidateHash = hashDeliveryPin(providedPin.trim(), transactionId);
  const bufA = Buffer.from(candidateHash, 'hex');
  const bufB = Buffer.from(storedHash, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};