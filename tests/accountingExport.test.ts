// tests/accountingExport.test.ts
import { describe, expect, it } from 'vitest';
import { TransactionState } from '@prisma/client';
import {
  buildAccountingCsv,
  buildAccountingXlsxBuffer,
  computeAccountingSummary,
  mapTransactionToAccountingRow,
  parseAccountingDateRange,
  sanitizeSpreadsheetCell,
} from '../src/services/accountingExportService';

describe('Brief #069 — Exportación Contable SAS (CSV / XLSX)', () => {
  it('neutraliza prefijos peligrosos contra CSV / Excel Formula Injection', () => {
    expect(sanitizeSpreadsheetCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(sanitizeSpreadsheetCell('+cmd|\' /C calc\'!A0')).toBe("'+cmd|' /C calc'!A0");
    expect(sanitizeSpreadsheetCell('-2+3')).toBe("'-2+3");
    expect(sanitizeSpreadsheetCell('@HYPERLINK("http://evil")')).toBe('\'@HYPERLINK("http://evil")');
    expect(sanitizeSpreadsheetCell('   =1+1')).toBe("'=1+1");
    expect(sanitizeSpreadsheetCell('Tienda Posadas SRL')).toBe('Tienda Posadas SRL');
  });

  it('valida rangos de fecha y rechaza ventanas mayores a 93 días o invertidas', () => {
    const valid = parseAccountingDateRange('2026-10-01', '2026-12-15');
    expect(valid.ok).toBe(true);

    const inverted = parseAccountingDateRange('2026-12-20', '2026-12-01');
    expect(inverted.ok).toBe(false);

    const tooWide = parseAccountingDateRange('2026-01-01', '2026-12-31');
    expect(tooWide.ok).toBe(false);

    const malformed = parseAccountingDateRange('fecha-mala', '2026-12-15');
    expect(malformed.ok).toBe(false);
  });

  it('calcula correctamente métricas contables SAS y separa liquidaciones de reembolsos', () => {
    const releasedRow = mapTransactionToAccountingRow({
      id: 'tx-released-0001',
      state: TransactionState.FUNDS_RELEASED,
      paymentGateway: 'MERCADO_PAGO',
      amount: 10000,
      grossAmount: 11605,
      platformFee: 500,
      taxFeeAmount: 105,
      sellerPayout: 9500,
      sellerFinalAmount: 9500,
      createdAt: new Date('2026-12-10T10:00:00Z'),
      updatedAt: new Date('2026-12-11T15:00:00Z'),
      store: { name: '=MaliciousStore' },
      seller: { name: 'Comercio Posadas', email: 'vendedor@test.com' },
      shipment: { shippingCost: 1000 },
      history: [
        { newState: TransactionState.PAID_HELD, createdAt: new Date('2026-12-10T10:05:00Z') },
        { newState: TransactionState.FUNDS_RELEASED, createdAt: new Date('2026-12-11T14:55:00Z') },
      ],
    });

    const refundedRow = mapTransactionToAccountingRow({
      id: 'tx-refunded-0002',
      state: TransactionState.REFUNDED,
      paymentGateway: 'BIND',
      amount: 5000,
      grossAmount: 5000,
      platformFee: 250,
      taxFeeAmount: 52.5,
      sellerPayout: 4750,
      sellerFinalAmount: 4750,
      createdAt: new Date('2026-12-12T10:00:00Z'),
      updatedAt: new Date('2026-12-12T12:00:00Z'),
      store: { name: 'Tienda Normal' },
      seller: { name: 'Otro Comercio', email: 'otro@test.com' },
      shipment: { shippingCost: 800 },
      history: [],
    });

    expect(releasedRow.storeName).toBe("'=MaliciousStore");
    expect(refundedRow.platformCommission5Pct).toBe(0);
    expect(refundedRow.sellerNetPayout).toBe(0);
    expect(refundedRow.refundedAmount).toBe(5000);

    const summary = computeAccountingSummary([releasedRow, refundedRow], {
      from: '2026-12-01',
      to: '2026-12-15',
      truncated: false,
    });

    expect(summary.totalOperations).toBe(2);
    expect(summary.releasedCount).toBe(1);
    expect(summary.refundedCount).toBe(1);
    expect(summary.totalGrossCharged).toBe(16605);
    expect(summary.totalPlatformCommission5Pct).toBe(500);
    expect(summary.totalServiceTax).toBe(105);
    expect(summary.totalNeoMandadosShipping).toBe(1000);
    expect(summary.totalSellerNetPayout).toBe(9500);
    expect(summary.totalRefunded).toBe(5000);

    const csv = buildAccountingCsv([releasedRow, refundedRow]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain(`"'=MaliciousStore"`);

    const xlsxBuf = buildAccountingXlsxBuffer([releasedRow, refundedRow], summary);
    expect(Buffer.isBuffer(xlsxBuf)).toBe(true);
    // Firma ZIP estándar de archivos .xlsx (PK\x03\x04)
    expect(xlsxBuf[0]).toBe(0x50);
    expect(xlsxBuf[1]).toBe(0x4b);
    expect(xlsxBuf[2]).toBe(0x03);
    expect(xlsxBuf[3]).toBe(0x04);
  });
});