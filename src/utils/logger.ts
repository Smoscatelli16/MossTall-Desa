// src/utils/logger.ts
import { NextFunction, Request, Response } from 'express';

type LogLevel = 'info' | 'warn' | 'error';

const emitStructuredLog = (
  level: LogLevel,
  event: string,
  meta?: Record<string, unknown>
): void => {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(meta ? meta : {}),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
};

export const logInfo = (event: string, meta?: Record<string, unknown>): void =>
  emitStructuredLog('info', event, meta);

export const logWarn = (event: string, meta?: Record<string, unknown>): void =>
  emitStructuredLog('warn', event, meta);

export const logError = (
  event: string,
  error: unknown,
  meta?: Record<string, unknown>
): void => {
  const errObj = error instanceof Error ? error : null;
  emitStructuredLog('error', event, {
    ...meta,
    errorName: errObj?.name || typeof error,
    errorMessage: errObj?.message || String(error),
    ...(process.env.NODE_ENV !== 'production' && errObj?.stack ? { stack: errObj.stack } : {}),
  });
};

export const globalErrorHandler = (
  err: any,
  req: Request,
  res: Response,
  _next: NextFunction
): void => {
  logError('http_unhandled_error', err, {
    method: req.method,
    path: req.originalUrl,
    status: err?.status || err?.statusCode || 500,
  });

  if (res.headersSent) return;
  const status =
    typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(status).json({
    error: status >= 500 ? 'Error interno del servidor.' : err?.message || 'Solicitud inválida.',
  });
};

export const registerProcessErrorHandlers = (): void => {
  process.on('unhandledRejection', (reason) => {
    logError('process_unhandled_rejection', reason);
  });

  process.on('uncaughtException', (err) => {
    logError('process_uncaught_exception', err);
  });
};