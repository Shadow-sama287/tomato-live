import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { AppConfig } from '../../config';
import { IDatabaseRepository } from '../../infra/db';
import { ILocationStore } from '../../infra/location';
import { signToken } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(200).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(20).optional(),
});

// Precomputed dummy hash for fast eval actor creation (avoids 200x bcrypt CPU hit)
const EVAL_PASSWORD_HASH = '$2a$08$invalidhashplaceholderforevalactorsonly000000000000000000';

export function createEvalRouter(
  db: IDatabaseRepository,
  locationStore: ILocationStore,
  cfg: AppConfig
): Router {
  const router = Router();

  router.post('/actors', async (req, res, next) => {
    try {
      if (!cfg.enableEvalEndpoints) {
        throw new AppError(403, 'EVAL_DISABLED', 'Eval endpoints are disabled in this environment');
      }

      const body = evalActorsSchema.parse(req.body ?? {});
      const capacity = body.rider_capacity ?? cfg.defaultRiderCapacity;
      const now = Date.now();
      const batchTag = uuidv4().slice(0, 8);

      const riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> = [];
      const restaurants: Array<{ id: string; token: string; lat: number; lng: number }> = [];
      const customers: Array<{ id: string; token: string }> = [];

      const jitter = (scale = 0.015) => (Math.random() - 0.5) * 2 * scale;

      for (let i = 0; i < body.riders; i++) {
        const id = `eval-rider-${batchTag}-${i}`;
        const email = `${id}@eval.tomato.live`;
        const name = `Eval Rider ${i + 1}`;
        const lat = Number((body.near.lat + jitter(0.018)).toFixed(6));
        const lng = Number((body.near.lng + jitter(0.018)).toFixed(6));

        await db.createUser({
          id,
          email,
          name,
          role: 'rider',
          password_hash: EVAL_PASSWORD_HASH,
          lat,
          lng,
          capacity,
          active_orders: 0,
          created_at: now,
        });
        await locationStore.upsertLocation(id, lat, lng, Math.round(Math.random() * 360), 22, now);

        const token = signToken(
          { sub: id, role: 'rider', email, name },
          cfg.jwtSecret,
          cfg.jwtExpiresIn
        );
        riders.push({ id, token, capacity, lat, lng });
      }

      for (let i = 0; i < body.restaurants; i++) {
        const id = `eval-rest-${batchTag}-${i}`;
        const email = `${id}@eval.tomato.live`;
        const name = `Eval Restaurant ${i + 1}`;
        const lat = Number((body.near.lat + jitter(0.008)).toFixed(6));
        const lng = Number((body.near.lng + jitter(0.008)).toFixed(6));

        await db.createUser({
          id,
          email,
          name,
          role: 'restaurant',
          password_hash: EVAL_PASSWORD_HASH,
          lat,
          lng,
          capacity: 0,
          active_orders: 0,
          created_at: now,
        });

        const token = signToken(
          { sub: id, role: 'restaurant', email, name },
          cfg.jwtSecret,
          cfg.jwtExpiresIn
        );
        restaurants.push({ id, token, lat, lng });
      }

      for (let i = 0; i < body.customers; i++) {
        const id = `eval-cust-${batchTag}-${i}`;
        const email = `${id}@eval.tomato.live`;
        const name = `Eval Customer ${i + 1}`;
        const lat = Number((body.near.lat + jitter(0.016)).toFixed(6));
        const lng = Number((body.near.lng + jitter(0.016)).toFixed(6));

        await db.createUser({
          id,
          email,
          name,
          role: 'customer',
          password_hash: EVAL_PASSWORD_HASH,
          lat,
          lng,
          capacity: 0,
          active_orders: 0,
          created_at: now,
        });

        const token = signToken(
          { sub: id, role: 'customer', email, name },
          cfg.jwtSecret,
          cfg.jwtExpiresIn
        );
        customers.push({ id, token });
      }

      res.status(201).json({ riders, restaurants, customers });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
