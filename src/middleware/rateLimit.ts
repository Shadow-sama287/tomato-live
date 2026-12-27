import { Request, Response, NextFunction } from 'express';
import { sendError } from './errorHandler';

interface WindowEntry {
  timestamps: number[];
}

export interface RateLimitOptions {
  enabled: boolean;
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  keyFn?: (req: Request) => string;
}

export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, WindowEntry>();
  let callCount = 0;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!options.enabled) {
      return next();
    }

    const now = Date.now();
    const rawKey = options.keyFn
      ? options.keyFn(req)
      : req.user?.sub || req.ip || req.socket.remoteAddress || 'anon';
    const key = `${options.keyPrefix}:${rawKey}`;

    let entry = buckets.get(key);
    if (!entry) {
      entry = { timestamps: [] };
      buckets.set(key, entry);
    }

    const cutoff = now - options.windowMs;
    while (entry.timestamps.length > 0 && entry.timestamps[0] <= cutoff) {
      entry.timestamps.shift();
    }

    const remaining = Math.max(0, options.maxRequests - entry.timestamps.length);
    const resetUnix = Math.ceil((now + options.windowMs) / 1000);

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Reset', String(resetUnix));

    if (entry.timestamps.length >= options.maxRequests) {
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(Math.ceil(options.windowMs / 1000)));
      sendError(
        res,
        429,
        'RATE_LIMITED',
        'Too many requests. Please slow down and retry.',
        req.requestId ?? 'unknown',
        { limit: options.maxRequests, window_ms: options.windowMs }
      );
      return;
    }

    entry.timestamps.push(now);
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, remaining - 1)));

    // Periodic lazy pruning
    callCount++;
    if (callCount % 500 === 0) {
      for (const [k, v] of buckets.entries()) {
        if (v.timestamps.length === 0 || v.timestamps[v.timestamps.length - 1] <= cutoff) {
          buckets.delete(k);
        }
      }
    }

    next();
  };
}
