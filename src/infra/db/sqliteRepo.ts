import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync as NodeDatabaseSync, SQLInputValue } from 'node:sqlite';
// Load via runtime require so Vitest/Vite bundler does not strip the `node:` prefix from `node:sqlite`
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: typeof NodeDatabaseSync };
import { v4 as uuidv4 } from 'uuid';
import {
  DispatchOfferRecord,
  OrderEventRecord,
  OrderRecord,
  ProcessedWebhookRecord,
  Role,
  UserRecord,
} from '../../types/domain';
import {
  AcceptOfferResult,
  CreateOrderInput,
  CreateOrderResult,
  CreatePendingOfferInput,
  CreatePendingOfferResult,
  CreateUserInput,
  IDatabaseRepository,
  OrderFilter,
  PaymentWebhookInput,
  PaymentWebhookResult,
  RejectOfferResult,
  TransitionOrderInput,
} from './types';

function asUser(row: Record<string, unknown> | undefined): UserRecord | null {
  return row ? (row as unknown as UserRecord) : null;
}
function asOrder(row: Record<string, unknown> | undefined): OrderRecord | null {
  return row ? (row as unknown as OrderRecord) : null;
}
function asOffer(row: Record<string, unknown> | undefined): DispatchOfferRecord | null {
  return row ? (row as unknown as DispatchOfferRecord) : null;
}
function asEvent(row: Record<string, unknown>): OrderEventRecord {
  return row as unknown as OrderEventRecord;
}
function asWebhook(row: Record<string, unknown> | undefined): ProcessedWebhookRecord | null {
  return row ? (row as unknown as ProcessedWebhookRecord) : null;
}

export class SqliteRepository implements IDatabaseRepository {
  public readonly driver = 'sqlite' as const;
  private db!: NodeDatabaseSync;
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    if (this.filePath !== ':memory:') {
      const dir = path.dirname(path.resolve(this.filePath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(this.filePath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
        password_hash TEXT NOT NULL,
        lat REAL,
        lng REAL,
        capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity >= 0),
        active_orders INTEGER NOT NULL DEFAULT 0 CHECK (active_orders >= 0 AND active_orders <= capacity),
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES users(id),
        restaurant_id TEXT NOT NULL REFERENCES users(id),
        rider_id TEXT REFERENCES users(id),
        status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
        payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID', 'FAILED')),
        total REAL NOT NULL CHECK (total >= 0),
        items_json TEXT NOT NULL,
        pickup_lat REAL NOT NULL,
        pickup_lng REAL NOT NULL,
        dropoff_lat REAL NOT NULL,
        dropoff_lng REAL NOT NULL,
        eta_seconds INTEGER,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        batched INTEGER NOT NULL DEFAULT 0,
        batch_group_id TEXT,
        idempotency_key TEXT UNIQUE,
        idempotency_hash TEXT,
        paid_at INTEGER,
        accepted_at INTEGER,
        ready_at INTEGER,
        assigned_at INTEGER,
        picked_up_at INTEGER,
        delivered_at INTEGER,
        cancelled_at INTEGER,
        cancel_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
      CREATE INDEX IF NOT EXISTS idx_orders_rider_id ON orders(rider_id);
      CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);
      CREATE INDEX IF NOT EXISTS idx_orders_restaurant_id ON orders(restaurant_id);
      CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);

      CREATE TABLE IF NOT EXISTS order_events (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        from_status TEXT,
        to_status TEXT NOT NULL,
        actor_id TEXT,
        actor_role TEXT NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events(order_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS dispatch_offers (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        rider_id TEXT NOT NULL REFERENCES users(id),
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'SUPERSEDED')),
        attempt_number INTEGER NOT NULL DEFAULT 1,
        distance_km REAL NOT NULL DEFAULT 0,
        batched INTEGER NOT NULL DEFAULT 0,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        expires_at INTEGER NOT NULL,
        responded_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_offers_one_accepted
        ON dispatch_offers(order_id) WHERE status = 'ACCEPTED';

      CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_offers_one_pending
        ON dispatch_offers(order_id) WHERE status = 'PENDING';

      CREATE INDEX IF NOT EXISTS idx_dispatch_offers_rider_status
        ON dispatch_offers(rider_id, status);
      CREATE INDEX IF NOT EXISTS idx_dispatch_offers_pending_expiry
        ON dispatch_offers(expires_at) WHERE status = 'PENDING';

      CREATE TABLE IF NOT EXISTS processed_webhooks (
        event_id TEXT PRIMARY KEY,
        order_id TEXT REFERENCES orders(id),
        event_type TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      );
    `);
  }

  async close(): Promise<void> {
    if (this.db && this.db.isOpen) {
      this.db.close();
    }
  }

  private withTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }
  }

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    this.db
      .prepare(
        `INSERT INTO users (id, email, name, role, password_hash, lat, lng, capacity, active_orders, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.email,
        input.name,
        input.role,
        input.password_hash,
        input.lat ?? null,
        input.lng ?? null,
        input.capacity ?? 2,
        input.active_orders ?? 0,
        input.created_at
      );
    const created = await this.getUserById(input.id);
    return created!;
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    return asUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    return asUser(this.db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email));
  }

