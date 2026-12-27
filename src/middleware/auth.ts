import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { AuthPayload, Role } from '../types/domain';
import { AppError } from './errorHandler';

export function signToken(payload: AuthPayload, secret: string, expiresIn: string): string {
  return jwt.sign(payload, secret, {
    expiresIn: expiresIn as jwt.SignOptions['expiresIn'],
  });
}

export function verifyToken(token: string, secret: string): AuthPayload {
  try {
    const decoded = jwt.verify(token, secret) as AuthPayload;
    if (!decoded || !decoded.sub || !decoded.role) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid token payload');
    }
    return decoded;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
  }
}

export function extractToken(req: Request): string | null {
  const header = req.header('Authorization');
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    if (token) return token;
  }
  const queryToken = req.query.token;
  if (typeof queryToken === 'string' && queryToken.trim().length > 0) {
    return queryToken.trim();
  }
  return null;
}

export function createAuthMiddleware(jwtSecret: string) {
  function requireAuth(req: Request, _res: Response, next: NextFunction): void {
    const token = extractToken(req);
    if (!token) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication token required'));
    }
    try {
      req.user = verifyToken(token, jwtSecret);
      next();
    } catch (err) {
      next(err);
    }
  }

  function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
    const token = extractToken(req);
    if (!token) return next();
    try {
      req.user = verifyToken(token, jwtSecret);
    } catch {
      // Ignore invalid optional tokens
    }
    next();
  }

  function requireRoles(...roles: Role[]) {
    return (req: Request, _res: Response, next: NextFunction): void => {
      if (!req.user) {
        return next(new AppError(401, 'UNAUTHORIZED', 'Authentication token required'));
      }
      if (!roles.includes(req.user.role)) {
        return next(
          new AppError(
            403,
            'FORBIDDEN',
            `Role '${req.user.role}' is not permitted for this action. Required: ${roles.join(', ')}`
          )
        );
      }
      next();
    };
  }

  return { requireAuth, optionalAuth, requireRoles };
}
