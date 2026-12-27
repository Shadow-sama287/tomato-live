# Tomato Live: Order Dispatch & Live Tracking Backend

Production-grade, race-safe order dispatch, live tracking, payment webhook verification, grounded AI support, and operational mission control console built for **50,000 orders/day** city scale.

- **Interactive Console**: `/` (React 19 + Vite + Tailwind CSS v4)
- **OpenAPI / Swagger UI**: `/docs` (JSON spec at `/openapi.json`)
- **Health Check**: `/health`
- **WebSocket Tracking**: `/ws/orders/:id/track` and `/ws/ops`

---

## Quick Start (Zero External Dependencies)

Works out-of-the-box on Node.js 24+ using native `node:sqlite` (WAL mode), in-memory spatial grid geo store, async dispatch queue, and SSE/WebSocket realtime broker. Set `DATABASE_URL` and/or `REDIS_URL` to automatically switch to **PostgreSQL (`SELECT ... FOR UPDATE`)** and **Redis (`GEOADD`/`GEOSEARCH` + Pub/Sub + delayed queue)**.

```bash
# 1. Install backend + frontend dependencies
npm install
npm --prefix web install

# 2. Configure environment (optional — sensible defaults built in)
cp .env.example .env

# 3. Build server + React console
npm run build

# 4. Run the single deployable server
npm start
```

### Docker Compose (Postgres + Redis + App)

```bash
docker compose up --build
```

---

## Environment Variables (`.env.example`)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP + WebSocket port |
| `JWT_SECRET` | dev secret | Signing key for JWT tokens |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `POST /api/payments/webhook` |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay window tolerance (±5 min) |
| `ENABLE_EVAL_ENDPOINTS` | `true` | Gates `POST /api/eval/actors` |
| `OFFER_TIMEOUT_SECONDS` | `30` | Dispatch offer accept window before cascading |
| `RIDER_OFFLINE_SECONDS` | `60` | Silence threshold before marking rider offline |
| `SQLITE_PATH` | `./data/tomato.db` | Local SQLite DB file path |
| `DATABASE_URL` | *(unset)* | Auto-enables PostgreSQL repository |
| `REDIS_URL` | *(unset)* | Auto-enables Redis GEO + queue + Pub/Sub |
| `RATE_LIMIT_ENABLED` | `true` | Sliding-window rate limiter with `X-RateLimit-*` headers |
| `GEMINI_API_KEY` | *(unset)* | Enables Gemini function-calling for AI Support |

---

## Pre-Seeded Test Logins

Password for all seeded demo accounts: `password123`

| Role | Email | Notes |
|---|---|---|
| `admin` | `admin@tomato.live` | Full Mission Control access |
| `customer` | `customer@tomato.live` | Place & track orders |
| `restaurant` | `restaurant@tomato.live` | Indiranagar Spice House (also `koramangala@`, `mgroad@`) |
| `rider` | `rider@tomato.live` | Rohan Verma (also `rider2@`–`rider5@`) |

---

## Required API Contract & Automated Test Hooks

| Method & Path | Description |
|---|---|
| `POST /api/orders` | Create order (honors `Idempotency-Key` header; returns `id`, `status`, `total`) |
| `GET /api/orders/:id` | Fetch order snapshot, live `rider_location`, `eta_seconds`, events & offers |
| `POST /api/orders/:id/status` | Strict state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, cancellation rules, payment gate) |
| `POST /api/riders/:id/location` | High-frequency GPS ping ingestion (5s interval, 60s offline TTL) |
| `GET /api/riders/:id/offers` | Returns `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic race-safe offer acceptance |
| `POST /api/riders/:id/offers/:offerId/reject` | Reject offer and immediately cascade to next rider |
| `GET /api/orders/:id/track` | Realtime SSE stream (`snapshot`, `status`, `location` + dynamic ETA) |
| `WS /ws/orders/:id/track` | Realtime WebSocket mirror of the SSE stream |
| `POST /api/payments/webhook` | HMAC-SHA256 verified (`X-Signature: t=<unix>,v1=<hex>`), replay-safe & idempotent |
| `POST /api/support/ask` | Grounded AI support agent with live tool calls + delay classification |
| `POST /api/eval/actors` | Test hook provisioning riders/restaurants/customers with JWTs |
| `GET /docs` | Interactive OpenAPI / Swagger UI documentation |

---

## Verification & Load Simulation

```bash
# Run integration + concurrency race test suites (G1)
npm test

# Run standalone HTTP simulator: 200 orders, 100 moving riders (G2)
npm run simulate

# Eval stress profile: 300 orders, 100 moving riders
npx tsx scripts/simulate.ts --orders=300 --riders=100
```

---

## Feature Status Checklist

- [x] **M1** Auth & roles (`customer`, `restaurant`, `rider`, `admin`), Zod validation, consistent error JSON `{ error: { code, message, details?, request_id } }`
- [x] **M2** Strict order state machine with cancellation & payment rules + idempotent order creation (`Idempotency-Key`)
- [x] **M3** High-frequency rider location store (spatial grid / Redis GEO) + 60s silent-rider offline detection
- [x] **M4** Async dispatch worker via queue (never inside HTTP request), nearest-rider radius expansion, 30s timeout cascade, zero double-assignment & capacity safety
- [x] **M5** Live SSE (`GET /api/orders/:id/track`) & WebSocket tracking with dynamic road-factor ETA
- [x] **M6** HMAC-SHA256 payment webhook verification, ±300s timestamp replay guard, idempotent `processed_webhooks`, payment gate before `ACCEPTED`
- [x] **M7** Grounded AI Support (`POST /api/support/ask`) with Gemini function calling + deterministic grounded tool-call fallback + delay classifier
- [x] **G1** Integration & concurrency race test suite (`50` concurrent accepts, `20` competing orders for capacity `2`, post-timeout accept rejection)
- [x] **G2** Standalone simulator script (`scripts/simulate.ts`) for 200 orders & 100 moving riders
- [x] **Bonus** Route batching (up to 2 compatible orders per rider), surge-aware zone multipliers, sliding-window rate limiting
- [x] **UI** Operate-mode React Mission Control with live SVG map, demo burst simulator, Order Workbench, SSE Tracking + AI Support inspector, and Rider Console

---

## AI Usage Log

- Used an AI coding assistant during the hackathon build to scaffold boilerplate modules (Express routing, OpenAPI spec, React Operate-mode components, dual SQLite/Postgres repository interfaces, Vitest suites, and architecture documentation).
- Every concurrency invariant (`BEGIN IMMEDIATE` / `SELECT ... FOR UPDATE`, conditional `active_orders < capacity`, partial unique index on `dispatch_offers(order_id) WHERE status = 'ACCEPTED'`), webhook signature verification (`timingSafeEqual` + timestamp window), state machine transition rule, and AI grounding check was explicitly verified via automated integration and race tests.
