// src/services/adminAuditService.ts
import { Request } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';

export type AdminAuditAction =
  | 'ESCROW_RELEASE'
  | 'ESCROW_REFUND'
  | 'ASSISTED_DELIVERY'
  | 'DISPATCH_RETRY'
  | 'DISPUTE_RESOLVE'
  | 'ACCOUNTING_EXPORT';

export type AdminAuditEntity =
  | 'TRANSACTION'
  | 'SHIPMENT'
  | 'DISPUTE'
  | 'ACCOUNTING_REPORT';

export interface AdminAuditPayload {
  adminId: string;
  action: AdminAuditAction;
  entityType: AdminAuditEntity;
  entityId: string;
  oldState?: string | null;
  newState?: string | null;
  note?: string | null;
  ipAddress?: string | null;
}

export const extractRequestIp = (req: Request): string | null => {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || null;
};

export const recordAdminAuditLog = async (
  payload: AdminAuditPayload,
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<void> => {
  await db.adminAuditLog.create({
    data: {
      adminId: payload.adminId,
      action: payload.action,
      entityType: payload.entityType,
      entityId: payload.entityId,
      oldState: payload.oldState ?? null,
      newState: payload.newState ?? null,
      note: payload.note ? payload.note.trim().slice(0, 1000) : null,
      ipAddress: payload.ipAddress ? payload.ipAddress.slice(0, 64) : null,
    },
  });
};