  async listUsersByRole(role: Role): Promise<UserRecord[]> {
    return this.db
      .prepare('SELECT * FROM users WHERE role = ? ORDER BY created_at ASC')
      .all(role) as unknown as UserRecord[];
  }

  async updateUserLocation(id: string, lat: number, lng: number): Promise<void> {
    this.db.prepare('UPDATE users SET lat = ?, lng = ? WHERE id = ?').run(lat, lng, id);
  }

  async countUsers(): Promise<number> {
    const row = this.db.prepare('SELECT COUNT(*) as cnt FROM users').get();
    return Number(row?.cnt ?? 0);
  }

  async createOrderIdempotent(input: CreateOrderInput): Promise<CreateOrderResult> {
    return this.withTx(() => {
      if (input.idempotency_key) {
        const existing = asOrder(
          this.db
            .prepare('SELECT * FROM orders WHERE idempotency_key = ?')
            .get(input.idempotency_key)
        );
        if (existing) {
          if (
            input.idempotency_hash &&
            existing.idempotency_hash &&
            existing.idempotency_hash !== input.idempotency_hash
          ) {
            return { order: existing, created: false, conflict: true };
          }
          return { order: existing, created: false };
        }
      }

      this.db
        .prepare(
          `INSERT INTO orders (
             id, customer_id, restaurant_id, rider_id, status, payment_status,
             total, items_json, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
             surge_multiplier, idempotency_key, idempotency_hash, created_at, updated_at
           ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.id,
          input.customer_id,
          input.restaurant_id,
          input.total,
          input.items_json,
          input.pickup_lat,
          input.pickup_lng,
          input.dropoff_lat,
          input.dropoff_lng,
          input.surge_multiplier,
          input.idempotency_key ?? null,
          input.idempotency_hash ?? null,
          input.created_at,
          input.created_at
        );

      this.db
        .prepare(
          `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
           VALUES (?, ?, NULL, 'PLACED', ?, 'customer', 'Order placed', ?)`
        )
        .run(uuidv4(), input.id, input.customer_id, input.created_at);

      const order = asOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(input.id))!;
      return { order, created: true };
    });
  }

  async getOrderById(id: string): Promise<OrderRecord | null> {
    return asOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(id));
  }

  async listOrders(filter: OrderFilter = {}): Promise<OrderRecord[]> {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter.customer_id) {
      clauses.push('customer_id = ?');
      params.push(filter.customer_id);
    }
    if (filter.restaurant_id) {
      clauses.push('restaurant_id = ?');
      params.push(filter.restaurant_id);
    }
    if (filter.rider_id) {
      clauses.push('rider_id = ?');
      params.push(filter.rider_id);
    }
    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 500);
    params.push(limit);

    return this.db
      .prepare(`SELECT * FROM orders ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as OrderRecord[];
  }

  async listActiveOrdersForRider(riderId: string): Promise<OrderRecord[]> {
    return this.db
      .prepare(
        `SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP') ORDER BY assigned_at ASC`
      )
      .all(riderId) as unknown as OrderRecord[];
  }

  async listUnassignedReadyOrders(): Promise<OrderRecord[]> {
    return this.db
      .prepare(`SELECT * FROM orders WHERE status = 'READY' AND rider_id IS NULL ORDER BY ready_at ASC`)
      .all() as unknown as OrderRecord[];
  }

  async updateOrderEta(orderId: string, etaSeconds: number, now: number): Promise<void> {
    this.db
      .prepare('UPDATE orders SET eta_seconds = ?, updated_at = ? WHERE id = ?')
      .run(Math.max(0, Math.round(etaSeconds)), now, orderId);
  }

  async transitionOrderStatus(input: TransitionOrderInput): Promise<OrderRecord | null> {
    return this.withTx(() => {
      const current = asOrder(
        this.db.prepare('SELECT * FROM orders WHERE id = ?').get(input.order_id)
      );
      if (!current || current.status !== input.expected_from) {
        return null;
      }

      const timestampCols: string[] = [];
      const extraParams: SQLInputValue[] = [];

      if (input.to_status === 'ACCEPTED') {
        timestampCols.push('accepted_at = ?');
        extraParams.push(input.now);
      } else if (input.to_status === 'READY') {
        timestampCols.push('ready_at = ?');
        extraParams.push(input.now);
      } else if (input.to_status === 'PICKED_UP') {
        timestampCols.push('picked_up_at = ?');
        extraParams.push(input.now);
      } else if (input.to_status === 'DELIVERED') {
        timestampCols.push('delivered_at = ?');
        extraParams.push(input.now);
      } else if (input.to_status === 'CANCELLED') {
        timestampCols.push('cancelled_at = ?');
        extraParams.push(input.now);
        timestampCols.push('cancel_reason = ?');
        extraParams.push(input.cancel_reason ?? null);
      }

      if (input.eta_seconds !== undefined) {
        timestampCols.push('eta_seconds = ?');
        extraParams.push(input.eta_seconds);
      }

      const setClause = ['status = ?', 'updated_at = ?', ...timestampCols].join(', ');
      const updateResult = this.db
        .prepare(`UPDATE orders SET ${setClause} WHERE id = ? AND status = ?`)
        .run(input.to_status, input.now, ...extraParams, input.order_id, input.expected_from);

      if (Number(updateResult.changes) === 0) {
        return null;
      }

      // Cancel any pending offers if order is cancelled
      if (input.to_status === 'CANCELLED') {
        this.db
          .prepare(
            `UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = ?
             WHERE order_id = ? AND status = 'PENDING'`
          )
          .run(input.now, input.order_id);
      }

      // Atomically decrement rider active_orders when order terminates
      if (input.release_rider && current.rider_id) {
        this.db
          .prepare(
            `UPDATE users SET active_orders = MAX(0, active_orders - 1) WHERE id = ?`
          )
          .run(current.rider_id);
      }

      this.db
        .prepare(
          `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          uuidv4(),
          input.order_id,
          input.expected_from,
          input.to_status,
          input.actor_id,
          input.actor_role,
          input.note ?? null,
          input.now
        );

      return asOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(input.order_id));
    });
  }

  async getOrderEvents(orderId: string): Promise<OrderEventRecord[]> {
    return this.db
      .prepare('SELECT * FROM order_events WHERE order_id = ? ORDER BY created_at ASC')
      .all(orderId)
      .map(asEvent);
  }

  async createPendingOffer(input: CreatePendingOfferInput): Promise<CreatePendingOfferResult> {
    return this.withTx(() => {
      const order = asOrder(
        this.db.prepare('SELECT * FROM orders WHERE id = ?').get(input.order_id)
      );
      if (!order) return { offer: null, reason: 'ORDER_NOT_FOUND' };
      if (order.status !== 'READY') return { offer: null, reason: 'ORDER_NOT_READY' };
      if (order.rider_id !== null) return { offer: null, reason: 'ORDER_ALREADY_ASSIGNED' };

      const existing = asOffer(
        this.db
          .prepare(
            `SELECT * FROM dispatch_offers WHERE order_id = ? AND status IN ('PENDING', 'ACCEPTED') LIMIT 1`
          )
          .get(input.order_id)
      );
      if (existing) {
        return { offer: null, reason: 'ACTIVE_OFFER_EXISTS' };
      }

      const rider = asUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(input.rider_id));
      if (!rider || rider.active_orders >= rider.capacity) {
        return { offer: null, reason: 'RIDER_AT_CAPACITY' };
      }

      this.db
        .prepare(
          `INSERT INTO dispatch_offers (
             id, order_id, rider_id, status, attempt_number, distance_km, batched,
             surge_multiplier, expires_at, responded_at, created_at
           ) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, NULL, ?)`
        )
        .run(
          input.id,
          input.order_id,
          input.rider_id,
          input.attempt_number,
          input.distance_km,
          input.batched ? 1 : 0,
          input.surge_multiplier,
          input.expires_at,
          input.now
        );

      const created = asOffer(
        this.db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(input.id)
      );
      return { offer: created };
    });
  }

  async getOfferById(offerId: string): Promise<DispatchOfferRecord | null> {
    return asOffer(this.db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(offerId));
  }

  async listOffersForOrder(orderId: string): Promise<DispatchOfferRecord[]> {
    return this.db
      .prepare('SELECT * FROM dispatch_offers WHERE order_id = ? ORDER BY created_at ASC')
      .all(orderId) as unknown as DispatchOfferRecord[];
  }

  async listPendingOffersForRider(riderId: string, now: number): Promise<DispatchOfferRecord[]> {
    return this.db
      .prepare(
        `SELECT * FROM dispatch_offers
         WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?
         ORDER BY created_at ASC`
      )
      .all(riderId, now) as unknown as DispatchOfferRecord[];
  }

  async acceptOffer(offerId: string, riderId: string, now: number): Promise<AcceptOfferResult> {
    return this.withTx(() => {
      const offer = asOffer(
        this.db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(offerId)
      );
      if (!offer) {
        return { ok: false, code: 'OFFER_NOT_FOUND', message: 'Dispatch offer not found' };
      }
      if (offer.rider_id !== riderId) {
        return { ok: false, code: 'WRONG_RIDER', message: 'This offer belongs to another rider' };
      }
      if (offer.status !== 'PENDING') {
        return {
          ok: false,
          code: offer.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING',
          message: `Offer is no longer pending (current status: ${offer.status})`,
        };
      }
      if (offer.expires_at <= now) {
        this.db
          .prepare(`UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ?`)
          .run(now, offerId);
        return {
          ok: false,
          code: 'OFFER_EXPIRED',
          message: 'Offer has already expired',
        };
      }

      const order = asOrder(
        this.db.prepare('SELECT * FROM orders WHERE id = ?').get(offer.order_id)
      );
      if (!order || order.status !== 'READY') {
        return {
          ok: false,
          code: 'ORDER_NOT_READY',
          message: 'Order is no longer available for assignment',
        };
      }
      if (order.rider_id !== null) {
        return {
          ok: false,
          code: 'ORDER_ALREADY_ASSIGNED',
          message: 'Order has already been assigned to another rider',
        };
      }

      // Guard 1: conditional rider capacity increment
      const riderUpdate = this.db
        .prepare(
          `UPDATE users SET active_orders = active_orders + 1
           WHERE id = ? AND role = 'rider' AND active_orders < capacity`
        )
        .run(riderId);

      if (Number(riderUpdate.changes) === 0) {
        return {
          ok: false,
          code: 'RIDER_AT_CAPACITY',
          message: 'Rider has reached maximum concurrent order capacity',
        };
      }

      // Guard 2: conditional order assignment (never two riders for one order)
      const batchGroupId = offer.batched ? `batch-${riderId}` : null;
      const orderUpdate = this.db
        .prepare(
          `UPDATE orders
           SET rider_id = ?, assigned_at = ?, batched = ?, batch_group_id = ?, updated_at = ?
           WHERE id = ? AND status = 'READY' AND rider_id IS NULL`
        )
        .run(riderId, now, offer.batched ? 1 : 0, batchGroupId, now, offer.order_id);

      if (Number(orderUpdate.changes) === 0) {
        // Revert capacity increment
        this.db
          .prepare(`UPDATE users SET active_orders = MAX(0, active_orders - 1) WHERE id = ?`)
          .run(riderId);
        return {
          ok: false,
          code: 'ORDER_ALREADY_ASSIGNED',
          message: 'Order was assigned concurrently to another rider',
        };
      }

      // Guard 3: mark offer ACCEPTED and supersede all other pending offers for this order
      this.db
        .prepare(
          `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
        )
        .run(now, offerId);
      this.db
        .prepare(
          `UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = ?
           WHERE order_id = ? AND id != ? AND status = 'PENDING'`
        )
        .run(now, offer.order_id, offerId);

      this.db
        .prepare(
          `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
           VALUES (?, ?, 'READY', 'READY', ?, 'rider', ?, ?)`
        )
        .run(
          uuidv4(),
          offer.order_id,
          riderId,
          `Rider ${riderId} accepted dispatch offer ${offerId}${offer.batched ? ' (batched route)' : ''}`,
          now
        );

      return {
        ok: true,
        offer: asOffer(this.db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(offerId))!,
        order: asOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(offer.order_id))!,
        rider: asUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(riderId))!,
      };
    });
  }

