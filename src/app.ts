import fs from 'node:fs';
import path from 'node:path';
import express, { Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { AppConfig, config as defaultConfig } from './config';
import { createDatabaseRepository, IDatabaseRepository } from './infra/db';
import { createLocationStore, ILocationStore } from './infra/location';
import { createDispatchQueue, IDispatchQueue } from './infra/queue';
import { RealtimeBroker } from './infra/realtime/broker';
import { createAuthMiddleware } from './middleware/auth';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { createRateLimiter } from './middleware/rateLimit';
import { requestIdMiddleware } from './middleware/requestId';
import { createAuthRouter } from './modules/auth/routes';
import { seedInitialData } from './modules/auth/seed';
import { SurgeService } from './modules/dispatch/surge';
import { DispatchWorker } from './modules/dispatch/worker';
import { openApiSpec } from './modules/docs/openapi';
import { createEvalRouter } from './modules/eval/routes';
import { createOpsRouter } from './modules/ops/routes';
import { createOrdersRouter } from './modules/orders/routes';
import { OrderService } from './modules/orders/service';
import { createPaymentsRouter } from './modules/payments/routes';
import { createRidersRouter } from './modules/riders/routes';
import { createSupportRouter } from './modules/support/routes';

export interface TomatoAppContext {
  app: Express;
  db: IDatabaseRepository;
  locationStore: ILocationStore;
  queue: IDispatchQueue;
  broker: RealtimeBroker;
  surgeService: SurgeService;
  dispatchWorker: DispatchWorker;
  orderService: OrderService;
  config: AppConfig;
  shutdown: () => Promise<void>;
}

export async function createTomatoApp(
  overrides: Partial<AppConfig> = {}
): Promise<TomatoAppContext> {
  const cfg: AppConfig = { ...defaultConfig, ...overrides };

  const db = await createDatabaseRepository(cfg);
  const locationStore = await createLocationStore(cfg);
  const queue = createDispatchQueue(cfg);
  const broker = new RealtimeBroker(cfg.redisUrl);
  await broker.init();

  await seedInitialData(db, locationStore);

  const surgeService = new SurgeService(db, locationStore, cfg.riderOfflineSeconds * 1000);
  const dispatchWorker = new DispatchWorker(db, locationStore, queue, broker, surgeService, cfg);
  await dispatchWorker.start();

  const orderService = new OrderService(db, locationStore, broker, dispatchWorker, surgeService);

  const app = express();
  app.set('trust proxy', 1);

  app.use(requestIdMiddleware);
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    })
  );
  app.use(
    cors({
      origin: cfg.corsOrigin === '*' ? true : cfg.corsOrigin.split(','),
      credentials: true,
    })
  );

  // Capture rawBody buffer for exact HMAC-SHA256 webhook signature verification
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = Buffer.from(buf);
      },
    })
  );

  // Populate req.user (when Bearer/query token is present) BEFORE rate limiters run
  // so every authenticated actor gets an independent per-user bucket instead of sharing one IP.
  const { optionalAuth } = createAuthMiddleware(cfg.jwtSecret);
  app.use('/api', optionalAuth);

  // Bonus: Sliding-window rate limiting with generous caps for high-freq location pings & eval load tests
  const apiRateLimiter = createRateLimiter({
    enabled: cfg.rateLimitEnabled,
    windowMs: 60_000,
    maxRequests: 600,
    keyPrefix: 'api',
  });
  const locationRateLimiter = createRateLimiter({
    enabled: cfg.rateLimitEnabled,
    windowMs: 60_000,
    maxRequests: 2400,
    keyPrefix: 'loc',
  });

  // Healthcheck
  app.get('/health', async (_req, res) => {
    const queueDepth = await queue.size();
    res.json({
      status: 'ok',
      service: 'tomato-live',
      drivers: {
        db: db.driver,
        location: locationStore.driver,
        queue: queue.driver,
        realtime: broker.driver,
      },
      queue_depth: queueDepth,
      eval_enabled: cfg.enableEvalEndpoints,
      ai_provider: cfg.geminiApiKey ? 'gemini' : 'deterministic-grounded',
      uptime_seconds: Math.round(process.uptime()),
      timestamp: Date.now(),
    });
  });

  // OpenAPI Docs at /docs and JSON specs
  app.get('/openapi.json', (_req, res) => res.json(openApiSpec));
  app.get('/docs/openapi.json', (_req, res) => res.json(openApiSpec));
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      customSiteTitle: 'Tomato Live — OpenAPI Docs',
      customCss: '.swagger-ui .topbar { background-color: #0b0f17; }',
    })
  );

  // API Modules
  app.use('/api/auth', apiRateLimiter, createAuthRouter(db, cfg));
  app.use('/api/eval', createEvalRouter(db, locationStore, cfg));
  app.use('/api/payments', createPaymentsRouter(db, broker, cfg));
  app.use('/api/orders', apiRateLimiter, createOrdersRouter(db, locationStore, broker, orderService, cfg));
  app.use('/api/riders', locationRateLimiter, createRidersRouter(db, locationStore, broker, dispatchWorker, cfg));
  app.use('/api/support', apiRateLimiter, createSupportRouter(db, locationStore, cfg));
  app.use(
    '/api/ops',
    apiRateLimiter,
    createOpsRouter(db, locationStore, queue, broker, surgeService, dispatchWorker, orderService, cfg)
  );

  // Serve built React Operate-mode console if available
  const webDist = path.resolve(process.cwd(), 'dist/web');
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get('*', (req, res, next) => {
      if (
        req.path.startsWith('/api/') ||
        req.path.startsWith('/docs') ||
        req.path.startsWith('/ws/') ||
        req.path === '/health' ||
        req.path === '/openapi.json'
      ) {
        return next();
      }
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  const shutdown = async () => {
    await dispatchWorker.stop();
    await broker.close();
    await locationStore.close();
    await db.close();
  };

  return {
    app,
    db,
    locationStore,
    queue,
    broker,
    surgeService,
    dispatchWorker,
    orderService,
    config: cfg,
    shutdown,
  };
}
