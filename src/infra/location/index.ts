import { AppConfig } from '../../config';
import { MemoryGeoStore } from './memoryGeoStore';
import { RedisGeoStore } from './redisGeoStore';
import { ILocationStore } from './types';

export * from './types';

export async function createLocationStore(cfg: AppConfig): Promise<ILocationStore> {
  const store: ILocationStore = cfg.redisUrl
    ? new RedisGeoStore(cfg.redisUrl)
    : new MemoryGeoStore();
  await store.init();
  return store;
}
