import { AppConfig } from '../../config';
import { MemoryDispatchQueue } from './memoryQueue';
import { RedisDispatchQueue } from './redisQueue';
import { IDispatchQueue } from './types';

export * from './types';

export function createDispatchQueue(cfg: AppConfig): IDispatchQueue {
  return cfg.redisUrl ? new RedisDispatchQueue(cfg.redisUrl) : new MemoryDispatchQueue();
}
