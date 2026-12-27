import { Router } from 'express';
import { z } from 'zod';
import { AppConfig } from '../../config';
import { IDatabaseRepository } from '../../infra/db';
import { ILocationStore } from '../../infra/location';
import { RealtimeBroker } from '../../infra/realtime/broker';
import { createAuthMiddleware } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { DispatchWorker } from '../dispatch/worker';
import { calculateEtaSeconds } from '../orders/eta';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_kmh: z.number().min(0).max(150).optional(),
  timestamp: z.number().optional(),
});

export function createRidersRouter(
  db: IDatabaseRepository,
  locationStore: ILocationStore,
  broker: RealtimeBroker,
  dispatchWorker: DispatchWorker,
  cfg: AppConfig
): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(cfg.jwtSecret);

  router.get('/', requireAuth, async (_req, res, next) => {
    try {
      const ttlMs = cfg.riderOfflineSeconds * 1000;
      const now = Date.now();
      const riders = await db.listUsersByRole('rider');
      const result = await Promise.all(
        riders.map(async (r) => {
          const loc = await locationStore.getLocation(r.id);
          const online = loc ? now - loc.updated_at <= ttlMs : false;
          return {
            id: r.id,
            name: r.name,
            email: r.email,
            capacity: r.capacity,
            active_orders: r.active_orders,
            online,
            location: loc,
          };
        })
      );
      res.json({ riders: result });
    } catch (err) {
      next(err);
    }
  });

  // M3: High-frequency rider location ingestion (pings every 5s)
  router.post('/:id/location', requireAuth, async (req, res, next) => {
    try {
      const riderId = String(req.params.id);
      if (req.user!.role !== 'admin' && (req.user!.role !== 'rider' || req.user!.sub !== riderId)) {
        throw new AppError(403, 'FORBIDDEN', 'You can only update your own rider location');
      }

      const rider = await db.getUserById(riderId);
      if (!rider || rider.role !== 'rider') {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
      }

      const body = locationSchema.parse(req.body ?? {});
      const ts = body.timestamp ?? Date.now();
      const loc = await locationStore.upsertLocation(
        riderId,
        body.lat,
        body.lng,
        body.heading ?? null,
        body.speed_kmh ?? null,
        ts
      );

      // Broadcast to ops dashboard live map
      broker.publishOps({
        type: 'ops_rider_location',
        rider_id: riderId,
        lat: loc.lat,
        lng: loc.lng,
        heading: loc.heading,
        speed_kmh: loc.speed_kmh,
        online: true,
        timestamp: ts,
      });

      // M5: Recompute ETA & stream live location event for all active orders assigned to this rider
      const activeOrders = await db.listActiveOrdersForRider(riderId);
      const updatedEtas: Array<{ order_id: string; eta_seconds: number | null }> = [];
      for (const order of activeOrders) {
        const eta = calculateEtaSeconds(order, loc);
        if (eta !== null) {
          await db.updateOrderEta(order.id, eta, ts);
        }
        updatedEtas.push({ order_id: order.id, eta_seconds: eta });
        broker.publishOrder(order.id, {
          type: 'location',
          order_id: order.id,
          rider_id: riderId,
          lat: loc.lat,
          lng: loc.lng,
          heading: loc.heading,
          speed_kmh: loc.speed_kmh,
          eta_seconds: eta,
          timestamp: ts,
        });
      }

      res.json({
        ok: true,
        rider_id: riderId,
        location: loc,
        online: true,
        active_orders_updated: updatedEtas,
      });
    } catch (err) {
      next(err);
    }
  });

  // Automated test hook: GET /api/riders/:id/offers
  // Must return { "offers": [{ "offer_id", "order_id", ... }] }
  router.get('/:id/offers', requireAuth, async (req, res, next) => {
    try {
      const riderId = String(req.params.id);
      if (req.user!.role !== 'admin' && (req.user!.role !== 'rider' || req.user!.sub !== riderId)) {
        throw new AppError(403, 'FORBIDDEN', 'You can only view your own dispatch offers');
      }

      const now = Date.now();
      const offers = await db.listPendingOffersForRider(riderId, now);
      res.json({
        offers: offers.map((o) => ({
          offer_id: o.id,
          order_id: o.order_id,
          rider_id: o.rider_id,
          status: o.status,
          distance_km: o.distance_km,
          batched: Boolean(o.batched),
          surge_multiplier: o.surge_multiplier,
          attempt_number: o.attempt_number,
          expires_at: o.expires_at,
          seconds_remaining: Math.max(0, Math.ceil((o.expires_at - now) / 1000)),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  // M4: Atomic offer acceptance — safe under parallel dispatch
  router.post('/:id/offers/:offerId/accept', requireAuth, async (req, res, next) => {
    try {
      const riderId = String(req.params.id);
      const offerId = String(req.params.offerId);
      if (req.user!.role !== 'admin' && (req.user!.role !== 'rider' || req.user!.sub !== riderId)) {
        throw new AppError(403, 'FORBIDDEN', 'You can only accept your own dispatch offers');
      }

      const now = Date.now();
      const result = await db.acceptOffer(offerId, riderId, now);

      if (!result.ok) {
        if (result.code === 'OFFER_EXPIRED') {
          // Ensure timed-out order cascades to next rider
          const offer = await db.getOfferById(offerId);
          if (offer) {
            await dispatchWorker.enqueueOrderDispatch(offer.order_id, {
              attempt: offer.attempt_number + 1,
              excludedRiderIds: [offer.rider_id],
              reason: 'offer_expired_on_accept',
            });
          }
          throw new AppError(409, 'OFFER_EXPIRED', result.message);
        }
        const status =
          result.code === 'OFFER_NOT_FOUND'
            ? 404
            : result.code === 'WRONG_RIDER'
              ? 403
              : 409;
        throw new AppError(status, result.code, result.message);
      }

      const loc = await locationStore.getLocation(riderId);
      const eta = calculateEtaSeconds(result.order, loc);
      if (eta !== null) {
        await db.updateOrderEta(result.order.id, eta, now);
        result.order.eta_seconds = eta;
      }

      broker.publishOrder(result.order.id, {
        type: 'status',
        order_id: result.order.id,
        status: result.order.status,
        previous_status: result.order.status,
        rider_id: riderId,
        eta_seconds: eta,
        note: `Rider ${riderId} assigned`,
        timestamp: now,
      });

      broker.publishOps({
        type: 'ops_activity',
        level: 'success',
        category: 'dispatch',
        message: `Rider ${riderId} accepted order ${result.order.id.slice(0, 8)} (${result.rider.active_orders}/${result.rider.capacity} load${result.offer.batched ? ', BATCH' : ''})`,
        order_id: result.order.id,
        rider_id: riderId,
        timestamp: now,
      });

      res.json({
        ok: true,
        offer_id: result.offer.id,
        order_id: result.order.id,
        rider_id: riderId,
        order_status: result.order.status,
        eta_seconds: eta,
        batched: Boolean(result.offer.batched),
        rider_capacity: {
          active_orders: result.rider.active_orders,
          capacity: result.rider.capacity,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/offers/:offerId/reject', requireAuth, async (req, res, next) => {
    try {
      const riderId = String(req.params.id);
      const offerId = String(req.params.offerId);
      if (req.user!.role !== 'admin' && (req.user!.role !== 'rider' || req.user!.sub !== riderId)) {
        throw new AppError(403, 'FORBIDDEN', 'You can only reject your own dispatch offers');
      }

      const now = Date.now();
      const result = await db.rejectOffer(offerId, riderId, now);
      if (!result.ok) {
        const status =
          result.code === 'OFFER_NOT_FOUND'
            ? 404
            : result.code === 'WRONG_RIDER'
              ? 403
              : 409;
        throw new AppError(status, result.code, result.message);
      }

      // Immediately cascade to next nearest eligible rider
      await dispatchWorker.enqueueOrderDispatch(result.offer.order_id, {
        attempt: result.offer.attempt_number + 1,
        excludedRiderIds: [riderId],
        reason: 'offer_rejected',
      });

      broker.publishOps({
        type: 'ops_activity',
        level: 'warn',
        category: 'dispatch',
        message: `Rider ${riderId} rejected offer ${offerId.slice(0, 8)} — cascading order ${result.offer.order_id.slice(0, 8)}`,
        order_id: result.offer.order_id,
        rider_id: riderId,
        timestamp: now,
      });

      res.json({ ok: true, offer_id: result.offer.id, status: 'REJECTED' });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
