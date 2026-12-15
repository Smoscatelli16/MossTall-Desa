// src/services/accountingExportService.ts
import { TransactionState } from '@prisma/client';
import prisma from '../lib/prisma';
import { round2 } from '../utils/checkoutCalculator';
import { buildXlsxWorkbookBuffer } from '../utils/xlsxZipBuilder';

export const MAX_ACCOUNTING_RANGE_DAYS = 93;
export const MAX_ACCOUNTING_EXPORT_ROWS = 5000;

export interface AccountingLedgerRow {
  orderId: string;
  orderCode: string;
  state: string;
  paymentGateway: string;
  storeName: string;
  sellerName: string;
  accreditedAt: string;
  releasedOrClosedAt: string;
  grossAmount: number;
  platformCommission5Pct: number;
  serviceTaxAmount: number;
  neoMandadosShippingCost: number;
  sellerNetPayout: number;
  refundedAmount: number;
}

export interface AccountingLedgerSummary {
  from: string;
  to: string;
  totalOperations: number;
  releasedCount: number;
  refundedCount: number;
  totalGrossCharged: number;
  totalPlatformCommission5Pct: number;
  totalServiceTax: number;
  totalNeoMandadosShipping: number;
  totalSellerNetPayout: number;
  totalRefunded: number;
  truncated: boolean;
}

const FORMULA_DANGEROUS_PREFIX = /^[=+\-@\t\r]/;

/**
 * TASK 69.4: Sanitiza celdas de texto contra CSV/Excel Formula Injection.
 */
export const sanitizeSpreadsheetCell = (rawValue: unknown): string => {
  if (rawValue === null || rawValue === undefined) return '';
  const cleaned = String(rawValue)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .trim();
  if (!cleaned) return '';
  if (FORMULA_DANGEROUS_PREFIX.test(cleaned)) {
    return `'${cleaned}`;
  }
  return cleaned;
};

export const parseAccountingDateRange = (
  rawFrom: unknown,
  rawTo: unknown
):
  | { ok: true; fromDate: Date; toDate: Date; fromIso: string; toIso: string }
  | { ok: false; error: string } => {
  const now = new Date();
  const defaultTo = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59, 999)
  );
  const defaultFrom = new Date(defaultTo.getTime() - 29 * 24 * 60 * 60 * 1000);
  defaultFrom.setUTCHours(0, 0, 0, 0);

  const fromStr = typeof rawFrom === 'string' && rawFrom.trim() ? rawFrom.trim() : null;
  const toStr = typeof rawTo === 'string' && rawTo.trim() ? rawTo.trim() : null;

  const parseDateBoundary = (value: string, endOfDay: boolean): Date | null => {
    const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const parsed = new Date(
      isDateOnly ? `${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z` : value
    );
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };

  const fromDate = fromStr ? parseDateBoundary(fromStr, false) : defaultFrom;
  const toDate = toStr ? parseDateBoundary(toStr, true) : defaultTo;

  if (!fromDate || !toDate) {
    return {
      ok: false,
      error: 'Formato de fecha inválido. Usá YYYY-MM-DD en los parámetros from y to.',
    };
  }

  if (fromDate > toDate) {
    return {
      ok: false,
      error: 'La fecha de inicio (from) no puede ser posterior a la fecha de fin (to).',
    };
  }

  const diffDays = (toDate.getTime() - fromDate.getTime()) / (24 * 60 * 60 * 1000);
  if (diffDays > MAX_ACCOUNTING_RANGE_DAYS) {
    return {
      ok: false,
      error: `El rango máximo permitido por exportación es de ${MAX_ACCOUNTING_RANGE_DAYS} días (1 trimestre).`,
    };
  }

  return {
    ok: true,
    fromDate,
    toDate,
    fromIso: fromDate.toISOString().slice(0, 10),
    toIso: toDate.toISOString().slice(0, 10),
  };
};

