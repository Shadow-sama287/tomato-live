import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { AppConfig } from '../../config';
import { IDatabaseRepository } from '../../infra/db';
import { createAuthMiddleware, signToken } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { PublicUser, UserRecord } from '../../types/domain';

export function toPublicUser(u: UserRecord): PublicUser {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    lat: u.lat,
    lng: u.lng,
    capacity: u.capacity,
    active_orders: u.active_orders,
  };
}

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).default('customer'),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function createAuthRouter(db: IDatabaseRepository, cfg: AppConfig): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(cfg.jwtSecret);

  router.post('/register', async (req, res, next) => {
    try {
      const body = registerSchema.parse(req.body);
      const existing = await db.getUserByEmail(body.email);
      if (existing) {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
      }

      const passwordHash = await bcrypt.hash(body.password, 8);
      const user = await db.createUser({
        id: uuidv4(),
        email: body.email.toLowerCase(),
        name: body.name,
        role: body.role,
        password_hash: passwordHash,
        lat: body.lat ?? (body.role === 'restaurant' ? 12.9716 : null),
        lng: body.lng ?? (body.role === 'restaurant' ? 77.5946 : null),
        capacity: body.role === 'rider' ? (body.capacity ?? cfg.defaultRiderCapacity) : 0,
        active_orders: 0,
        created_at: Date.now(),
      });

      const token = signToken(
        { sub: user.id, role: user.role, email: user.email, name: user.name },
        cfg.jwtSecret,
        cfg.jwtExpiresIn
      );

      res.status(201).json({ user: toPublicUser(user), token });
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', async (req, res, next) => {
    try {
      const body = loginSchema.parse(req.body);
      const user = await db.getUserByEmail(body.email);
      if (!user) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }
      const match = await bcrypt.compare(body.password, user.password_hash);
      if (!match) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const token = signToken(
        { sub: user.id, role: user.role, email: user.email, name: user.name },
        cfg.jwtSecret,
        cfg.jwtExpiresIn
      );

      res.json({ user: toPublicUser(user), token });
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', requireAuth, async (req, res, next) => {
    try {
      const user = await db.getUserById(req.user!.sub);
      if (!user) {
        throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
      }
      res.json({ user: toPublicUser(user) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
