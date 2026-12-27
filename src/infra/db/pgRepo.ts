import fs from 'node:fs';
import path from 'node:path';
import { Pool, PoolClient } from 'pg';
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

function coerceNums<T extends Record<string, unknown>>(row: T): T {
  const numericFields = new Set([
    'created_at',
    'updated_at',
    'paid_at',
    'accepted_at',
    'ready_at',
    'assigned_at',
    'picked_up_at',
    'delivered_at',
    'cancelled_at',
    'expires_at',
    'responded_at',
    'processed_at',
    'capacity',
    'active_orders',
    'total',
    'surge_multiplier',
    'distance_km',
    'eta_seconds',
    'attempt_number',
    'batched',
    'pickup_lat',
    'pickup_lng',
    'dropoff_lat',
    'dropoff_lng',
    'lat',
    'lng',
  ]);
  const out: Record<string, unknown> = { ...row };
  for (const k of Object.keys(out)) {
    if (numericFields.has(k) && out[k] !== null && out[k] !== undefined) {
      out[k] = Number(out[k]);
    }
  }
  return out as T;
}

export class PostgresRepository implements IDatabaseRepository {
  public readonly driver = 'postgres' as const;
  private pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      max: 20,
      idleTimeoutMillis: 30000,
    });
  }

  async init(): Promise<void> {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const sql = fs.existsSync(schemaPath)
      ? fs.readFileSync(schemaPath, 'utf8')
      : fs.readFileSync(path.resolve(process.cwd(), 'src/infra/db/schema.sql'), 'utf8');
    await this.pool.query(sql);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const { rows } = await this.pool.query(
      `INSERT INTO users (id, email, name, role, password_hash, lat, lng, capacity, active_orders, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [
        input.id,
        input.email,
        input.name,
        input.role,
        input.password_hash,
        input.lat ?? null,
        input.lng ?? null,
        input.capacity ?? 2,
        input.active_orders ?? 0,
        input.created_at,
      ]
    );
    return coerceNums(rows[0]) as unknown as UserRecord;
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return rows[0] ? (coerceNums(rows[0]) as unknown as UserRecord) : null;
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE lower(email) = lower($1)', [
      email,
    ]);
    return rows[0] ? (coerceNums(rows[0]) as unknown as UserRecord) : null;
  }

  async listUsersByRole(role: Role): Promise<UserRecord[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM users WHERE role = $1 ORDER BY created_at ASC',
      [role]
    );
    return rows.map((r) => coerceNums(r) as unknown as UserRecord);
  }

  async updateUserLocation(id: string, lat: number, lng: number): Promise<void> {
    await this.pool.query('UPDATE users SET lat = $1, lng = $2 WHERE id = $3', [lat, lng, id]);
  }

  async countUsers(): Promise<number> {
    const { rows } = await this.pool.query('SELECT COUNT(*)::int AS cnt FROM users');
    return rows[0].cnt;
  }

  async createOrderIdempotent(input: CreateOrderInput): Promise<CreateOrderResult> {
    return this.withTx(async (client) => {
      if (input.idempotency_key) {
        const existingRes = await client.query(
          'SELECT * FROM orders WHERE idempotency_key = $1',
          [input.idempotency_key]
        );
        if (existingRes.rows[0]) {
          const existing = coerceNums(existingRes.rows[0]) as unknown as OrderRecord;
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

      const ins = await client.query(
        `INSERT INTO orders (
           id, customer_id, restaurant_id, rider_id, status, payment_status,
           total, items_json, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
           surge_multiplier, idempotency_key, idempotency_hash, created_at, updated_at
         ) VALUES ($1,$2,$3,NULL,'PLACED','PENDING',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING *`,
        [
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
        ]
      );

      if (!ins.rows[0] && input.idempotency_key) {
        const existingRes = await client.query(
          'SELECT * FROM orders WHERE idempotency_key = $1',
          [input.idempotency_key]
        );
        const existing = coerceNums(existingRes.rows[0]) as unknown as OrderRecord;
        return {
          order: existing,
          created: false,
          conflict:
            !!input.idempotency_hash &&
            !!existing.idempotency_hash &&
            existing.idempotency_hash !== input.idempotency_hash,
        };
      }

      await client.query(
        `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
         VALUES ($1,$2,NULL,'PLACED',$3,'customer','Order placed',$4)`,
        [uuidv4(), input.id, input.customer_id, input.created_at]
      );

      return { order: coerceNums(ins.rows[0]) as unknown as OrderRecord, created: true };
    });
  }

  async getOrderById(id: string): Promise<OrderRecord | null> {
    const { rows } = await this.pool.query('SELECT * FROM orders WHERE id = $1', [id]);
    return rows[0] ? (coerceNums(rows[0]) as unknown as OrderRecord) : null;
  }

  async listOrders(filter: OrderFilter = {}): Promise<OrderRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.customer_id) {
      params.push(filter.customer_id);
      clauses.push(`customer_id = $${params.length}`);
    }
    if (filter.restaurant_id) {
      params.push(filter.restaurant_id);
      clauses.push(`restaurant_id = $${params.length}`);
    }
    if (filter.rider_id) {
      params.push(filter.rider_id);
      clauses.push(`rider_id = $${params.length}`);
    }
    if (filter.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 500);
    params.push(limit);

    const { rows } = await this.pool.query(
      `SELECT * FROM orders ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params
    );
    return rows.map((r) => coerceNums(r) as unknown as OrderRecord);
  }

  async listActiveOrdersForRider(riderId: string): Promise<OrderRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP') ORDER BY assigned_at ASC`,
      [riderId]
    );
    return rows.map((r) => coerceNums(r) as unknown as OrderRecord);
  }

  async listUnassignedReadyOrders(): Promise<OrderRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM orders WHERE status = 'READY' AND rider_id IS NULL ORDER BY ready_at ASC`
    );
    return rows.map((r) => coerceNums(r) as unknown as OrderRecord);
  }

  async updateOrderEta(orderId: string, etaSeconds: number, now: number): Promise<void> {
    await this.pool.query('UPDATE orders SET eta_seconds = $1, updated_at = $2 WHERE id = $3', [
      Math.max(0, Math.round(etaSeconds)),
      now,
      orderId,
    ]);
  }

  async transitionOrderStatus(input: TransitionOrderInput): Promise<OrderRecord | null> {
    return this.withTx(async (client) => {
      const curRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        input.order_id,
      ]);
      if (!curRes.rows[0]) return null;
      const current = coerceNums(curRes.rows[0]) as unknown as OrderRecord;
      if (current.status !== input.expected_from) return null;

      const sets: string[] = ['status = $1', 'updated_at = $2'];
      const params: unknown[] = [input.to_status, input.now];

      const pushSet = (col: string, val: unknown) => {
        params.push(val);
        sets.push(`${col} = $${params.length}`);
      };

      if (input.to_status === 'ACCEPTED') pushSet('accepted_at', input.now);
      if (input.to_status === 'READY') pushSet('ready_at', input.now);
      if (input.to_status === 'PICKED_UP') pushSet('picked_up_at', input.now);
      if (input.to_status === 'DELIVERED') pushSet('delivered_at', input.now);
      if (input.to_status === 'CANCELLED') {
        pushSet('cancelled_at', input.now);
        pushSet('cancel_reason', input.cancel_reason ?? null);
      }
      if (input.eta_seconds !== undefined) pushSet('eta_seconds', input.eta_seconds);

      params.push(input.order_id, input.expected_from);
      const upd = await client.query(
        `UPDATE orders SET ${sets.join(', ')}
         WHERE id = $${params.length - 1} AND status = $${params.length}
         RETURNING *`,
        params
      );
      if (!upd.rows[0]) return null;

      if (input.to_status === 'CANCELLED') {
        await client.query(
          `UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = $1
           WHERE order_id = $2 AND status = 'PENDING'`,
          [input.now, input.order_id]
        );
      }
      if (input.release_rider && current.rider_id) {
        await client.query(
          `UPDATE users SET active_orders = GREATEST(0, active_orders - 1) WHERE id = $1`,
          [current.rider_id]
        );
      }
      await client.query(
        `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          uuidv4(),
          input.order_id,
          input.expected_from,
          input.to_status,
          input.actor_id,
          input.actor_role,
          input.note ?? null,
          input.now,
        ]
      );

      return coerceNums(upd.rows[0]) as unknown as OrderRecord;
    });
  }

  async getOrderEvents(orderId: string): Promise<OrderEventRecord[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM order_events WHERE order_id = $1 ORDER BY created_at ASC',
      [orderId]
    );
    return rows.map((r) => coerceNums(r) as unknown as OrderEventRecord);
  }

  async createPendingOffer(input: CreatePendingOfferInput): Promise<CreatePendingOfferResult> {
    return this.withTx(async (client) => {
      const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        input.order_id,
      ]);
      if (!orderRes.rows[0]) return { offer: null, reason: 'ORDER_NOT_FOUND' };
      const order = coerceNums(orderRes.rows[0]) as unknown as OrderRecord;
      if (order.status !== 'READY') return { offer: null, reason: 'ORDER_NOT_READY' };
      if (order.rider_id !== null) return { offer: null, reason: 'ORDER_ALREADY_ASSIGNED' };

      const existing = await client.query(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED') LIMIT 1`,
        [input.order_id]
      );
      if (existing.rows[0]) return { offer: null, reason: 'ACTIVE_OFFER_EXISTS' };

      const riderRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [
        input.rider_id,
      ]);
      const rider = riderRes.rows[0] ? (coerceNums(riderRes.rows[0]) as unknown as UserRecord) : null;
      if (!rider || rider.active_orders >= rider.capacity) {
        return { offer: null, reason: 'RIDER_AT_CAPACITY' };
      }

      const ins = await client.query(
        `INSERT INTO dispatch_offers (
           id, order_id, rider_id, status, attempt_number, distance_km, batched,
           surge_multiplier, expires_at, responded_at, created_at
         ) VALUES ($1,$2,$3,'PENDING',$4,$5,$6,$7,$8,NULL,$9)
         RETURNING *`,
        [
          input.id,
          input.order_id,
          input.rider_id,
          input.attempt_number,
          input.distance_km,
          input.batched ? 1 : 0,
          input.surge_multiplier,
          input.expires_at,
          input.now,
        ]
      );
      return { offer: coerceNums(ins.rows[0]) as unknown as DispatchOfferRecord };
    });
  }

  async getOfferById(offerId: string): Promise<DispatchOfferRecord | null> {
    const { rows } = await this.pool.query('SELECT * FROM dispatch_offers WHERE id = $1', [
      offerId,
    ]);
    return rows[0] ? (coerceNums(rows[0]) as unknown as DispatchOfferRecord) : null;
  }

  async listOffersForOrder(orderId: string): Promise<DispatchOfferRecord[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM dispatch_offers WHERE order_id = $1 ORDER BY created_at ASC',
      [orderId]
    );
    return rows.map((r) => coerceNums(r) as unknown as DispatchOfferRecord);
  }

  async listPendingOffersForRider(riderId: string, now: number): Promise<DispatchOfferRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM dispatch_offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > $2
       ORDER BY created_at ASC`,
      [riderId, now]
    );
    return rows.map((r) => coerceNums(r) as unknown as DispatchOfferRecord);
  }

  async acceptOffer(offerId: string, riderId: string, now: number): Promise<AcceptOfferResult> {
    return this.withTx(async (client) => {
      // Deterministic lock order: dispatch_offers -> orders -> users
      const offerRes = await client.query(
        'SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE',
        [offerId]
      );
      if (!offerRes.rows[0]) {
        return { ok: false, code: 'OFFER_NOT_FOUND', message: 'Dispatch offer not found' };
      }
      const offer = coerceNums(offerRes.rows[0]) as unknown as DispatchOfferRecord;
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
        await client.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = $1 WHERE id = $2`,
          [now, offerId]
        );
        return { ok: false, code: 'OFFER_EXPIRED', message: 'Offer has already expired' };
      }

      const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        offer.order_id,
      ]);
      const order = orderRes.rows[0]
        ? (coerceNums(orderRes.rows[0]) as unknown as OrderRecord)
        : null;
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

      const riderRes = await client.query(
        `UPDATE users SET active_orders = active_orders + 1
         WHERE id = $1 AND role = 'rider' AND active_orders < capacity
         RETURNING *`,
        [riderId]
      );
      if (!riderRes.rows[0]) {
        return {
          ok: false,
          code: 'RIDER_AT_CAPACITY',
          message: 'Rider has reached maximum concurrent order capacity',
        };
      }

      const batchGroupId = offer.batched ? `batch-${riderId}` : null;
      const updOrder = await client.query(
        `UPDATE orders SET rider_id = $1, assigned_at = $2, batched = $3, batch_group_id = $4, updated_at = $2
         WHERE id = $5 AND status = 'READY' AND rider_id IS NULL
         RETURNING *`,
        [riderId, now, offer.batched ? 1 : 0, batchGroupId, offer.order_id]
      );
      if (!updOrder.rows[0]) {
        throw new Error('ORDER_ALREADY_ASSIGNED');
      }

      const updOffer = await client.query(
        `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = $1 WHERE id = $2 RETURNING *`,
        [now, offerId]
      );
      await client.query(
        `UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = $1
         WHERE order_id = $2 AND id != $3 AND status = 'PENDING'`,
        [now, offer.order_id, offerId]
      );
      await client.query(
        `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
         VALUES ($1,$2,'READY','READY',$3,'rider',$4,$5)`,
        [
          uuidv4(),
          offer.order_id,
          riderId,
          `Rider ${riderId} accepted dispatch offer ${offerId}`,
          now,
        ]
      );

      return {
        ok: true,
        offer: coerceNums(updOffer.rows[0]) as unknown as DispatchOfferRecord,
        order: coerceNums(updOrder.rows[0]) as unknown as OrderRecord,
        rider: coerceNums(riderRes.rows[0]) as unknown as UserRecord,
      };
    });
  }

  async rejectOffer(offerId: string, riderId: string, now: number): Promise<RejectOfferResult> {
    return this.withTx(async (client) => {
      const res = await client.query('SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE', [
        offerId,
      ]);
      if (!res.rows[0]) {
        return { ok: false, code: 'OFFER_NOT_FOUND', message: 'Dispatch offer not found' };
      }
      const offer = coerceNums(res.rows[0]) as unknown as DispatchOfferRecord;
      if (offer.rider_id !== riderId) {
        return { ok: false, code: 'WRONG_RIDER', message: 'This offer belongs to another rider' };
      }
      if (offer.status !== 'PENDING') {
        return { ok: false, code: 'OFFER_NOT_PENDING', message: 'Offer is no longer pending' };
      }
      const upd = await client.query(
        `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = $1 WHERE id = $2 RETURNING *`,
        [now, offerId]
      );
      return { ok: true, offer: coerceNums(upd.rows[0]) as unknown as DispatchOfferRecord };
    });
  }

  async expireStaleOffers(now: number): Promise<DispatchOfferRecord[]> {
    const { rows } = await this.pool.query(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = $1
       WHERE status = 'PENDING' AND expires_at <= $1
       RETURNING *`,
      [now]
    );
    return rows.map((r) => coerceNums(r) as unknown as DispatchOfferRecord);
  }

  async recordPaymentWebhook(input: PaymentWebhookInput): Promise<PaymentWebhookResult> {
    return this.withTx(async (client) => {
      const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        input.order_id,
      ]);
      const order = orderRes.rows[0]
        ? (coerceNums(orderRes.rows[0]) as unknown as OrderRecord)
        : null;

      const ins = await client.query(
        `INSERT INTO processed_webhooks (event_id, order_id, event_type, payload_hash, processed_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING *`,
        [
          input.event_id,
          order ? order.id : null,
          input.event_type,
          input.payload_hash,
          input.now,
        ]
      );

      if (!ins.rows[0]) {
        const existingRes = await client.query(
          'SELECT * FROM processed_webhooks WHERE event_id = $1',
          [input.event_id]
        );
        const webhook = coerceNums(existingRes.rows[0]) as unknown as ProcessedWebhookRecord;
        return { duplicate: true, order_found: !!order, order, webhook };
      }

      const webhook = coerceNums(ins.rows[0]) as unknown as ProcessedWebhookRecord;
      if (!order) return { duplicate: false, order_found: false, order: null, webhook };

      let updatedOrder = order;
      if (input.payment_status === 'PAID' && order.payment_status !== 'PAID') {
        const upd = await client.query(
          `UPDATE orders SET payment_status = 'PAID', paid_at = $1, updated_at = $1 WHERE id = $2 RETURNING *`,
          [input.now, order.id]
        );
        updatedOrder = coerceNums(upd.rows[0]) as unknown as OrderRecord;
        await client.query(
          `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
           VALUES ($1,$2,$3,$3,NULL,'system',$4,$5)`,
          [uuidv4(), order.id, order.status, `Payment webhook ${input.event_id} verified`, input.now]
        );
      } else if (input.payment_status === 'FAILED' && order.payment_status === 'PENDING') {
        const upd = await client.query(
          `UPDATE orders SET payment_status = 'FAILED', updated_at = $1 WHERE id = $2 RETURNING *`,
          [input.now, order.id]
        );
        updatedOrder = coerceNums(upd.rows[0]) as unknown as OrderRecord;
      }

      return { duplicate: false, order_found: true, order: updatedOrder, webhook };
    });
  }

  async getProcessedWebhook(eventId: string): Promise<ProcessedWebhookRecord | null> {
    const { rows } = await this.pool.query(
      'SELECT * FROM processed_webhooks WHERE event_id = $1',
      [eventId]
    );
    return rows[0] ? (coerceNums(rows[0]) as unknown as ProcessedWebhookRecord) : null;
  }

  async countDoubleAssignments(): Promise<number> {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM (
         SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED'
         GROUP BY order_id HAVING COUNT(*) > 1
       ) t`
    );
    return rows[0].cnt;
  }

  async countCapacityViolations(): Promise<number> {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM users
       WHERE role = 'rider' AND (active_orders > capacity OR active_orders < 0)`
    );
    return rows[0].cnt;
  }

  async getOrderStatusCounts(): Promise<Record<string, number>> {
    const { rows } = await this.pool.query(
      'SELECT status, COUNT(*)::int AS cnt FROM orders GROUP BY status'
    );
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.status] = r.cnt;
    return counts;
  }
}
