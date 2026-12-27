import Redis from 'ioredis';
import { NearbyRider, RiderLocation } from '../../types/domain';
import { ILocationStore } from './types';

const GEO_KEY = 'tomato:riders:geo';
const LAST_SEEN_KEY = 'tomato:riders:last_seen';
const META_KEY = 'tomato:riders:meta';

export class RedisGeoStore implements ILocationStore {
  public readonly driver = 'redis-geo' as const;
  private redis: Redis;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 3, lazyConnect: true });
  }

  async init(): Promise<void> {
    await this.redis.connect();
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }

  async upsertLocation(
    riderId: string,
    lat: number,
    lng: number,
    heading: number | null = null,
    speedKmh: number | null = null,
    timestamp = Date.now()
  ): Promise<RiderLocation> {
    const loc: RiderLocation = {
      rider_id: riderId,
      lat,
      lng,
      heading,
      speed_kmh: speedKmh,
      updated_at: timestamp,
    };
    const pipe = this.redis.pipeline();
    pipe.geoadd(GEO_KEY, lng, lat, riderId);
    pipe.zadd(LAST_SEEN_KEY, timestamp, riderId);
    pipe.hset(META_KEY, riderId, JSON.stringify(loc));
    await pipe.exec();
    return loc;
  }

  async getLocation(riderId: string): Promise<RiderLocation | null> {
    const raw = await this.redis.hget(META_KEY, riderId);
    return raw ? (JSON.parse(raw) as RiderLocation) : null;
  }

  async isOnline(riderId: string, ttlMs: number, now = Date.now()): Promise<boolean> {
    const score = await this.redis.zscore(LAST_SEEN_KEY, riderId);
    if (!score) return false;
    return now - Number(score) <= ttlMs;
  }

  async findNearestOnline(
    lat: number,
    lng: number,
    radiusKm: number,
    limit: number,
    ttlMs: number,
    now = Date.now()
  ): Promise<NearbyRider[]> {
    const raw = (await this.redis.geosearch(
      GEO_KEY,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'WITHDIST',
      'WITHCOORD',
      'COUNT',
      Math.max(limit * 3, 25)
    )) as Array<[string, string, [string, string]]>;

    if (!raw || raw.length === 0) return [];

    const ids = raw.map((item) => item[0]);
    const pipe = this.redis.pipeline();
    for (const id of ids) {
      pipe.zscore(LAST_SEEN_KEY, id);
      pipe.hget(META_KEY, id);
    }
    const metaResults = (await pipe.exec()) ?? [];

    const out: NearbyRider[] = [];
    for (let i = 0; i < raw.length; i++) {
      const [riderId, distStr, [rlng, rlat]] = raw[i];
      const score = metaResults[i * 2]?.[1] as string | null;
      const metaRaw = metaResults[i * 2 + 1]?.[1] as string | null;
      if (!score || now - Number(score) > ttlMs) continue;
      const meta: RiderLocation = metaRaw
        ? (JSON.parse(metaRaw) as RiderLocation)
        : {
            rider_id: riderId,
            lat: Number(rlat),
            lng: Number(rlng),
            heading: null,
            speed_kmh: null,
            updated_at: Number(score),
          };
      out.push({ ...meta, distance_km: Number(Number(distStr).toFixed(4)) });
      if (out.length >= limit) break;
    }
    return out;
  }

  async pruneStale(ttlMs: number, now = Date.now()): Promise<string[]> {
    const cutoff = now - ttlMs;
    const staleIds = await this.redis.zrangebyscore(LAST_SEEN_KEY, '-inf', cutoff);
    if (staleIds.length === 0) return [];
    const pipe = this.redis.pipeline();
    pipe.zremrangebyscore(LAST_SEEN_KEY, '-inf', cutoff);
    pipe.zrem(GEO_KEY, ...staleIds);
    pipe.hdel(META_KEY, ...staleIds);
    await pipe.exec();
    return staleIds;
  }

  async getAllOnline(ttlMs: number, now = Date.now()): Promise<RiderLocation[]> {
    const cutoff = now - ttlMs;
    const ids = await this.redis.zrangebyscore(LAST_SEEN_KEY, cutoff, '+inf');
    if (ids.length === 0) return [];
    const raws = await this.redis.hmget(META_KEY, ...ids);
    return raws.filter((x): x is string => Boolean(x)).map((x) => JSON.parse(x) as RiderLocation);
  }

  async getAllTracked(): Promise<RiderLocation[]> {
    const all = await this.redis.hvals(META_KEY);
    return all.map((x) => JSON.parse(x) as RiderLocation);
  }
}
