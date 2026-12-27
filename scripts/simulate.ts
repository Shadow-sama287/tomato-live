import crypto from 'node:crypto';

/**
 * G2: High-load HTTP simulator
 * Default: 200 orders and 100 moving riders against the real Tomato Live API.
 * Usage:
 *   npx tsx scripts/simulate.ts
 *   npx tsx scripts/simulate.ts --url=http://localhost:3000 --orders=300 --riders=100
 */

function parseArg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const BASE_URL = parseArg('url', process.env.SIM_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const TOTAL_ORDERS = Number(parseArg('orders', '200'));
const TOTAL_RIDERS = Number(parseArg('riders', '100'));
const TOTAL_RESTAURANTS = Number(parseArg('restaurants', '10'));
const TOTAL_CUSTOMERS = Number(parseArg('customers', '25'));
const WEBHOOK_SECRET = parseArg('secret', process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test');

function signWebhook(body: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function api<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string>) ?? {}),
  };
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function main() {
  const startedAt = Date.now();
  console.log(`\n[Tomato Live Simulator] Target=${BASE_URL} Orders=${TOTAL_ORDERS} Riders=${TOTAL_RIDERS}`);

  // 1. Provision actors via /api/eval/actors
  const actorsRes = await api<{
    riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }>;
    restaurants: Array<{ id: string; token: string; lat: number; lng: number }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: TOTAL_RIDERS,
      restaurants: TOTAL_RESTAURANTS,
      customers: TOTAL_CUSTOMERS,
      near: { lat: 12.9716, lng: 77.6312 },
      rider_capacity: 2,
    }),
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to provision eval actors: HTTP ${actorsRes.status} ${JSON.stringify(actorsRes.data)}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;
  console.log(`Provisioned ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  // Keep moving riders pinging GPS in the background
  let running = true;
  const riderCoords = new Map(riders.map((r) => [r.id, { lat: r.lat, lng: r.lng }]));

  let offersAccepted = 0;
  let offersFailed = 0;
  let rateLimited429 = 0;
  let ordersDelivered = 0;
  const orderAssignments = new Map<string, string>();
  let doubleAssignments = 0;

  const riderLoop = Promise.all(
    riders.map(async (r) => {
      while (running) {
        const cur = riderCoords.get(r.id)!;
        cur.lat = Number((cur.lat + (Math.random() - 0.5) * 0.0008).toFixed(6));
        cur.lng = Number((cur.lng + (Math.random() - 0.5) * 0.0008).toFixed(6));
        const locRes = await api(`/api/riders/${r.id}/location`, {
          method: 'POST',
          token: r.token,
          body: JSON.stringify({ lat: cur.lat, lng: cur.lng, speed_kmh: 24, heading: 90 }),
        }).catch(() => ({ status: 500, data: {} }));
        if (locRes.status === 429) rateLimited429++;

        const offRes = await api<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `/api/riders/${r.id}/offers`,
          { token: r.token }
        ).catch(() => ({ status: 500, data: { offers: [] } }));
        if (offRes.status === 429) rateLimited429++;

        for (const off of offRes.data.offers ?? []) {
          const acc = await api<{ ok?: boolean; rider_id?: string }>(
            `/api/riders/${r.id}/offers/${off.offer_id}/accept`,
            { method: 'POST', token: r.token }
          );
          if (acc.status === 429) {
            rateLimited429++;
          } else if (acc.status === 200) {
            offersAccepted++;
            const prev = orderAssignments.get(off.order_id);
            if (prev && prev !== r.id) {
              doubleAssignments++;
            }
            orderAssignments.set(off.order_id, r.id);

            // Fast-forward PICKED_UP -> DELIVERED to keep rider capacity turning over
            await api(`/api/orders/${off.order_id}/status`, {
              method: 'POST',
              token: r.token,
              body: JSON.stringify({ status: 'PICKED_UP' }),
            });
            const del = await api(`/api/orders/${off.order_id}/status`, {
              method: 'POST',
              token: r.token,
              body: JSON.stringify({ status: 'DELIVERED' }),
            });
            if (del.status === 200) ordersDelivered++;
          } else {
            offersFailed++;
          }
        }

        await new Promise((res) => setTimeout(res, 350));
      }
    })
  );

  // 2. Create orders in concurrent waves
  let ordersCreated = 0;
  const waveSize = 20;
  for (let i = 0; i < TOTAL_ORDERS; i += waveSize) {
    const batch = Array.from({ length: Math.min(waveSize, TOTAL_ORDERS - i) }, async (_, j) => {
      const idx = i + j;
      const cust = customers[idx % customers.length];
      const rest = restaurants[idx % restaurants.length];
      const create = await api<{ id: string }>('/api/orders', {
        method: 'POST',
        token: cust.token,
        headers: { 'Idempotency-Key': `sim-${startedAt}-${idx}` },
        body: JSON.stringify({
          restaurant_id: rest.id,
          total: 180 + (idx % 5) * 60,
          pickup_location: { lat: rest.lat, lng: rest.lng },
          dropoff_location: {
            lat: Number((rest.lat + (Math.random() - 0.5) * 0.02).toFixed(6)),
            lng: Number((rest.lng + (Math.random() - 0.5) * 0.02).toFixed(6)),
          },
        }),
      });
      if (create.status === 429) rateLimited429++;
      if (create.status !== 201 && create.status !== 200) return;
      ordersCreated++;
      const orderId = create.data.id;

      const whBody = JSON.stringify({
        id: `evt_sim_${startedAt}_${idx}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 240 },
      });
      await api('/api/payments/webhook', {
        method: 'POST',
        headers: { 'X-Signature': signWebhook(whBody) },
        body: whBody,
      });

      await api(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: rest.token,
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      await api(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: rest.token,
        body: JSON.stringify({ status: 'READY' }),
      });
    });
    await Promise.all(batch);
  }

  // Wait for deliveries to drain
  const deadline = Date.now() + 25_000;
  while (ordersDelivered < ordersCreated && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
  }

  running = false;
  await riderLoop;

  const loginAdmin = await api<{ token: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'admin@tomato.live', password: 'password123' }),
  });
  if (loginAdmin.status !== 200 || !loginAdmin.data.token) {
    throw new Error(`Admin login failed with HTTP ${loginAdmin.status}`);
  }
  const overview = await api<{
    kpis: { double_assignments: number; capacity_violations: number };
  }>('/api/ops/overview', { token: loginAdmin.data.token });
  if (overview.status !== 200 || !overview.data.kpis) {
    throw new Error(`Ops overview check failed with HTTP ${overview.status}`);
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log('\n=== Simulation Report ===');
  console.log(
    JSON.stringify(
      {
        elapsed_seconds: Number(elapsedSec),
        riders: TOTAL_RIDERS,
        orders_created: ordersCreated,
        offers_accepted: offersAccepted,
        offers_rejected_or_race_lost: offersFailed,
        rate_limited_429: rateLimited429,
        orders_delivered: ordersDelivered,
        double_assignments_client: doubleAssignments,
        double_assignments_db: overview.data.kpis.double_assignments,
        capacity_violations_db: overview.data.kpis.capacity_violations,
      },
      null,
      2
    )
  );

  if (
    ordersCreated !== TOTAL_ORDERS ||
    doubleAssignments > 0 ||
    overview.data.kpis.double_assignments > 0 ||
    overview.data.kpis.capacity_violations > 0
  ) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulation failed:', err);
  process.exit(1);
});
