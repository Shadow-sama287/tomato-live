import 'dotenv/config';

export interface AppConfig {
  port: number;
  nodeEnv: string;
  corsOrigin: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  webhookSecret: string;
  webhookToleranceSeconds: number;
  enableEvalEndpoints: boolean;
  offerTimeoutSeconds: number;
  riderOfflineSeconds: number;
  defaultRiderCapacity: number;
  batchingEnabled: boolean;
  batchPickupRadiusKm: number;
  batchMaxDetourKm: number;
  sqlitePath: string;
  databaseUrl?: string;
  redisUrl?: string;
  rateLimitEnabled: boolean;
  geminiApiKey?: string;
  geminiModel: string;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function parseNum(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: parseNum(process.env.PORT, 3000),
    nodeEnv: process.env.NODE_ENV ?? 'development',
    corsOrigin: process.env.CORS_ORIGIN ?? '*',
    jwtSecret: process.env.JWT_SECRET ?? 'tomato-live-dev-jwt-secret-change-in-production',
    jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '24h',
    webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    webhookToleranceSeconds: parseNum(process.env.WEBHOOK_TOLERANCE_SECONDS, 300),
    enableEvalEndpoints: parseBool(process.env.ENABLE_EVAL_ENDPOINTS, true),
    offerTimeoutSeconds: parseNum(process.env.OFFER_TIMEOUT_SECONDS, 30),
    riderOfflineSeconds: parseNum(process.env.RIDER_OFFLINE_SECONDS, 60),
    defaultRiderCapacity: parseNum(process.env.DEFAULT_RIDER_CAPACITY, 2),
    batchingEnabled: parseBool(process.env.BATCHING_ENABLED, true),
    batchPickupRadiusKm: parseNum(process.env.BATCH_PICKUP_RADIUS_KM, 1.5),
    batchMaxDetourKm: parseNum(process.env.BATCH_MAX_DETOUR_KM, 3.0),
    sqlitePath: process.env.SQLITE_PATH ?? './data/tomato.db',
    databaseUrl: process.env.DATABASE_URL || undefined,
    redisUrl: process.env.REDIS_URL || undefined,
    rateLimitEnabled: parseBool(process.env.RATE_LIMIT_ENABLED, true),
    geminiApiKey: process.env.GEMINI_API_KEY || undefined,
    geminiModel: process.env.GEMINI_MODEL ?? 'gemini-2.5-flash',
    ...overrides,
  };
}

export const config: AppConfig = loadConfig();