export const mapTransactionToAccountingRow = (tx: {
  id: string;
  state: TransactionState;
  paymentGateway: string;
  amount: unknown;
  grossAmount: unknown;
  platformFee: unknown;
  taxFeeAmount: unknown;
  sellerPayout: unknown;
  sellerFinalAmount: unknown;
  createdAt: Date;
  updatedAt: Date;
  store?: { name: string } | null;
  product?: { store?: { name: string } | null } | null;
  seller?: { name: string | null; email: string } | null;
  shipment?: { shippingCost: unknown } | null;
  history?: Array<{ newState: TransactionState; createdAt: Date }>;
}): AccountingLedgerRow => {
  const isRefunded = tx.state === TransactionState.REFUNDED;
  const gross = round2(Number(tx.grossAmount) > 0 ? Number(tx.grossAmount) : Number(tx.amount) || 0);
  const commission = isRefunded ? 0 : round2(Number(tx.platformFee) || 0);
  const serviceTax = isRefunded ? 0 : round2(Number(tx.taxFeeAmount) || 0);
  const shippingCost = isRefunded ? 0 : round2(Number(tx.shipment?.shippingCost) || 0);
  const rawSellerNet =
    Number(tx.sellerFinalAmount) > 0 ? Number(tx.sellerFinalAmount) : Number(tx.sellerPayout) || 0;
  const sellerNet = isRefunded ? 0 : round2(rawSellerNet);
  const refundedAmount = isRefunded ? gross : 0;

  const historyList = Array.isArray(tx.history) ? tx.history : [];
  const paidEntry = historyList.find((h) => h.newState === TransactionState.PAID_HELD);
  const closedEntry = historyList.find(
    (h) => h.newState === TransactionState.FUNDS_RELEASED || h.newState === TransactionState.REFUNDED
  );

  const accreditedAt = (paidEntry?.createdAt || tx.createdAt).toISOString();
  const releasedOrClosedAt = (closedEntry?.createdAt || tx.updatedAt).toISOString();

  return {
    orderId: tx.id,
    orderCode: tx.id.slice(-8).toUpperCase(),
    state: tx.state,
    paymentGateway: tx.paymentGateway,
    storeName: sanitizeSpreadsheetCell(
      tx.store?.name || tx.product?.store?.name || 'Acuerdo Privado'
    ),
    sellerName: sanitizeSpreadsheetCell(tx.seller?.name || tx.seller?.email || 'Vendedor'),
    accreditedAt,
    releasedOrClosedAt,
    grossAmount: gross,
    platformCommission5Pct: commission,
    serviceTaxAmount: serviceTax,
    neoMandadosShippingCost: shippingCost,
    sellerNetPayout: sellerNet,
    refundedAmount,
  };
};

export const computeAccountingSummary = (
  rows: AccountingLedgerRow[],
  meta: { from: string; to: string; truncated: boolean }
): AccountingLedgerSummary => {
  let releasedCount = 0;
  let refundedCount = 0;
  let totalGrossCharged = 0;
  let totalPlatformCommission5Pct = 0;
  let totalServiceTax = 0;
  let totalNeoMandadosShipping = 0;
  let totalSellerNetPayout = 0;
  let totalRefunded = 0;

  for (const r of rows) {
    if (r.state === TransactionState.REFUNDED) {
      refundedCount += 1;
    } else {
      releasedCount += 1;
    }
    totalGrossCharged += r.grossAmount;
    totalPlatformCommission5Pct += r.platformCommission5Pct;
    totalServiceTax += r.serviceTaxAmount;
    totalNeoMandadosShipping += r.neoMandadosShippingCost;
    totalSellerNetPayout += r.sellerNetPayout;
    totalRefunded += r.refundedAmount;
  }

  return {
    from: meta.from,
    to: meta.to,
    totalOperations: rows.length,
    releasedCount,
    refundedCount,
    totalGrossCharged: round2(totalGrossCharged),
    totalPlatformCommission5Pct: round2(totalPlatformCommission5Pct),
    totalServiceTax: round2(totalServiceTax),
    totalNeoMandadosShipping: round2(totalNeoMandadosShipping),
    totalSellerNetPayout: round2(totalSellerNetPayout),
    totalRefunded: round2(totalRefunded),
    truncated: meta.truncated,
  };
};

export const fetchAccountingLedger = async (params: {
  fromDate: Date;
  toDate: Date;
  fromIso: string;
  toIso: string;
}): Promise<{ rows: AccountingLedgerRow[]; summary: AccountingLedgerSummary }> => {
  const transactions = await prisma.transaction.findMany({
    where: {
      state: { in: [TransactionState.FUNDS_RELEASED, TransactionState.REFUNDED] },
      updatedAt: {
        gte: params.fromDate,
        lte: params.toDate,
      },
    },
    orderBy: { updatedAt: 'asc' },
    take: MAX_ACCOUNTING_EXPORT_ROWS + 1,
    select: {
      id: true,
      state: true,
      paymentGateway: true,
      amount: true,
      grossAmount: true,
      platformFee: true,
      taxFeeAmount: true,
      sellerPayout: true,
      sellerFinalAmount: true,
      createdAt: true,
      updatedAt: true,
      store: { select: { name: true } },
      product: { select: { store: { select: { name: true } } } },
      seller: { select: { name: true, email: true } },
      shipment: { select: { shippingCost: true } },
      history: {
        where: {
          newState: {
            in: [
              TransactionState.PAID_HELD,
              TransactionState.FUNDS_RELEASED,
              TransactionState.REFUNDED,
            ],
          },
        },
        orderBy: { createdAt: 'asc' },
        select: { newState: true, createdAt: true },
      },
    },
  });

  const truncated = transactions.length > MAX_ACCOUNTING_EXPORT_ROWS;
  const bounded = truncated ? transactions.slice(0, MAX_ACCOUNTING_EXPORT_ROWS) : transactions;
  const rows = bounded.map(mapTransactionToAccountingRow);
  const summary = computeAccountingSummary(rows, {
    from: params.fromIso,
    to: params.toIso,
    truncated,
  });

  return { rows, summary };
};

