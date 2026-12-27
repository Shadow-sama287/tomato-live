import { AppConfig } from '../../config';
import { PostgresRepository } from './pgRepo';
import { SqliteRepository } from './sqliteRepo';
import { IDatabaseRepository } from './types';

export * from './types';

export async function createDatabaseRepository(cfg: AppConfig): Promise<IDatabaseRepository> {
  const repo: IDatabaseRepository = cfg.databaseUrl
    ? new PostgresRepository(cfg.databaseUrl)
    : new SqliteRepository(cfg.sqlitePath);
  await repo.init();
  return repo;
}
