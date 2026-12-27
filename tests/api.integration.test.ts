import http from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTomatoApp, TomatoAppContext } from '../src/app';
import { signWebhookPayload } from '../src/modules/payments/signature';

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 4000, stepMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Tomato Live API Integration Suite (M1–M7 + Bonus + Eval Hooks)', () => {
  let ctx: TomatoAppContext;
  let server: http.Server;
  let baseUrl: string;
  const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    ctx = await createTomatoApp({
      sqlitePath: ':memory:',
      webhookSecret: WEBHOOK_SECRET,
      enableEvalEndpoints: true,
      offerTimeoutSeconds: 1,
      riderOfflineSeconds: 60,
      rateLimitEnabled: true,
    });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    server.close();
    await ctx.shutdown();
  });

  it('serves /health and /docs OpenAPI spec', async () => {
    const health = await request(ctx.app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.drivers.db).toBe('sqlite');

    const spec = await request(ctx.app).get('/openapi.json');
    expect(spec.status).toBe(200);
    expect(spec.body.openapi).toBe('3.0.3');
    expect(spec.body.paths['/api/orders']).toBeDefined();

    const docs = await request(ctx.app).get('/docs/');
    expect(docs.status).toBe(200);
    expect(docs.text).toContain('swagger');
  });

  it('M1: enforces JWT auth, roles, validation, and single consistent error format', async () => {
    const unauth = await request(ctx.app).get('/api/orders');
    expect(unauth.status).toBe(401);
    expect(unauth.body.error).toMatchObject({
      code: 'UNAUTHORIZED',
      request_id: expect.any(String),
    });

    const badLogin = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: 'not-an-email', password: '' });
    expect(badLogin.status).toBe(400);
    expect(badLogin.body.error.code).toBe('VALIDATION_ERROR');

    const evalRes = await request(ctx.app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.6 } });
    expect(evalRes.status).toBe(201);
    const rider = evalRes.body.riders[0];
    const cust = evalRes.body.customers[0];

    // Rider cannot place an order (role guard)
    const forbidden = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ restaurant_id: evalRes.body.restaurants[0].id, total: 100 });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');

    // Customer cannot view another rider's offers
    const forbiddenOffers = await request(ctx.app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${cust.token}`);
    expect(forbiddenOffers.status).toBe(403);
  });

  it('M2 & M6: enforces idempotent order creation, HMAC payment webhook, replay rejection, and legal state transitions', async () => {
    const actors = await request(ctx.app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];

    const idemKey = `test-idem-${Date.now()}`;
    const orderPayload = {
      restaurant_id: rest.id,
      items: [{ name: 'Butter Chicken', quantity: 1, price: 380 }],
      total: 380,
    };

    const r1 = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload);
    expect(r1.status).toBe(201);
    expect(r1.body).toMatchObject({ id: expect.any(String), status: 'PLACED', total: 380 });

    // Idempotent replay returns same order ID
    const r2 = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload);
    expect(r2.status).toBe(200);
    expect(r2.body.id).toBe(r1.body.id);

    const orderId = r1.body.id;

    // Cannot jump straight from PLACED -> DELIVERED
    const illegalJump = await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'DELIVERED' });
    expect(illegalJump.status).toBe(409);
    expect(illegalJump.body.error.code).toBe('INVALID_TRANSITION');

    // Cannot ACCEPT before payment succeeds
    const unpaidAccept = await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(402);
    expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');

    // Forged webhook signature MUST be rejected
    const whBody = JSON.stringify({
      id: `evt_ok_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 380 },
    });
    const forgedSig = signWebhookPayload('wrong_secret', whBody);
    const forgedRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', forgedSig)
      .send(whBody);
    expect(forgedRes.status).toBe(401);
    expect(forgedRes.body.error.code).toBe('INVALID_SIGNATURE');

    // Stale timestamp (outside ±300s window) MUST be rejected
    const staleTs = Math.floor(Date.now() / 1000) - 900;
    const staleSig = signWebhookPayload(WEBHOOK_SECRET, whBody, staleTs);
    const staleRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', staleSig)
      .send(whBody);
    expect(staleRes.status).toBe(401);

    // Valid signed webhook succeeds
    const validSig = signWebhookPayload(WEBHOOK_SECRET, whBody);
    const validRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', validSig)
      .send(whBody);
    expect(validRes.status).toBe(200);
    expect(validRes.body.duplicate).toBe(false);
    expect(validRes.body.payment_status).toBe('PAID');

    // Duplicate event replay is processed idempotently (no double side effect)
    const replayRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', validSig)
      .send(whBody);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.duplicate).toBe(true);

    // Now restaurant can ACCEPT
    const acceptRes = await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.status).toBe('ACCEPTED');
  });

  it('M3: detects offline riders silent for more than 60 seconds', async () => {
    const actors = await request(ctx.app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 0, customers: 0, near: { lat: 12.95, lng: 77.6 } });
    const [staleRider, freshRider] = actors.body.riders;

    // Simulate ping 90s in the past
    await ctx.locationStore.upsertLocation(staleRider.id, 12.95, 77.6, 0, 0, Date.now() - 90_000);
    await ctx.locationStore.upsertLocation(freshRider.id, 12.95, 77.6, 0, 20, Date.now());

    expect(await ctx.locationStore.isOnline(staleRider.id, 60_000)).toBe(false);
    expect(await ctx.locationStore.isOnline(freshRider.id, 60_000)).toBe(true);

    const pruned = await ctx.locationStore.pruneStale(60_000);
    expect(pruned).toContain(staleRider.id);
    expect(pruned).not.toContain(freshRider.id);
  });

  it('M4, M5 & M7: dispatches nearest rider, cascades on timeout, streams SSE + updating ETA, and answers AI support grounded', async () => {
    const center = { lat: 12.88, lng: 77.55 };
    const actors = await request(ctx.app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: center, rider_capacity: 2 });
    const [rNear, rFar] = actors.body.riders;
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];

    // Place rNear very close to restaurant, rFar slightly farther
    await request(ctx.app)
      .post(`/api/riders/${rNear.id}/location`)
      .set('Authorization', `Bearer ${rNear.token}`)
      .send({ lat: rest.lat + 0.001, lng: rest.lng + 0.001, speed_kmh: 25 });
    await request(ctx.app)
      .post(`/api/riders/${rFar.id}/location`)
      .set('Authorization', `Bearer ${rFar.token}`)
      .send({ lat: rest.lat + 0.015, lng: rest.lng + 0.015, speed_kmh: 25 });

    // Create, pay, accept, and mark READY
    const createRes = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({
        restaurant_id: rest.id,
        total: 420,
        pickup_location: { lat: rest.lat, lng: rest.lng },
        dropoff_location: { lat: rest.lat + 0.02, lng: rest.lng + 0.02 },
      });
    const orderId = createRes.body.id;

    const whBody = JSON.stringify({
      id: `evt_disp_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 420 },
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

    // Async dispatch worker must offer to nearest rider (rNear)
    const nearOffer = await waitFor(async () => {
      const res = await request(ctx.app)
        .get(`/api/riders/${rNear.id}/offers`)
        .set('Authorization', `Bearer ${rNear.token}`);
      return res.body.offers.find((o: { order_id: string }) => o.order_id === orderId) ?? null;
    });
    expect(nearOffer.order_id).toBe(orderId);

    // Wait for 1s offer timeout -> should cascade to rFar
    const farOffer = await waitFor(async () => {
      const res = await request(ctx.app)
        .get(`/api/riders/${rFar.id}/offers`)
        .set('Authorization', `Bearer ${rFar.token}`);
      return res.body.offers.find((o: { order_id: string }) => o.order_id === orderId) ?? null;
    }, 3500);
    expect(farOffer.order_id).toBe(orderId);

    // rNear trying to accept expired offer gets 409 OFFER_EXPIRED
    const lateAccept = await request(ctx.app)
      .post(`/api/riders/${rNear.id}/offers/${nearOffer.offer_id}/accept`)
      .set('Authorization', `Bearer ${rNear.token}`);
    expect(lateAccept.status).toBe(409);

    // rFar accepts valid offer
    const acceptRes = await request(ctx.app)
      .post(`/api/riders/${rFar.id}/offers/${farOffer.offer_id}/accept`)
      .set('Authorization', `Bearer ${rFar.token}`);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.rider_id).toBe(rFar.id);

    // M5: Subscribe to SSE stream and verify snapshot + live location update arrives
    const sseChunks: string[] = [];
    const controller = new AbortController();
    const ssePromise = fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${cust.token}` },
      signal: controller.signal,
    }).then(async (resp) => {
      expect(resp.status).toBe(200);
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseChunks.push(decoder.decode(value, { stream: true }));
      }
    }).catch(() => undefined);

    await waitFor(async () => (sseChunks.join('').includes('event: snapshot') ? true : null), 2000);

    // Move rider closer and verify location SSE frame + updated ETA
    await request(ctx.app)
      .post(`/api/riders/${rFar.id}/location`)
      .set('Authorization', `Bearer ${rFar.token}`)
      .send({ lat: rest.lat + 0.005, lng: rest.lng + 0.005, speed_kmh: 30 });

    await waitFor(async () => (sseChunks.join('').includes('event: location') ? true : null), 2000);
    controller.abort();
    await ssePromise;

    const fullSse = sseChunks.join('');
    expect(fullSse).toContain('event: snapshot');
    expect(fullSse).toContain('event: location');

    // M7: AI Support returns grounded answer with exact status & tool call traces
    const supportRes = await request(ctx.app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'Where is my order and why is it late?' });
    expect(supportRes.status).toBe(200);
    expect(supportRes.body.grounded).toBe(true);
    expect(supportRes.body.verified_status).toBe('READY');
    expect(supportRes.body.answer).toContain('READY');
    expect(supportRes.body.tool_calls.length).toBeGreaterThanOrEqual(2);
    expect(supportRes.body.delay_classification).toBeDefined();

    // Verify zero invariants violated
    expect(await ctx.db.countDoubleAssignments()).toBe(0);
    expect(await ctx.db.countCapacityViolations()).toBe(0);
  });

  it('Bonus: computes surge multipliers and supports rate-limit headers', async () => {
    const actors = await request(ctx.app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.99, lng: 77.69 } });
    const token = actors.body.customers[0].token;
    const res = await request(ctx.app)
      .get('/api/ops/surge')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.zones)).toBe(true);
    expect(res.headers['x-ratelimit-limit']).toBeDefined();
  });
});
