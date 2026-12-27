import crypto from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { IDatabaseRepository } from '../../infra/db';
import { ILocationStore } from '../../infra/location';
import { RealtimeBroker } from '../../infra/realtime/broker';
import { AppError } from '../../middleware/errorHandler';
import { OrderItem, OrderRecord, OrderStatus, Role } from '../../types/domain';
import { DispatchWorker } from '../dispatch/worker';
import { SurgeService } from '../dispatch/surge';
import { calculateEtaSeconds } from './eta';
import { canTransition } from './stateMachine';

export interface CreateOrderRequest {
  restaurant_id?: string;
  items?: OrderItem[];
  total?: number;
  pickup_location?: { lat: number; lng: number };
  dropoff_location?: { lat: number; lng: number };
  delivery_location?: { lat: number; lng: number };
  idempotency_key?: string | null;
}

export function serializeOrder(
  order: OrderRecord,
  extra?: {
    rider_location?: unknown;
    events?: unknown;
    offers?: unknown;
  }
) {
  let items: OrderItem[] = [];
  try {
    items = JSON.parse(order.items_json) as OrderItem[];
  } catch {
    items = [];
  }

  return {
    id: order.id,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    status: order.status,
    payment_status: order.payment_status,
    total: order.total,
    items,
    pickup_location: { lat: order.pickup_lat, lng: order.pickup_lng },
    dropoff_location: { lat: order.dropoff_lat, lng: order.dropoff_lng },
    eta_seconds: order.eta_seconds,
    surge_multiplier: order.surge_multiplier,
    batched: Boolean(order.batched),
    batch_group_id: order.batch_group_id,
    idempotency_key: order.idempotency_key,
    paid_at: order.paid_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    assigned_at: order.assigned_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    cancel_reason: order.cancel_reason,
    created_at: order.created_at,
    updated_at: order.updated_at,
    ...(extra ?? {}),
  };
}

export class OrderService {
  constructor(
    private db: IDatabaseRepository,
    private locationStore: ILocationStore,
    private broker: RealtimeBroker,
    private dispatchWorker: DispatchWorker,
    private surgeService: SurgeService
  ) {}

