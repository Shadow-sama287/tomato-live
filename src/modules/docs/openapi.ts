export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'High-concurrency order dispatch and live tracking backend for Tomato Live (50,000 orders/day city scale). Features JWT RBAC, strict order state machine, idempotent order creation, HMAC-signed payment webhooks, Redis GEO / spatial-grid location store, atomic async dispatch worker with 30s offer cascade, SSE + WebSocket live tracking with dynamic ETA, route batching, surge multipliers, rate limiting, and grounded AI support.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: {},
              request_id: { type: 'string' },
            },
          },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED'] },
          total: { type: 'number' },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          rider_id: { type: 'string', nullable: true },
          eta_seconds: { type: 'integer', nullable: true },
          surge_multiplier: { type: 'number' },
          batched: { type: 'boolean' },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['System'],
        summary: 'Service health and active drivers',
        responses: { '200': { description: 'Healthy' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, rider, or admin',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string' },
                  password: { type: 'string' },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                  capacity: { type: 'integer' },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Created with JWT token' } },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Login and obtain JWT token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', example: 'admin@tomato.live' },
                  password: { type: 'string', example: 'password123' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Authenticated with JWT token' } },
      },
    },
    '/api/orders': {
      get: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'List orders scoped by caller role',
        responses: { '200': { description: 'Order list' } },
      },
      post: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Create order idempotently (supports Idempotency-Key header)',
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            schema: { type: 'string' },
            description: 'Unique key preventing duplicate order creation',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer' },
                        price: { type: 'number' },
                      },
                    },
                  },
                  total: { type: 'number' },
                  dropoff_location: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created' },
          '200': { description: 'Idempotent replay returning existing order' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Get order details, timeline events, dispatch offers, and live rider location',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Order snapshot' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Transition order state machine (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED)',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  note: { type: 'string' },
                  cancel_reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Updated order' },
          '402': { description: 'Payment required before ACCEPTED' },
          '409': { description: 'Illegal state transition' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Realtime Tracking'],
        security: [{ bearerAuth: [] }],
        summary: 'SSE live tracking stream (snapshot, status, location + dynamic ETA). Also available at WS /ws/orders/:id/track',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'text/event-stream' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        summary: 'Ingest high-frequency GPS ping (every 5s; silent >60s marks rider offline)',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', example: 12.9716 },
                  lng: { type: 'number', example: 77.5946 },
                  heading: { type: 'number' },
                  speed_kmh: { type: 'number' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location updated and active ETAs recomputed' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        summary: 'Get active pending dispatch offers for a rider (automated eval hook)',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Pending offers: { offers: [{ offer_id, order_id, ... }] }',
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        summary: 'Atomically accept a dispatch offer (race-safe: single winner, capacity enforced, timeout enforced)',
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '409': { description: 'Expired, already assigned, or rider at capacity' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        summary: 'Reject a dispatch offer and cascade to the next nearest rider',
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Offer rejected and re-queued' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed payment webhook (X-Signature: t=<unix>,v1=<hex HMAC-SHA256>)',
        parameters: [
          { in: 'header', name: 'X-Signature', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Webhook processed (idempotent on duplicate event id)' },
          '401': { description: 'Missing, expired, or forged signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'],
        security: [{ bearerAuth: [] }],
        summary: 'Grounded AI support assistant backed by live tool calls + delay classifier',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded answer with tool call traces and delay reason' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval Hooks'],
        summary: 'Provision test riders, restaurants, and customers near coordinates with JWTs (gated by ENABLE_EVAL_ENDPOINTS)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', example: 5 },
                  restaurants: { type: 'integer', example: 2 },
                  customers: { type: 'integer', example: 2 },
                  near: {
                    type: 'object',
                    properties: {
                      lat: { type: 'number', example: 12.9716 },
                      lng: { type: 'number', example: 77.5946 },
                    },
                  },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Created actors with tokens' } },
      },
    },
  },
};