  async rejectOffer(offerId: string, riderId: string, now: number): Promise<RejectOfferResult> {
    return this.withTx(() => {
      const offer = asOffer(
        this.db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(offerId)
      );
      if (!offer) {
        return { ok: false, code: 'OFFER_NOT_FOUND', message: 'Dispatch offer not found' };
      }
      if (offer.rider_id !== riderId) {
        return { ok: false, code: 'WRONG_RIDER', message: 'This offer belongs to another rider' };
      }
      if (offer.status !== 'PENDING') {
        return {
          ok: false,
          code: 'OFFER_NOT_PENDING',
          message: `Offer is no longer pending (status: ${offer.status})`,
        };
      }
      this.db
        .prepare(`UPDATE dispatch_offers SET status = 'REJECTED', responded_at = ? WHERE id = ?`)
        .run(now, offerId);
      return {
        ok: true,
        offer: asOffer(this.db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(offerId))!,
      };
    });
  }

  async expireStaleOffers(now: number): Promise<DispatchOfferRecord[]> {
    return this.withTx(() => {
      const stale = this.db
        .prepare(
          `SELECT * FROM dispatch_offers WHERE status = 'PENDING' AND expires_at <= ?`
        )
        .all(now) as unknown as DispatchOfferRecord[];

      if (stale.length === 0) return [];

      const update = this.db.prepare(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
      );
      const expired: DispatchOfferRecord[] = [];
      for (const offer of stale) {
        const res = update.run(now, offer.id);
        if (Number(res.changes) > 0) {
          expired.push({ ...offer, status: 'EXPIRED', responded_at: now });
        }
      }
      return expired;
    });
  }

