import Redis from 'ioredis';
import { DispatchJob, DispatchJobHandler, IDispatchQueue } from './types';

const READY_LIST = 'tomato:queue:dispatch:ready';
const DELAYED_ZSET = 'tomato:queue:dispatch:delayed';

export class RedisDispatchQueue implements IDispatchQueue {
  public readonly driver = 'redis-queue' as const;
  private redis: Redis;
  private running = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private handler: DispatchJobHandler | null = null;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 3, lazyConnect: true });
  }

  async start(handler: DispatchJobHandler): Promise<void> {
    this.handler = handler;
    await this.redis.connect();
    this.running = true;
    this.pollTimer = setInterval(() => {
      void this.tick();
    }, 50);
    this.pollTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    await this.redis.quit();
  }

  async enqueue(job: DispatchJob, delayMs = 0): Promise<void> {
    const serialized = JSON.stringify(job);
    if (delayMs > 0) {
      await this.redis.zadd(DELAYED_ZSET, Date.now() + delayMs, serialized);
    } else {
      await this.redis.rpush(READY_LIST, serialized);
    }
  }

  async size(): Promise<number> {
    const [ready, delayed] = await Promise.all([
      this.redis.llen(READY_LIST),
      this.redis.zcard(DELAYED_ZSET),
    ]);
    return ready + delayed;
  }

  private async tick(): Promise<void> {
    if (!this.running || !this.handler) return;
    try {
      const now = Date.now();
      const due = await this.redis.zrangebyscore(DELAYED_ZSET, '-inf', now, 'LIMIT', 0, 50);
      if (due.length > 0) {
        const pipe = this.redis.pipeline();
        for (const item of due) {
          pipe.zrem(DELAYED_ZSET, item);
          pipe.rpush(READY_LIST, item);
        }
        await pipe.exec();
      }

      for (let i = 0; i < 20; i++) {
        const raw = await this.redis.lpop(READY_LIST);
        if (!raw) break;
        const job = JSON.parse(raw) as DispatchJob;
        await this.handler(job);
      }
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') {
        console.error('[redis-queue] tick error:', err);
      }
    }
  }
}
