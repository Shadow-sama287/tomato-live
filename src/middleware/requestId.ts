import { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      rawBody?: Buffer;
      user?: {
        sub: string;
        role: 'customer' | 'restaurant' | 'rider' | 'admin';
        email: string;
        name: string;
      };
    }
  }
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('X-Request-Id');
  const id = incoming && incoming.trim().length > 0 ? incoming.trim() : uuidv4();
  req.requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
}
