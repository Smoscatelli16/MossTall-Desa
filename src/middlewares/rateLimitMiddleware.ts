// src/middlewares/rateLimitMiddleware.ts
import { Request, Response, NextFunction } from 'express';

interface RateBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  keyExtractor?: (req: Request) => string | null;
  errorMessage?: string;
}

const getClientIp = (req: Request): string => {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
};

export const createRateLimiter = (options: RateLimitOptions) => {
  const buckets = new Map<string, RateBucket>();
  let lastSweep = Date.now();

  const sweepExpired = (now: number) => {
    if (now - lastSweep < 60_000) return;
    lastSweep = now;
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) {
        buckets.delete(key);
      }
    }
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    sweepExpired(now);

    const ip = getClientIp(req);
    const customSuffix = options.keyExtractor ? options.keyExtractor(req) : null;
    const compositeKey = `${options.keyPrefix}:${ip}${customSuffix ? `:${customSuffix}` : ''}`;

    const existing = buckets.get(compositeKey);
    if (!existing || existing.resetAt <= now) {
      buckets.set(compositeKey, {
        count: 1,
        resetAt: now + options.windowMs,
      });
      next();
      return;
    }

    if (existing.count >= options.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error:
          options.errorMessage ||
          'Demasiadas solicitudes en poco tiempo. Esperá unos instantes e intentá nuevamente.',
      });
      return;
    }

    existing.count += 1;
    next();
  };
};