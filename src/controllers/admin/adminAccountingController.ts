// src/controllers/admin/adminAccountingController.ts
import { Response } from 'express';
import { AuthRequest } from '../../middlewares/authMiddleware';
import { extractRequestIp, recordAdminAuditLog } from '../../services/adminAuditService';
import {
  buildAccountingCsv,
  buildAccountingXlsxBuffer,
  fetchAccountingLedger,
  parseAccountingDateRange,
} from '../../services/accountingExportService';

export const getAccountingSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const adminId = req.userId;
    if (!adminId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const range = parseAccountingDateRange(req.query.from, req.query.to);
    if (!range.ok) {
      res.status(400).json({ error: range.error });
      return;
    }

    const { summary, rows } = await fetchAccountingLedger(range);

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      summary,
      previewRows: rows.slice(0, 20),
    });
  } catch (error) {
    console.error('❌ [AdminAccountingController]: Error en getAccountingSummary:', error);
    res.status(500).json({ error: 'Error interno al consultar el resumen contable.' });
  }
};

export const exportAccountingReport = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const adminId = req.userId;
    if (!adminId) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    const rawFormat = String(req.query.format || 'csv').trim().toLowerCase();
    if (rawFormat !== 'csv' && rawFormat !== 'xlsx') {
      res.status(400).json({ error: 'Formato inválido. Permitido: csv o xlsx.' });
      return;
    }

    const range = parseAccountingDateRange(req.query.from, req.query.to);
    if (!range.ok) {
      res.status(400).json({ error: range.error });
      return;
    }

    const { rows, summary } = await fetchAccountingLedger(range);

    await recordAdminAuditLog({
      adminId,
      action: 'ACCOUNTING_EXPORT',
      entityType: 'ACCOUNTING_REPORT',
      entityId: `${range.fromIso}_${range.toIso}_${rawFormat}`,
      newState: rawFormat.toUpperCase(),
      note: `Operaciones: ${summary.totalOperations} | Bruto: $${summary.totalGrossCharged} | Comisión 5%: $${summary.totalPlatformCommission5Pct} | Reembolsos: $${summary.totalRefunded}`,
      ipAddress: extractRequestIp(req),
    });

    const filename = `mission-vende-contable-${range.fromIso}-a-${range.toIso}.${rawFormat}`;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    if (rawFormat === 'xlsx') {
      const xlsxBuffer = buildAccountingXlsxBuffer(rows, summary);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.status(200).send(xlsxBuffer);
      return;
    }

    const csvContent = buildAccountingCsv(rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.status(200).send(csvContent);
  } catch (error) {
    console.error('❌ [AdminAccountingController]: Error en exportAccountingReport:', error);
    res.status(500).json({ error: 'Error interno al generar la exportación contable.' });
  }
};