const ACCOUNTING_HEADERS = [
  'ID Orden',
  'Código',
  'Estado',
  'Pasarela',
  'Tienda',
  'Vendedor',
  'Fecha Acreditación (UTC)',
  'Fecha Liberación / Cierre (UTC)',
  'Bruto Cobrado (ARS)',
  'Comisión Plataforma 5% (ARS)',
  'Cargo Servicio / IVA (ARS)',
  'Envío Neo Mandados Recaudado (ARS)',
  'Neto Transferido Vendedor (ARS)',
  'Reembolso (ARS)',
];

const escapeCsvField = (value: string | number): string => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value.toFixed(2) : '0.00';
  }
  const safe = sanitizeSpreadsheetCell(value);
  const escaped = safe.replace(/"/g, '""');
  return `"${escaped}"`;
};

export const buildAccountingCsv = (rows: AccountingLedgerRow[]): string => {
  const lines: string[] = [ACCOUNTING_HEADERS.map((h) => escapeCsvField(h)).join(',')];

  for (const row of rows) {
    lines.push(
      [
        escapeCsvField(row.orderId),
        escapeCsvField(row.orderCode),
        escapeCsvField(row.state),
        escapeCsvField(row.paymentGateway),
        escapeCsvField(row.storeName),
        escapeCsvField(row.sellerName),
        escapeCsvField(row.accreditedAt),
        escapeCsvField(row.releasedOrClosedAt),
        escapeCsvField(row.grossAmount),
        escapeCsvField(row.platformCommission5Pct),
        escapeCsvField(row.serviceTaxAmount),
        escapeCsvField(row.neoMandadosShippingCost),
        escapeCsvField(row.sellerNetPayout),
        escapeCsvField(row.refundedAmount),
      ].join(',')
    );
  }

  // BOM UTF-8 para apertura directa con tildes en Microsoft Excel
  return `\uFEFF${lines.join('\r\n')}`;
};

export const buildAccountingXlsxBuffer = (
  rows: AccountingLedgerRow[],
  summary: AccountingLedgerSummary
): Buffer => {
  const operationsMatrix: Array<Array<string | number>> = [
    ACCOUNTING_HEADERS,
    ...rows.map((r) => [
      r.orderId,
      r.orderCode,
      r.state,
      r.paymentGateway,
      r.storeName,
      r.sellerName,
      r.accreditedAt,
      r.releasedOrClosedAt,
      r.grossAmount,
      r.platformCommission5Pct,
      r.serviceTaxAmount,
      r.neoMandadosShippingCost,
      r.sellerNetPayout,
      r.refundedAmount,
    ]),
  ];

  const summaryMatrix: Array<Array<string | number>> = [
    ['Indicador Contable SAS', 'Valor'],
    ['Período Desde', summary.from],
    ['Período Hasta', summary.to],
    ['Operaciones Totales', summary.totalOperations],
    ['Órdenes Liquidadas (FUNDS_RELEASED)', summary.releasedCount],
    ['Órdenes Reembolsadas (REFUNDED)', summary.refundedCount],
    ['Bruto Cobrado (ARS)', summary.totalGrossCharged],
    ['Comisión Plataforma 5% (ARS)', summary.totalPlatformCommission5Pct],
    ['Cargo de Servicio / IVA (ARS)', summary.totalServiceTax],
    ['Logística Neo Mandados Recaudada (ARS)', summary.totalNeoMandadosShipping],
    ['Neto Transferido a Vendedores (ARS)', summary.totalSellerNetPayout],
    ['Total Reembolsos (ARS)', summary.totalRefunded],
  ];

  return buildXlsxWorkbookBuffer(
    [
      { name: 'Operaciones', rows: operationsMatrix },
      { name: 'Resumen_SAS', rows: summaryMatrix },
    ],
    sanitizeSpreadsheetCell
  );
};