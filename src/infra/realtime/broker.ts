import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import { RealtimeEvent, RealtimeListener } from './types';

export * from './types';

const OPS_CHANNEL = 'tomato:rt:ops';
const orderChannel = (orderId: string) => `tomato:rt:order:${orderId}`;
const REDIS_BRIDGE_CHANNEL = 'tomato:rt:broadcast';

export class RealtimeBroker {
  private emitter = new EventEmitter();
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;
  public readonly driver: 'memory-pubsub' | 'redis-pubsub';

  constructor(redisUrl?: string) {
    this.emitter.setMaxListeners(500);
    this.driver = redisUrl ? 'redis-pubsub' : 'memory-pubsub';
    if (redisUrl) {
      this.pubClient = new Redis(redisUrl, { maxRetriesPerRequest: 3, lazyConnect: true });
      this.subClient = new Redis(redisUrl, { maxRetriesPerRequest: 3, lazyConnect: true });
    }
  }

  async init(): Promise<void> {
    if (this.pubClient && this.subClient) {
      await Promise.all([this.pubClient.connect(), this.subClient.connect()]);
      await this.subClient.subscribe(REDIS_BRIDGE_CHANNEL);
      this.subClient.on('message', (_channel, raw) => {
        try {
          const parsed = JSON.parse(raw) as { topic: string; event: RealtimeEvent };
          this.emitter.emit(parsed.topic, parsed.event);
        } catch {
          // Ignore malformed pubsub messages
        }
      });
    }
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
    if (this.subClient) {
      await this.subClient.quit().catch(() => undefined);
    }
    if (this.pubClient) {
      await this.pubClient.quit().catch(() => undefined);
    }
  }

  private publish(topic: string, event: RealtimeEvent): void {
    if (this.pubClient) {
      void this.pubClient.publish(REDIS_BRIDGE_CHANNEL, JSON.stringify({ topic, event }));
    } else {
      this.emitter.emit(topic, event);
    }
  }

  publishOrder(orderId: string, event: RealtimeEvent): void {
    this.publish(orderChannel(orderId), event);
    // Mirror major events to ops stream for mission control
    this.publish(OPS_CHANNEL, event);
  }

  publishOps(event: RealtimeEvent): void {
    this.publish(OPS_CHANNEL, event);
  }

  subscribeOrder(orderId: string, listener: RealtimeListener): () => void {
    const topic = orderChannel(orderId);
    this.emitter.on(topic, listener);
    return () => {
      this.emitter.off(topic, listener);
    };
  }

  subscribeOps(listener: RealtimeListener): () => void {
    this.emitter.on(OPS_CHANNEL, listener);
    return () => {
      this.emitter.off(OPS_CHANNEL, listener);
    };
  }

  listenerCount(orderId?: string): number {
    return orderId ? this.emitter.listenerCount(orderChannel(orderId)) : this.emitter.listenerCount(OPS_CHANNEL);
  }
}
