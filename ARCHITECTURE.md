# Tomato Live — System Architecture

## 1. High-Level Architecture

```mermaid
flowchart LR
  Clients["Customers / Restaurants / Riders / Ops UI"] --> Express["Express API + Auth + Rate Limiter"]
  PaymentProvider["Payment Provider"] -->|"HMAC-SHA256 X-Signature"| Express

  Express --> OrderSvc["Order Service & State Machine"]
  Express --> RiderSvc["Rider Telemetry & Offer API"]
  Express --> SupportAI["AI Support Agent (Tool Calls)"]
  Express --> OpsAPI["Ops & Surge API"]

  OrderSvc -->|"READY order job"| Queue["Async Dispatch Queue (Memory / Redis)"]
  Queue --> Worker["Dispatch Worker + 1s Timeout Sweeper + 5s Offline Reaper"]
  Worker --> Geo["Location Store (Spatial Grid / Redis GEO)"]
  Worker --> DB["DB Repository (SQLite WAL / Postgres FOR UPDATE)"]

  RiderSvc -->|"5s GPS pings"| Geo
  RiderSvc -->|"Atomic Accept Tx"| DB
  OrderSvc --> DB
  SupportAI --> DB
  SupportAI --> Geo

  OrderSvc --> Broker["Realtime Broker (EventEmitter / Redis PubSub)"]
  RiderSvc --> Broker
  Worker --> Broker
  Broker --> SSE["SSE: /api/orders/:id/track & /api/ops/stream"]
  Broker --> WS["WebSocket: /ws/orders/:id/track & /ws/ops"]
```

---

## 2. Data Model

```mermaid
erDiagram
  USERS ||--o{ ORDERS : "places / prepares / delivers"
  ORDERS ||--o{ ORDER_EVENTS : "records"
  ORDERS ||--o{ DISPATCH_OFFERS : "offered via"
  USERS ||--o{ DISPATCH_OFFERS : "receives"
  ORDERS ||--o{ PROCESSED_WEBHOOKS : "paid via"

  USERS {
    text id PK
    text role "customer|restaurant|rider|admin"
    int capacity "max concurrent orders"
    int active_orders "CHECK 0 <= active_orders <= capacity"
    float lat
    float lng
  }

  ORDERS {
    text id PK
    text customer_id FK
    text restaurant_id FK
    text rider_id FK
    text status "PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED"
    text payment_status "PENDING|PAID|FAILED"
    float total
    int eta_seconds
    float surge_multiplier
    int batched
    text idempotency_key UK
  }

  DISPATCH_OFFERS {
    text id PK
    text order_id FK
    text rider_id FK
    text status "PENDING|ACCEPTED|REJECTED|EXPIRED|SUPERSEDED"
    int attempt_number
    float distance_km
    bigint expires_at
  }

  PROCESSED_WEBHOOKS {
    text event_id PK
    text order_id FK
    text event_type
    bigint processed_at
  }
```

---

## 3. Walkthrough: Critical Concurrency Questions

### How do you prevent double assignment?
Defense in depth across three layers:
1. **Queue / Offer layer**: `createPendingOffer` runs in an atomic transaction checking that the order is `READY`, `rider_id IS NULL`, and has no active `PENDING` or `ACCEPTED` offer. A partial unique index (`uq_dispatch_offers_one_accepted` and `uq_dispatch_offers_one_pending`) guarantees at the database level that an order can never hold two active or accepted offers.
2. **Atomic offer acceptance transaction**: `acceptOffer` runs inside `BEGIN IMMEDIATE` (SQLite) or `BEGIN` with deterministic row lock ordering `dispatch_offers -> orders -> users` using `SELECT ... FOR UPDATE` (PostgreSQL). It executes:
   - Conditional rider capacity update: `UPDATE users SET active_orders = active_orders + 1 WHERE id = ? AND active_orders < capacity`
   - Conditional order assignment: `UPDATE orders SET rider_id = ? WHERE id = ? AND status = 'READY' AND rider_id IS NULL`
   - Offer state flip to `ACCEPTED` and superseding any other pending offers.
   If either conditional update returns `0` affected rows, the entire transaction rolls back and returns `409 Conflict`.
3. **Database check constraint**: `CHECK (active_orders >= 0 AND active_orders <= capacity)` makes capacity overflow physically impossible even under application bugs.

Verified by `tests/dispatch.race.test.ts` (50 concurrent accepts -> exactly 1 winner; 20 competing orders for 1 rider of capacity 2 -> exactly 2 assigned).

### What happens when a rider accepts after the timeout?
Two mechanisms protect against late accepts:
1. **Inline expiry check inside the acceptance transaction**: Even if the 1-second background sweeper hasn't run yet, `acceptOffer` compares `offer.expires_at <= now` inside the lock. If expired, it flips the offer to `EXPIRED`, rejects the request with `409 OFFER_EXPIRED`, and enqueues the next dispatch attempt excluding the timed-out rider.
2. **Active timeout sweeper & delayed queue check**: Every `1s` (plus a delayed `CHECK_OFFER_TIMEOUT` job scheduled at `offerTimeoutSeconds * 1000 + 80ms`), stale `PENDING` offers are atomically transitioned to `EXPIRED` and cascaded to the next nearest eligible rider across expanding radii (`5km -> 10km -> 25km`). If a late accept arrives after cascade, it hits `status !== 'PENDING'` (or `rider_id !== NULL`) and receives `409`.

### How do location writes scale?
At 50,000 orders/day with ~2,000 active riders pinging every 5 seconds, ingestion is **~400 writes/sec** (bursting to 1,000–2,000 writes/sec during dinner peaks).
- **Decoupled hot-path storage**: `POST /api/riders/:id/location` does **not** perform heavy SQL table writes per ping. It writes directly to the O(log N) **Redis GEO + ZSET (`LAST_SEEN`)** store (or O(1) spatial grid buckets in single-node mode).
- **Efficient nearest-rider queries**: `GEOSEARCH ... BYRADIUS ... ASC` (or 3×3 spatial grid ring lookup) inspects only nearby cells instead of scanning all riders.
- **Heartbeat-driven offline eviction**: Riders silent beyond `RIDER_OFFLINE_SECONDS` (`60s`) are filtered out on read and physically pruned by the 5-second reaper job.
- **Horizontal scaling path**: Because the realtime broker bridges via Redis Pub/Sub and dispatch jobs live in Redis lists/ZSETs, multiple stateless API nodes and dispatch workers can scale horizontally behind a load balancer without sticky sessions.

---

## 4. Trade-offs & Future Evolution

| Decision | Benefit | Trade-off / Next Step |
|---|---|---|
| Dual DB adapter (SQLite WAL + Postgres) | Zero-dependency local review & tests; production-ready Postgres via `DATABASE_URL` | Single-node SQLite serializes writes; Postgres recommended for multi-node production |
| Dual Geo/Queue/PubSub adapter (Memory + Redis) | Instant local spin-up without Docker | Add Redis Sentinel / Cluster for HA production |
| Gemini + deterministic grounded fallback | Never hallucinates order status even without API keys | Add semantic conversation memory & refund workflows |
| Haversine × 1.35 road factor ETA | Sub-millisecond calculation with zero external API latency/cost | Plug in OSRM/Mapbox matrix API with historical traffic buckets |
