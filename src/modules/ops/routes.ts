import { Router } from 'express';
import crypto from 'node:crypto';
import { AppConfig } from '../../config';
import { IDatabaseRepository } from '../../infra/db';
import { ILocationStore } from '../../infra/location';
import { IDispatchQueue } from '../../infra/queue';
import { RealtimeBroker } from '../../infra/realtime/broker';
import { createAuthMiddleware } from '../../middleware/auth';
import { SurgeService } from '../dispatch/surge';
import { DispatchWorker } from '../dispatch/worker';
import { OrderService, serializeOrder } from '../orders/service';
import { calculateEtaSeconds } from '../orders/eta';
import { SupportTools } from '../support/tools';

export function createOpsRouter(
  db: IDatabaseRepository,
  locationStore: ILocationStore,
  queue: IDispatchQueue,
  broker: RealtimeBroker,
  surgeService: SurgeService,
  dispatchWorker: DispatchWorker,
  orderService: OrderService,
  cfg: AppConfig
): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(cfg.jwtSecret);
  const supportTools = new SupportTools(db, locationStore, cfg.riderOfflineSeconds * 1000);

  router.get('/overview', requireAuth, async (_req, res, next) => {
    try {
      const ttlMs = cfg.riderOfflineSeconds * 1000;
      const now = Date.now();
      const [
        statusCounts,
        restaurants,
        riders,
        onlineLocs,
        doubleAssignments,
        capacityViolations,
        queueDepth,
        surgeZones,
        orders,
      ] = await Promise.all([
        db.getOrderStatusCounts(),
        db.listUsersByRole('restaurant'),
        db.listUsersByRole('rider'),
        locationStore.getAllOnline(ttlMs, now),
        db.countDoubleAssignments(),
        db.countCapacityViolations(),
        queue.size(),
        surgeService.getZonesSnapshot(),
        db.listOrders({ limit: 80 }),
      ]);

      const onlineIds = new Set(onlineLocs.map((l) => l.rider_id));
      const locMap = new Map(onlineLocs.map((l) => [l.rider_id, l]));

      res.json({
        drivers: {
          database: db.driver,
          location_store: locationStore.driver,
          queue: queue.driver,
          realtime: broker.driver,
        },
        kpis: {
          total_orders: Object.values(statusCounts).reduce((a, b) => a + b, 0),
          status_counts: statusCounts,
          online_riders: onlineIds.size,
          total_riders: riders.length,
          busy_riders: riders.filter((r) => r.active_orders > 0).length,
          queue_depth: queueDepth,
          double_assignments: doubleAssignments,
          capacity_violations: capacityViolations,
          peak_surge: surgeZones[0]?.surge_multiplier ?? 1.0,
          batched_orders: orders.filter((o) => Boolean(o.batched)).length,
        },
        restaurants: restaurants.map((r) => ({
          id: r.id,
          name: r.name,
          lat: r.lat,
          lng: r.lng,
        })),
        riders: riders.map((r) => {
          const loc = locMap.get(r.id) ?? null;
          return {
            id: r.id,
            name: r.name,
            online: onlineIds.has(r.id),
            capacity: r.capacity,
            active_orders: r.active_orders,
            lat: loc?.lat ?? r.lat,
            lng: loc?.lng ?? r.lng,
            heading: loc?.heading ?? null,
            speed_kmh: loc?.speed_kmh ?? null,
            updated_at: loc?.updated_at ?? null,
          };
        }),
        orders: orders.map((o) => serializeOrder(o, { rider_location: o.rider_id ? locMap.get(o.rider_id) ?? null : null })),
        surge_zones: surgeZones,
        timestamp: now,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/surge', requireAuth, async (_req, res, next) => {
    try {
      const zones = await surgeService.getZonesSnapshot();
      res.json({ zones, timestamp: Date.now() });
    } catch (err) {
      next(err);
    }
  });

  router.get('/delays', requireAuth, async (_req, res, next) => {
    try {
      const orders = await db.listOrders({ limit: 40 });
      const active = orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
      const classifications = await Promise.all(
        active.map(async (o) => ({
          order_id: o.id,
          status: o.status,
          rider_id: o.rider_id,
          eta_seconds: o.eta_seconds,
          ...(await supportTools.classifyDelay(o.id)),
        }))
      );
      res.json({ delays: classifications, timestamp: Date.now() });
    } catch (err) {
      next(err);
    }
  });

  router.get('/stream', requireAuth, async (req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const write = (event: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    write('connected', { ok: true, timestamp: Date.now() });

    const unsubscribe = broker.subscribeOps((event) => {
      write(event.type, event);
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(`: keepalive ${Date.now()}\n\n`);
    }, 15000);
    heartbeat.unref?.();

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // Safe interactive mini-simulation trigger for live visitors in Mission Control
  router.post('/demo-burst', requireAuth, async (_req, res, next) => {
    try {
      const restaurants = await db.listUsersByRole('restaurant');
      const customers = await db.listUsersByRole('customer');
      const riders = await db.listUsersByRole('rider');

      const customer = customers[0];
      if (!customer || restaurants.length === 0 || riders.length === 0) {
        res.status(400).json({ error: { code: 'NO_SEED_DATA', message: 'Seed actors unavailable' } });
        return;
      }

      const now = Date.now();
      // Ensure demo riders are online near their restaurants
      for (const r of riders.slice(0, 8)) {
        const baseLat = r.lat ?? 12.9716;
        const baseLng = r.lng ?? 77.63;
        await locationStore.upsertLocation(r.id, baseLat, baseLng, Math.round(Math.random() * 360), 24, now);
      }

      const createdOrderIds: string[] = [];
      const burstCount = 3;

      for (let i = 0; i < burstCount; i++) {
        const rest = restaurants[i % restaurants.length];
        const baseLat = rest.lat ?? 12.9716;
        const baseLng = rest.lng ?? 77.63;
        const dropLat = Number((baseLat + (Math.random() - 0.5) * 0.025).toFixed(6));
        const dropLng = Number((baseLng + (Math.random() - 0.5) * 0.025).toFixed(6));

        const { order } = await orderService.createOrder(customer.id, {
          restaurant_id: rest.id,
          items: [{ name: i % 2 === 0 ? 'Hyderabadi Dum Biryani' : 'Paneer Tikka Bowl', quantity: 1 + (i % 2), price: 260 }],
          pickup_location: { lat: baseLat, lng: baseLng },
          dropoff_location: { lat: dropLat, lng: dropLng },
          idempotency_key: `demo-burst-${now}-${i}`,
        });

        await db.recordPaymentWebhook({
          event_id: `evt_demo_${crypto.randomBytes(4).toString('hex')}`,
          order_id: order.id,
          event_type: 'payment.succeeded',
          payment_status: 'PAID',
          payload_hash: 'demo',
          now: Date.now(),
        });

        await orderService.transitionStatus(order.id, 'ACCEPTED', { id: rest.id, role: 'restaurant' }, { note: 'Auto-accepted in demo burst' });
        await orderService.transitionStatus(order.id, 'READY', { id: rest.id, role: 'restaurant' }, { note: 'Kitchen ready — queued for dispatch' });
        createdOrderIds.push(order.id);
      }

      // Kick a background gentle movement animation for assigned orders
      const animateTimer = setTimeout(async () => {
        for (let step = 0; step < 6; step++) {
          for (const oid of createdOrderIds) {
            const ord = await db.getOrderById(oid);
            if (!ord) continue;
            if (ord.status === 'READY' && !ord.rider_id) {
              const allR = await db.listUsersByRole('rider');
              for (const r of allR) {
                const pending = await db.listPendingOffersForRider(r.id, Date.now());
                const match = pending.find((p) => p.order_id === oid);
                if (match) {
                  await db.acceptOffer(match.id, r.id, Date.now());
                  break;
                }
              }
            }
            const refreshed = await db.getOrderById(oid);
            if (!refreshed || !refreshed.rider_id) continue;
            if (step === 2 && refreshed.status === 'READY') {
              await orderService.transitionStatus(oid, 'PICKED_UP', { id: refreshed.rider_id, role: 'rider' }, { note: 'Picked up from restaurant' });
            }
            const loc = await locationStore.getLocation(refreshed.rider_id);
            const cur = await db.getOrderById(oid);
            if (loc && cur && (cur.status === 'READY' || cur.status === 'PICKED_UP')) {
              const targetLat = cur.status === 'PICKED_UP' ? cur.dropoff_lat : cur.pickup_lat;
              const targetLng = cur.status === 'PICKED_UP' ? cur.dropoff_lng : cur.pickup_lng;
              const nextLat = Number((loc.lat + (targetLat - loc.lat) * 0.35).toFixed(6));
              const nextLng = Number((loc.lng + (targetLng - loc.lng) * 0.35).toFixed(6));
              const nextLoc = await locationStore.upsertLocation(refreshed.rider_id, nextLat, nextLng, 90, 26, Date.now());
              const eta = calculateEtaSeconds(cur, nextLoc);
              if (eta !== null) await db.updateOrderEta(oid, eta, Date.now());
              broker.publishOps({
                type: 'ops_rider_location',
                rider_id: refreshed.rider_id,
                lat: nextLat,
                lng: nextLng,
                heading: 90,
                speed_kmh: 26,
                online: true,
                timestamp: Date.now(),
              });
              broker.publishOrder(oid, {
                type: 'location',
                order_id: oid,
                rider_id: refreshed.rider_id,
                lat: nextLat,
                lng: nextLng,
                heading: 90,
                speed_kmh: 26,
                eta_seconds: eta,
                timestamp: Date.now(),
              });
            }
          }
          await new Promise((r) => setTimeout(r, 1200));
        }
      }, 350);
      animateTimer.unref?.();

      // Suppress unused warning
      void dispatchWorker;

      res.status(201).json({
        ok: true,
        order_ids: createdOrderIds,
        message: `Spawned ${burstCount} live orders through payment, kitchen, async dispatch, and live GPS tracking.`,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