  async createOrder(
    customerId: string,
    payload: CreateOrderRequest
  ): Promise<{ order: OrderRecord; created: boolean }> {
    let restaurantId = payload.restaurant_id;
    let restaurant = restaurantId ? await this.db.getUserById(restaurantId) : null;

    if (!restaurant && !restaurantId) {
      const allRestaurants = await this.db.listUsersByRole('restaurant');
      restaurant = allRestaurants[0] ?? null;
      restaurantId = restaurant?.id;
    }

    if (!restaurant || restaurant.role !== 'restaurant') {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', `Restaurant '${restaurantId ?? ''}' not found`);
    }

    const items: OrderItem[] =
      payload.items && payload.items.length > 0
        ? payload.items
        : [{ name: 'House Special Combo', quantity: 1, price: payload.total ?? 250 }];

    const computedTotal =
      payload.total !== undefined
        ? Number(payload.total)
        : Number(items.reduce((sum, item) => sum + item.price * item.quantity, 0).toFixed(2));

    if (!Number.isFinite(computedTotal) || computedTotal < 0) {
      throw new AppError(400, 'INVALID_TOTAL', 'Order total must be a non-negative number');
    }

    const pickupLat = payload.pickup_location?.lat ?? restaurant.lat ?? 12.9716;
    const pickupLng = payload.pickup_location?.lng ?? restaurant.lng ?? 77.5946;
    const drop = payload.dropoff_location ?? payload.delivery_location;
    const dropoffLat = drop?.lat ?? Number((pickupLat + 0.012).toFixed(6));
    const dropoffLng = drop?.lng ?? Number((pickupLng + 0.011).toFixed(6));

    const itemsJson = JSON.stringify(items);
    const idempotencyHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          customerId,
          restaurantId: restaurant.id,
          total: computedTotal,
          itemsJson,
        })
      )
      .digest('hex');

    const surgeMultiplier = await this.surgeService.getMultiplierAt(pickupLat, pickupLng);
    const now = Date.now();

    const result = await this.db.createOrderIdempotent({
      id: uuidv4(),
      customer_id: customerId,
      restaurant_id: restaurant.id,
      total: computedTotal,
      items_json: itemsJson,
      pickup_lat: pickupLat,
      pickup_lng: pickupLng,
      dropoff_lat: dropoffLat,
      dropoff_lng: dropoffLng,
      surge_multiplier: surgeMultiplier,
      idempotency_key: payload.idempotency_key ?? null,
      idempotency_hash: idempotencyHash,
      created_at: now,
    });

    if (result.conflict) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was already used with a different order payload'
      );
    }

    if (result.created) {
      const initialEta = calculateEtaSeconds(result.order, null);
      if (initialEta !== null) {
        await this.db.updateOrderEta(result.order.id, initialEta, now);
        result.order.eta_seconds = initialEta;
      }

      this.broker.publishOrder(result.order.id, {
        type: 'status',
        order_id: result.order.id,
        status: result.order.status,
        previous_status: null,
        rider_id: null,
        eta_seconds: result.order.eta_seconds,
        note: 'Order placed',
        timestamp: now,
      });

      this.broker.publishOps({
        type: 'ops_activity',
        level: 'info',
        category: 'order',
        message: `Order ${result.order.id.slice(0, 8)} placed (INR ${computedTotal}${surgeMultiplier > 1 ? `, ${surgeMultiplier}x surge` : ''})`,
        order_id: result.order.id,
        timestamp: now,
      });
    }

    return { order: result.order, created: result.created };
  }

  async transitionStatus(
    orderId: string,
    targetStatus: OrderStatus,
    actor: { id: string; role: Role },
    options: { note?: string; cancel_reason?: string } = {}
  ): Promise<OrderRecord> {
    const order = await this.db.getOrderById(orderId);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    }

    // Ownership checks for non-admins
    if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update orders belonging to your restaurant');
    }
    if (actor.role === 'customer' && order.customer_id !== actor.id) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update your own orders');
    }
    if (actor.role === 'rider' && order.rider_id !== actor.id) {
      throw new AppError(403, 'FORBIDDEN', 'You are not the assigned rider for this order');
    }

    const check = canTransition(order.status, targetStatus, actor.role, order.payment_status);
    if (!check.allowed) {
      const httpStatus = check.code === 'FORBIDDEN_ROLE' ? 403 : check.code === 'PAYMENT_REQUIRED' ? 402 : 409;
      throw new AppError(httpStatus, check.code!, check.message!);
    }

    const now = Date.now();
    const riderLocation = order.rider_id ? await this.locationStore.getLocation(order.rider_id) : null;
    const nextEta = calculateEtaSeconds({ ...order, status: targetStatus }, riderLocation);
    const shouldReleaseRider =
      (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && order.rider_id !== null;

    const updated = await this.db.transitionOrderStatus({
      order_id: order.id,
      expected_from: order.status,
      to_status: targetStatus,
      actor_id: actor.id,
      actor_role: actor.role,
      note: options.note ?? `Transitioned ${order.status} -> ${targetStatus}`,
      eta_seconds: nextEta,
      cancel_reason: options.cancel_reason ?? null,
      release_rider: shouldReleaseRider,
      now,
    });

    if (!updated) {
      throw new AppError(
        409,
        'CONCURRENT_TRANSITION',
        `Order status changed concurrently; please refresh and retry`
      );
    }

    this.broker.publishOrder(updated.id, {
      type: 'status',
      order_id: updated.id,
      status: updated.status,
      previous_status: order.status,
      rider_id: updated.rider_id,
      eta_seconds: updated.eta_seconds,
      note: options.note ?? null,
      timestamp: now,
    });

    this.broker.publishOps({
      type: 'ops_activity',
      level: updated.status === 'DELIVERED' ? 'success' : updated.status === 'CANCELLED' ? 'warn' : 'info',
      category: 'status',
      message: `Order ${updated.id.slice(0, 8)}: ${order.status} -> ${updated.status}`,
      order_id: updated.id,
      rider_id: updated.rider_id ?? undefined,
      timestamp: now,
    });

    // M4: When order becomes READY, enqueue async dispatch worker (NEVER runs inside HTTP request)
    if (updated.status === 'READY' && updated.rider_id === null) {
      await this.dispatchWorker.enqueueOrderDispatch(updated.id, { reason: 'order_ready' });
    }

    return updated;
  }
}
