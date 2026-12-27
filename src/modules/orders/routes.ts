import { Router } from 'express';
import { z } from 'zod';
import { AppConfig } from '../../config';
import { IDatabaseRepository } from '../../infra/db';
import { ILocationStore } from '../../infra/location';
import { RealtimeBroker } from '../../infra/realtime/broker';
import { createAuthMiddleware } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { OrderService, serializeOrder } from './service';

const orderItemSchema = z
  .object({
    name: z.string().min(1).max(160).optional(),
    quantity: z.number().int().min(1).max(100).optional(),
    qty: z.number().int().min(1).max(100).optional(),
    price: z.number().min(0).optional(),
    unit_price: z.number().min(0).optional(),
  })
  .transform((item) => ({
    name: item.name ?? 'Item',
    quantity: item.quantity ?? item.qty ?? 1,
    price: item.price ?? item.unit_price ?? 0,
  }));

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1).optional(),
  items: z.array(orderItemSchema).optional(),
  total: z.number().min(0).optional(),
  pickup_location: latLngSchema.optional(),
  dropoff_location: latLngSchema.optional(),
  delivery_location: latLngSchema.optional(),
});

const transitionSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  note: z.string().max(400).optional(),
  cancel_reason: z.string().max(300).optional(),
});

export function createOrdersRouter(
  db: IDatabaseRepository,
  locationStore: ILocationStore,
  broker: RealtimeBroker,
  orderService: OrderService,
  cfg: AppConfig
): Router {
  const router = Router();
  const { requireAuth, requireRoles } = createAuthMiddleware(cfg.jwtSecret);

  router.post('/', requireAuth, requireRoles('customer', 'admin'), async (req, res, next) => {
    try {
      const body = createOrderSchema.parse(req.body ?? {});
      const idempotencyKey =
        req.header('Idempotency-Key')?.trim() ||
        req.header('X-Idempotency-Key')?.trim() ||
        null;

      const { order, created } = await orderService.createOrder(req.user!.sub, {
        ...body,
        idempotency_key: idempotencyKey,
      });

      res.status(created ? 201 : 200).json(serializeOrder(order));
    } catch (err) {
      next(err);
    }
  });

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const role = req.user!.role;
      const limit = req.query.limit ? Number(req.query.limit) : 150;
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;

      const filter: import('../../infra/db').OrderFilter = { limit };
      if (status) {
        filter.status = status as import('../../types/domain').OrderStatus;
      }
      if (role === 'customer') filter.customer_id = req.user!.sub;
      else if (role === 'restaurant') filter.restaurant_id = req.user!.sub;
      else if (role === 'rider') filter.rider_id = req.user!.sub;

      const orders = await db.listOrders(filter);
      const serialized = await Promise.all(
        orders.map(async (o) => {
          const riderLoc = o.rider_id ? await locationStore.getLocation(o.rider_id) : null;
          return serializeOrder(o, { rider_location: riderLoc });
        })
      );
      res.json({ orders: serialized });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', requireAuth, async (req, res, next) => {
    try {
      const orderId = String(req.params.id);
      const order = await db.getOrderById(orderId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
      }

      if (
        req.user!.role !== 'admin' &&
        order.customer_id !== req.user!.sub &&
        order.restaurant_id !== req.user!.sub &&
        order.rider_id !== req.user!.sub
      ) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      }

      const [riderLoc, events, offers] = await Promise.all([
        order.rider_id ? locationStore.getLocation(order.rider_id) : Promise.resolve(null),
        db.getOrderEvents(order.id),
        db.listOffersForOrder(order.id),
      ]);

      res.json(serializeOrder(order, { rider_location: riderLoc, events, offers }));
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/status', requireAuth, async (req, res, next) => {
    try {
      const orderId = String(req.params.id);
      const body = transitionSchema.parse(req.body ?? {});
      const updated = await orderService.transitionStatus(
        orderId,
        body.status,
        { id: req.user!.sub, role: req.user!.role },
        { note: body.note, cancel_reason: body.cancel_reason }
      );
      res.json(serializeOrder(updated));
    } catch (err) {
      next(err);
    }
  });

  // M5: Realtime SSE Tracking Stream
  router.get('/:id/track', requireAuth, async (req, res, next) => {
    try {
      const orderId = String(req.params.id);
      const order = await db.getOrderById(orderId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
      }

      if (
        req.user!.role !== 'admin' &&
        order.customer_id !== req.user!.sub &&
        order.restaurant_id !== req.user!.sub &&
        order.rider_id !== req.user!.sub
      ) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to track this order');
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const writeEvent = (eventName: string, data: unknown) => {
        if (!res.writableEnded) {
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
        }
      };

      const riderLoc = order.rider_id ? await locationStore.getLocation(order.rider_id) : null;
      writeEvent('snapshot', {
        type: 'snapshot',
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        rider_id: order.rider_id,
        rider_location: riderLoc,
        pickup_location: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff_location: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        eta_seconds: order.eta_seconds,
        surge_multiplier: order.surge_multiplier,
        batched: Boolean(order.batched),
        timestamp: Date.now(),
      });

      const unsubscribe = broker.subscribeOrder(order.id, (event) => {
        writeEvent(event.type, event);
      });

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) {
          res.write(`: keepalive ${Date.now()}\n\n`);
        }
      }, 15000);
      heartbeat.unref?.();

      req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
