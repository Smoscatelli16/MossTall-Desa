// src/utils/tokenCrypto.ts
import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';

const getEncryptionKey = (): Buffer => {
  const secret =
    process.env.MP_TOKEN_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    'mosstall-default-fallback-secret-key-32b';
  return crypto.createHash('sha256').update(secret).digest();
};

export const encryptSecret = (plainText: string): string => {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
};

export const decryptSecret = (cipherPayload: string): string => {
  const [ivHex, authTagHex, encryptedHex] = cipherPayload.split(':');
  if (!ivHex || !authTagHex || !encryptedHex) {
    throw new Error('Formato de credencial cifrada inválido.');
  }

  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedHex, 'hex')),
    decipher.final(),
  ]);

  return decrypted.toString('utf8');
};