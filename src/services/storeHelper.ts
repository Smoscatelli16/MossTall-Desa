// src/services/storeHelper.ts
import { Request } from 'express';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';

export const EXACT_22_DIGITS = /^\d{22}$/;
export const ALIAS_REGEX = /^[a-zA-Z0-9.-]{6,20}$/;
export const CURRENT_STORE_TERMS_VERSION = '1.0';

export const extractOptionalViewerId = (req: Request): string | null => {
  const authHeader = req.headers.authorization;
  const secret = process.env.JWT_SECRET;
  if (!authHeader || !authHeader.startsWith('Bearer ') || !secret) return null;
  try {
    const token = authHeader.slice(7).trim();
    const decoded = jwt.verify(token, secret) as { userId?: string };
    return typeof decoded?.userId === 'string' ? decoded.userId : null;
  } catch {
    return null;
  }
};

export const slugifyStoreName = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

export const maskDigits = (val?: string | null): string | null => {
  if (!val) return null;
  const digits = val.replace(/\D/g, '');
  if (digits.length < 4) return '••••';
  return `•••• •••• •••• •••• ${digits.slice(-4)}`;
};

export const cleanHttpUrl = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^https?:\/\/.+/i.test(trimmed) ? trimmed : null;
};

export const cleanKycStorageReference = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return null;
  if (/^https?:\/\/.+/i.test(trimmed)) return trimmed;
  if (/^[a-zA-Z0-9_./-]+$/.test(trimmed) && !trimmed.includes('..')) {
    return trimmed.replace(/^\/+/, '');
  }
  return null;
};

export const extractClientIp = (req: Request): string | null => {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || null;
};

export const sanitizeStorePublic = <T extends Record<string, any>>(store: T) => {
  const {
    mpAccessToken,
    mpRefreshToken,
    mpCollectorId,
    mpTokenExpiresAt,
    cbu,
    cvu,
    alias,
    kycDniFrontUrl,
    kycDniBackUrl,
    kycSelfieUrl,
    kycFallbackReason,
    kycSubmittedAt,
    acceptedIp,
    ...safeStore
  } = store;

  return {
    ...safeStore,
    hasBankAccount: Boolean(cbu || cvu || alias),
    isMpConnected: Boolean(mpCollectorId && mpAccessToken),
  };
};

export const sanitizeStoreOwner = <T extends Record<string, any>>(
  store: T,
  preKycMaxListings: number
) => {
  const {
    mpAccessToken,
    mpRefreshToken,
    kycDniFrontUrl,
    kycDniBackUrl,
    kycSelfieUrl,
    acceptedIp,
    ...safeStore
  } = store;

  const hasSubmittedKycDocs = Boolean(kycDniFrontUrl && kycSelfieUrl);
  const kycStatus: 'VERIFIED' | 'OBSERVED' | 'PENDING_REVIEW' | 'DRAFT_PREPARING' =
    store.isMerchantVerified
      ? 'VERIFIED'
      : store.kycFallbackReason && hasSubmittedKycDocs
        ? 'OBSERVED'
        : hasSubmittedKycDocs
          ? 'PENDING_REVIEW'
          : 'DRAFT_PREPARING';

  return {
    ...safeStore,
    maskedCbuOrCvu: maskDigits(store.cbu || store.cvu),
    hasBankAccount: Boolean(store.cbu || store.cvu || store.alias),
    hasKycDocuments: hasSubmittedKycDocs,
    kycStatus,
    preKycMaxListings,
    isMpConnected: Boolean(store.mpCollectorId && mpAccessToken),
  };
};

const splitCbuOrCvu = (raw?: string | null): { cbu: string | null; cvu: string | null } => {
  if (!raw) return { cbu: null, cvu: null };
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return { cbu: null, cvu: null };
  if (digits.startsWith('000')) {
    return { cbu: null, cvu: digits };
  }
  return { cbu: digits, cvu: null };
};

export const resolveStoreBankCredentials = async (params: {
  userId: string;
  bankAccountId?: unknown;
  cbu?: unknown;
  cvu?: unknown;
  alias?: unknown;
  fallback?: { cbu: string | null; cvu: string | null; alias: string | null };
}): Promise<
  | { ok: true; cbu: string | null; cvu: string | null; alias: string | null }
  | { ok: false; status: number; error: string }
> => {
  const { userId, bankAccountId, cbu, cvu, alias, fallback } = params;

  if (bankAccountId) {
    const savedAccount = await prisma.bankAccount.findFirst({
      where: { id: String(bankAccountId), userId },
    });
    if (!savedAccount) {
      return {
        ok: false,
        status: 403,
        error: 'La cuenta de cobro seleccionada no existe o no pertenece a tu usuario.',
      };
    }
    const split = splitCbuOrCvu(savedAccount.cbuOrCvu);
    return {
      ok: true,
      cbu: split.cbu,
      cvu: split.cvu,
      alias: savedAccount.alias || null,
    };
  }

  const nextCbu =
    cbu !== undefined ? (cbu ? String(cbu).replace(/\D/g, '') : null) : (fallback?.cbu ?? null);
  const nextCvu =
    cvu !== undefined ? (cvu ? String(cvu).replace(/\D/g, '') : null) : (fallback?.cvu ?? null);
  const nextAlias =
    alias !== undefined ? (alias ? String(alias).trim() : null) : (fallback?.alias ?? null);

  if (nextCbu && !EXACT_22_DIGITS.test(nextCbu)) {
    return { ok: false, status: 400, error: 'El CBU debe tener exactamente 22 dígitos.' };
  }
  if (nextCvu && !EXACT_22_DIGITS.test(nextCvu)) {
    return { ok: false, status: 400, error: 'El CVU debe tener exactamente 22 dígitos.' };
  }
  if (nextAlias && !ALIAS_REGEX.test(nextAlias)) {
    return {
      ok: false,
      status: 400,
      error: 'El Alias debe tener entre 6 y 20 caracteres alfanuméricos, puntos o guiones.',
    };
  }

  return { ok: true, cbu: nextCbu, cvu: nextCvu, alias: nextAlias };
};

export const persistBankAccountInWalletTx = async (
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    storeName: string;
    bankAccountLabel?: unknown;
    bankOrWallet?: unknown;
    cbu: string | null;
    cvu: string | null;
    alias: string | null;
    holderName?: unknown;
    defaultHolderName?: string | null;
    cuitOrDni?: unknown;
    fallbackDni?: string | null;
  }
): Promise<void> => {
  const existingCount = await tx.bankAccount.count({ where: { userId: params.userId } });
  await tx.bankAccount.create({
    data: {
      userId: params.userId,
      label:
        params.bankAccountLabel && String(params.bankAccountLabel).trim()
          ? String(params.bankAccountLabel).trim().slice(0, 80)
          : `Cuenta ${params.storeName}`,
      bankOrWallet: params.bankOrWallet ? String(params.bankOrWallet).trim().slice(0, 80) : null,
      cbuOrCvu: params.cbu || params.cvu || null,
      alias: params.alias,
      holderName:
        params.holderName && String(params.holderName).trim()
          ? String(params.holderName).trim().slice(0, 100)
          : params.defaultHolderName || 'Titular',
      cuitOrDni: params.cuitOrDni
        ? String(params.cuitOrDni).replace(/\D/g, '').slice(0, 15)
        : params.fallbackDni || null,
      isDefault: existingCount === 0,
    },
  });
};