// src/services/accountingExportService.ts
import zlib from 'zlib';
import { TransactionState } from '@prisma/client';
import prisma from '../lib/prisma';
import { round2 } from '../utils/checkoutCalculator';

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

// --- GENERADOR NATIVO OOXML (.XLSX) SIN DEPENDENCIAS EXTERNAS ---

const escapeXml = (raw: string): string => {
  const amp = String.fromCharCode(38);
  const map: Record<string, string> = {
    [amp]: amp + 'amp;',
    [String.fromCharCode(60)]: amp + 'lt;',
    [String.fromCharCode(62)]: amp + 'gt;',
    [String.fromCharCode(34)]: amp + 'quot;',
    [String.fromCharCode(39)]: amp + 'apos;',
  };
  return raw.replace(/[&<>"']/g, (ch) => map[ch] || ch);
};

const columnIndexToLetters = (colIndex: number): string => {
  let n = colIndex + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
};

const buildWorksheetXml = (matrix: Array<Array<string | number>>): string => {
  const rowsXml = matrix
    .map((cells, rowIdx) => {
      const rowNum = rowIdx + 1;
      const cellsXml = cells
        .map((val, colIdx) => {
          const ref = `${columnIndexToLetters(colIdx)}${rowNum}`;
          if (typeof val === 'number' && Number.isFinite(val)) {
            return `<c r="${ref}" t="n"><v>${val.toFixed(2)}</v></c>`;
          }
          const safeText = escapeXml(sanitizeSpreadsheetCell(val));
          return `<c r="${ref}" t="inlineStr"><is><t>${safeText}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowNum}">${cellsXml}</row>`;
    })
    .join('');

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${rowsXml}</sheetData>` +
    '</worksheet>'
  );
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const computeCrc32 = (buf: Buffer): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const createZipArchive = (entries: Array<{ name: string; content: Buffer }>): Buffer => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.content;
    const compressed = zlib.deflateRawSync(uncompressed);
    const crc = computeCrc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, eocd]);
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

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '</Types>';

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    '<sheet name="Operaciones" sheetId="1" r:id="rId1"/>' +
    '<sheet name="Resumen_SAS" sheetId="2" r:id="rId2"/>' +
    '</sheets>' +
    '</workbook>';

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
    '</Relationships>';

  return createZipArchive([
    { name: '[Content_Types].xml', content: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', content: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', content: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', content: Buffer.from(workbookRelsXml, 'utf8') },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: Buffer.from(buildWorksheetXml(operationsMatrix), 'utf8'),
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      content: Buffer.from(buildWorksheetXml(summaryMatrix), 'utf8'),
    },
  ]);
};