  async recordPaymentWebhook(input: PaymentWebhookInput): Promise<PaymentWebhookResult> {
    return this.withTx(() => {
      const existing = asWebhook(
        this.db
          .prepare('SELECT * FROM processed_webhooks WHERE event_id = ?')
          .get(input.event_id)
      );
      if (existing) {
        const order = existing.order_id
          ? asOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(existing.order_id))
          : null;
        return { duplicate: true, order_found: !!order, order, webhook: existing };
      }

      const order = asOrder(
        this.db.prepare('SELECT * FROM orders WHERE id = ?').get(input.order_id)
      );

      this.db
        .prepare(
          `INSERT INTO processed_webhooks (event_id, order_id, event_type, payload_hash, processed_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(
          input.event_id,
          order ? order.id : null,
          input.event_type,
          input.payload_hash,
          input.now
        );

      const webhook: ProcessedWebhookRecord = {
        event_id: input.event_id,
        order_id: order ? order.id : null,
        event_type: input.event_type,
        payload_hash: input.payload_hash,
        processed_at: input.now,
      };

      if (!order) {
        return { duplicate: false, order_found: false, order: null, webhook };
      }

      if (input.payment_status === 'PAID' && order.payment_status !== 'PAID') {
        this.db
          .prepare(
            `UPDATE orders SET payment_status = 'PAID', paid_at = ?, updated_at = ? WHERE id = ?`
          )
          .run(input.now, input.now, order.id);
        this.db
          .prepare(
            `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
             VALUES (?, ?, ?, ?, NULL, 'system', ?, ?)`
          )
          .run(
            uuidv4(),
            order.id,
            order.status,
            order.status,
            `Payment webhook ${input.event_id} verified (${input.event_type})`,
            input.now
          );
      } else if (input.payment_status === 'FAILED' && order.payment_status === 'PENDING') {
        this.db
          .prepare(`UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ?`)
          .run(input.now, order.id);
      }

      const updatedOrder = asOrder(
        this.db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id)
      );
      return { duplicate: false, order_found: true, order: updatedOrder, webhook };
    });
  }

  async getProcessedWebhook(eventId: string): Promise<ProcessedWebhookRecord | null> {
    return asWebhook(
      this.db.prepare('SELECT * FROM processed_webhooks WHERE event_id = ?').get(eventId)
    );
  }

  async countDoubleAssignments(): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as cnt FROM (
           SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED'
           GROUP BY order_id HAVING COUNT(*) > 1
         )`
      )
      .get();
    return Number(row?.cnt ?? 0);
  }

  async countCapacityViolations(): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as cnt FROM users
         WHERE role = 'rider' AND (active_orders > capacity OR active_orders < 0)`
      )
      .get();
    return Number(row?.cnt ?? 0);
  }

  async getOrderStatusCounts(): Promise<Record<string, number>> {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) as cnt FROM orders GROUP BY status')
      .all();
    const counts: Record<string, number> = {};
    for (const r of rows) {
      counts[String(r.status)] = Number(r.cnt);
    }
    return counts;
  }
}
