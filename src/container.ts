import { Pool } from 'pg';
import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import { loadEnv, type Env } from './config/env';
import { InMemoryCache } from './adapters/in-memory-cache';
import { RedisCache } from './adapters/redis-cache';
import { ResilientCache } from './adapters/resilient-cache';
import { PostgresBannerRepository } from './adapters/postgres-banner-repository';
import { BannerService } from './services/banner-service';
import { BannerInvalidator } from './services/banner-invalidator';
import { createLogger } from './observability/logger';
import { PrometheusMetrics } from './observability/metrics';
import { buildServer } from './http/server';
import type { ReadinessReport } from './http/routes/health';

export interface Application {
  readonly app: FastifyInstance;
  readonly env: Env;
  readonly shutdown: () => Promise<void>;
}

/** Composition root: the only module that constructs Pool or Redis. */
export const createApplication = async (): Promise<Application> => {
  const env = loadEnv();

  const logger = createLogger({
    level: env.LOG_LEVEL,
    pretty: env.NODE_ENV !== 'production',
  });
  const metrics = new PrometheusMetrics();

  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: env.DB_POOL_MAX,
    statement_timeout: env.DB_STATEMENT_TIMEOUT_MS,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
  });

  // Idle-client errors are emitted on the pool, not on a query. Without this
  // listener Node treats them as unhandled and kills the process.
  pool.on('error', (error: Error) => {
    logger.error({ err: error.message }, 'idle postgres client errored');
  });

  metrics.registerPoolCollector(pool);

  const repository = new PostgresBannerRepository(pool);

  const redisOptions = {
    commandTimeout: env.REDIS_COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: false,
    retryStrategy: (times: number): number => Math.min(times * 200, 5000),
  };

  const redis = new Redis(env.REDIS_URL, redisOptions);

  // Separate connection: a subscribed client refuses ordinary commands.
  // `enableOfflineQueue` must stay true here — SUBSCRIBE is issued at boot
  // before the socket is writeable, and with the queue off it fails outright
  // and invalidation degrades to TTL-only for the life of the pod. No
  // commandTimeout either: a subscription is long-lived by nature.
  const redisSubscriber = new Redis(env.REDIS_URL, {
    enableOfflineQueue: true,
    retryStrategy: redisOptions.retryStrategy,
  });

  for (const [name, client] of [
    ['redis', redis],
    ['redis-subscriber', redisSubscriber],
  ] as const) {
    client.on('error', (error: Error) => {
      logger.warn({ client: name, err: error.message }, 'redis error');
    });
  }

  const redisCache = new RedisCache(redis, redisSubscriber);

  const l1 = new InMemoryCache({ maxEntries: env.L1_MAX_ENTRIES });
  const l2 = new ResilientCache(redisCache, logger, metrics, {
    name: 'redis',
    failureThreshold: env.CB_FAILURE_THRESHOLD,
    resetTimeoutMs: env.CB_RESET_TIMEOUT_MS,
  });

  const bannerService = new BannerService(repository, l1, l2, logger, metrics, {
    l1TtlSeconds: env.L1_TTL_MS / 1000,
    l2TtlSeconds: env.L2_TTL_SECONDS,
  });

  const invalidator = new BannerInvalidator(
    l2,
    redisCache,
    bannerService,
    logger,
    metrics,
  );

  try {
    await invalidator.listen();
  } catch (error) {
    // Degrades convergence to one TTL — a worse service, not a broken one,
    // so it must not block startup.
    logger.error(
      { err: error instanceof Error ? error.message : String(error) },
      'could not subscribe to invalidation channel; relying on TTL',
    );
  }

  const checkReadiness = async (): Promise<ReadinessReport> => {
    const [database, cache] = await Promise.all([
      pool
        .query('SELECT 1')
        .then(() => true)
        .catch(() => false),
      redis
        .ping()
        .then(() => true)
        .catch(() => false),
    ]);
    return { database, cache };
  };

  const app = await buildServer({
    env,
    logger,
    metrics,
    bannerService,
    invalidator,
    repository,
    checkReadiness,
  });

  const shutdown = async (): Promise<void> => {
    // Stop accepting requests before closing the connections they need.
    await app.close();
    await Promise.allSettled([
      pool.end(),
      redis.quit(),
      redisSubscriber.quit(),
    ]);
  };

  return { app, env, shutdown };
};
