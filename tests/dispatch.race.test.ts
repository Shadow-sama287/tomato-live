import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTomatoApp, TomatoAppContext } from '../src/app';
import { signWebhookPayload } from '../src/modules/payments/signature';

/**
 * G1: Concurrency & Race Condition Integration Tests
 * Proves the core dispatch invariants:
 *  - Never two riders for one order
 *  - Never more than capacity for one rider
 *  - Post-timeout accept is strictly rejected
 */
describe('Dispatch Concurrency & Race Safety (G1)', () => {
  let ctx: TomatoAppContext;
  const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    ctx = await createTomatoApp({
      sqlitePath: ':memory:',
      webhookSecret: WEBHOOK_SECRET,
      enableEvalEndpoints: true,
      offerTimeoutSeconds: 30,
      rateLimitEnabled: false,
    });
  });

  afterAll(async () => {
    await ctx.shutdown();
  });

  async function createReadyOrder(rest: { id: string; token: string; lat: number; lng: number }, custToken: string) {
    const orderRes = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${custToken}`)
      .send({
        restaurant_id: rest.id,
        total: 300,
        pickup_location: { lat: rest.lat, lng: rest.lng },
        dropoff_location: { lat: rest.lat + 0.01, lng: rest.lng + 0.01 },
      });
    const orderId = orderRes.body.id;

    const whBody = JSON.stringify({
      id: `evt_race_${uuidv4()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 300 },
    });
    await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(WEBHOOK_SECRET, whBody))
      .send(whBody);

    await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });

    return orderId;
  }

  async function waitForOfferForOrder(orderId: string, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const offers = await ctx.db.listOffersForOrder(orderId);
      const pending = offers.find((o) => o.status === 'PENDING');
      if (pending) return pending;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`No pending offer created for order ${orderId}`);
  }

  it('50 concurrent accepts on the same offer: exactly 1 succeeds, 49 fail, 0 double assignments', async () => {
    const actors = await request(ctx.app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 11.91, lng: 76.61 }, rider_capacity: 5 });
    const rider = actors.body.riders[0];
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];

    // Pin rider directly at restaurant in an isolated coordinate band so it is unambiguously nearest
    await ctx.locationStore.upsertLocation(rider.id, rest.lat, rest.lng, 0, 20, Date.now());

    const orderId = await createReadyOrder(rest, cust.token);
    const offer = await waitForOfferForOrder(orderId);
    expect(offer.rider_id).toBe(rider.id);

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        request(ctx.app)
          .post(`/api/riders/${rider.id}/offers/${offer.id}/accept`)
          .set('Authorization', `Bearer ${rider.token}`)
      )
    );

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);

    expect(successes.length).toBe(1);
    expect(conflicts.length).toBe(49);
    expect(await ctx.db.countDoubleAssignments()).toBe(0);
    expect(await ctx.db.countCapacityViolations()).toBe(0);

    const updatedRider = await ctx.db.getUserById(rider.id);
    expect(updatedRider!.active_orders).toBe(1);
  });

  it('20 concurrent orders competing for 1 rider (capacity=2): rider never exceeds capacity', async () => {
    const actors = await request(ctx.app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.42, lng: 77.12 }, rider_capacity: 2 });
    const rider = actors.body.riders[0];
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];

    // Pin rider directly at restaurant so it is unambiguously nearest
    await ctx.locationStore.upsertLocation(rider.id, rest.lat, rest.lng, 0, 20, Date.now());

    const orderIds = await Promise.all(
      Array.from({ length: 20 }, () => createReadyOrder(rest, cust.token))
    );

    // Create explicit offers directly in DB against the single rider (superseding any async offer race)
    const offerIds: string[] = [];
    for (const oid of orderIds) {
      const existing = await ctx.db.listOffersForOrder(oid);
      const pending = existing.find((o) => o.status === 'PENDING' && o.rider_id === rider.id);
      if (pending) {
        offerIds.push(pending.id);
        continue;
      }
      const offerId = uuidv4();
      const created = await ctx.db.createPendingOffer({
        id: offerId,
        order_id: oid,
        rider_id: rider.id,
        attempt_number: 1,
        distance_km: 0.1,
        batched: false,
        surge_multiplier: 1.0,
        expires_at: Date.now() + 30_000,
        now: Date.now(),
      });
      if (created.offer) offerIds.push(created.offer.id);
    }

    expect(offerIds.length).toBe(20);

    const results = await Promise.all(
      offerIds.map((offerId) =>
        request(ctx.app)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`)
      )
    );

    const successes = results.filter((r) => r.status === 200);
    const rejected = results.filter((r) => r.status === 409);

    expect(successes.length).toBe(2);
    expect(rejected.length).toBe(18);
    expect(await ctx.db.countCapacityViolations()).toBe(0);
    expect(await ctx.db.countDoubleAssignments()).toBe(0);

    const updatedRider = await ctx.db.getUserById(rider.id);
    expect(updatedRider!.active_orders).toBe(2);
  });

  it('accepting an offer after timeout is strictly rejected with 409 OFFER_EXPIRED', async () => {
    const actors = await request(ctx.app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.15, lng: 76.95 }, rider_capacity: 2 });
    const [r1] = actors.body.riders;
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];

    // Place rider right at restaurant
    await ctx.locationStore.upsertLocation(r1.id, rest.lat, rest.lng, 0, 20, Date.now());

    const orderRes = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({
        restaurant_id: rest.id,
        total: 300,
        pickup_location: { lat: rest.lat, lng: rest.lng },
        dropoff_location: { lat: rest.lat + 0.01, lng: rest.lng + 0.01 },
      });
    const orderId = orderRes.body.id;

    const whBody = JSON.stringify({
      id: `evt_exp_${uuidv4()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 300 },
    });
    await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(WEBHOOK_SECRET, whBody))
      .send(whBody);

    await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });

    // Grab the real pending offer generated by dispatch worker OR create one before sweeping
    const existingOffer = await waitForOfferForOrder(orderId).catch(() => null);
    let offerId: string;
    let targetRider = r1;

    if (existingOffer) {
      offerId = existingOffer.id;
      const found = actors.body.riders.find((x: { id: string }) => x.id === existingOffer.rider_id);
      if (found) targetRider = found;
      // Manually backdate expires_at by inserting an already-expired offer after marking stale via repo directly
      const expiredOffer = await ctx.db.getOfferById(offerId);
      expect(expiredOffer).not.toBeNull();
      // Reject cleanly via direct repo call so we can test expired offer creation with exact expires_at < now
      await ctx.db.rejectOffer(offerId, targetRider.id, Date.now());
    }

    const lateOfferId = uuidv4();
    const created = await ctx.db.createPendingOffer({
      id: lateOfferId,
      order_id: orderId,
      rider_id: r1.id,
      attempt_number: 2,
      distance_km: 0.1,
      batched: false,
      surge_multiplier: 1.0,
      expires_at: Date.now() - 50, // expired 50ms ago
      now: Date.now() - 1000,
    });
    expect(created.offer).not.toBeNull();

    const res = await request(ctx.app)
      .post(`/api/riders/${r1.id}/offers/${lateOfferId}/accept`)
      .set('Authorization', `Bearer ${r1.token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');

    const order = await ctx.db.getOrderById(orderId);
    expect(order!.rider_id).toBeNull();
  });
});
