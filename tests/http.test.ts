import jwt from 'jsonwebtoken';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { loadEnv } from '../src/config/env';
import { buildServer } from '../src/http/server';
import { InMemoryCache } from '../src/adapters/in-memory-cache';
import { ResilientCache } from '../src/adapters/resilient-cache';
import { PrometheusMetrics } from '../src/observability/metrics';
import { BannerService } from '../src/services/banner-service';
import { BannerInvalidator } from '../src/services/banner-invalidator';
import {
  BrokenCache,
  FakeLogger,
  FakePubSub,
  FakeRepository,
  makeBanner,
} from './helpers/fakes';
import type { ICacheClient } from '../src/ports/cache-client';

const JWT_SECRET = 'test-secret-at-least-16-chars';

const TEST_ENV = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://user:pass@localhost:5432/test',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET,
} as unknown as NodeJS.ProcessEnv;

interface TestApp {
  app: FastifyInstance;
  repository: FakeRepository;
  pubsub: FakePubSub;
}

const buildTestApp = async (
  options: {
    l2?: ICacheClient;
    repository?: FakeRepository;
    readiness?: { database: boolean; cache: boolean };
  } = {},
): Promise<TestApp> => {
  const env = loadEnv(TEST_ENV);
  const logger = pino({ level: 'silent' });
  const metrics = new PrometheusMetrics();
  const repository = options.repository ?? new FakeRepository();
  const pubsub = new FakePubSub();

  const l1 = new InMemoryCache({ maxEntries: 100 });
  const l2 = options.l2 ?? new InMemoryCache({ maxEntries: 100 });

  const bannerService = new BannerService(repository, l1, l2, logger, metrics, {
    l1TtlSeconds: 5,
    l2TtlSeconds: 60,
  });
  const invalidator = new BannerInvalidator(
    l2,
    pubsub,
    bannerService,
    logger,
    metrics,
  );

  const app = await buildServer({
    env,
    logger,
    metrics,
    bannerService,
    invalidator,
    repository,
    checkReadiness: () =>
      Promise.resolve(options.readiness ?? { database: true, cache: true }),
  });

  return { app, repository, pubsub };
};

describe('GET /api/banners', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  it('returns the active banners', async () => {
    ({ app } = await buildTestApp());

    const response = await app.inject({ method: 'GET', url: '/api/banners' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      data: [makeBanner()],
      meta: { count: 1 },
    });
  });

  it('sets a CDN-friendly Cache-Control header', async () => {
    ({ app } = await buildTestApp());

    const response = await app.inject({ method: 'GET', url: '/api/banners' });

    expect(response.headers['cache-control']).toBe(
      'public, max-age=60, stale-while-revalidate=300',
    );
  });

  it('applies ?limit= after the cache', async () => {
    const repository = new FakeRepository([
      makeBanner({ id: '11111111-1111-4111-8111-111111111111' }),
      makeBanner({ id: '22222222-2222-4222-8222-222222222222' }),
      makeBanner({ id: '33333333-3333-4333-8333-333333333333' }),
    ]);
    ({ app } = await buildTestApp({ repository }));

    const response = await app.inject({
      method: 'GET',
      url: '/api/banners?limit=2',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ meta: { count: number } }>().meta.count).toBe(2);
  });

  describe('query parameter validation', () => {
    it.each([
      ['limit=0', 'below the minimum'],
      ['limit=101', 'above the maximum'],
      ['limit=abc', 'not a number'],
      ['limit=1.5', 'not an integer'],
    ])('rejects ?%s (%s) with 400', async (query) => {
      ({ app } = await buildTestApp());

      const response = await app.inject({
        method: 'GET',
        url: `/api/banners?${query}`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: { code: string } }>().error.code).toBe(
        'VALIDATION_ERROR',
      );
    });

    it('ignores unknown parameters instead of rejecting them', async () => {
      ({ app } = await buildTestApp());

      const response = await app.inject({
        method: 'GET',
        url: '/api/banners?utm_source=newsletter&fbclid=abc123',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json<{ meta: { count: number } }>().meta.count).toBe(1);
    });

    it('does not reach the database when validation fails', async () => {
      let repository: FakeRepository;
      ({ app, repository } = await buildTestApp());

      await app.inject({ method: 'GET', url: '/api/banners?limit=0' });

      expect(repository.findActive).not.toHaveBeenCalled();
    });
  });

  it('answers 200 from Postgres while Redis is unavailable', async () => {
    ({ app } = await buildTestApp({
      l2: new ResilientCache(
        new BrokenCache(),
        new FakeLogger(),
        new PrometheusMetrics(),
        { name: 'redis', failureThreshold: 5, resetTimeoutMs: 10_000 },
      ),
    }));

    const response = await app.inject({ method: 'GET', url: '/api/banners' });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ data: unknown[] }>().data).toHaveLength(1);
  });

  it('returns a generic 500 body when the database fails', async () => {
    const repository = new FakeRepository();
    repository.findActive.mockRejectedValue(
      new Error('connection to db-primary.internal:5432 refused'),
    );
    ({ app } = await buildTestApp({ repository }));

    const response = await app.inject({ method: 'GET', url: '/api/banners' });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('db-primary.internal');
    expect(response.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });
});

describe('POST /admin/banners/:id/touch', () => {
  let app: FastifyInstance;
  const bannerId = '11111111-1111-4111-8111-111111111111';

  const tokenFor = (roles: string[], secret = JWT_SECRET): string =>
    jwt.sign({ sub: 'user-1', roles }, secret, { algorithm: 'HS256' });

  afterEach(async () => {
    await app.close();
  });

  it('rejects a request with no token', async () => {
    ({ app } = await buildTestApp());

    const response = await app.inject({
      method: 'POST',
      url: `/admin/banners/${bannerId}/touch`,
    });

    expect(response.statusCode).toBe(401);
  });

  it('rejects a token signed with the wrong secret', async () => {
    ({ app } = await buildTestApp());

    const response = await app.inject({
      method: 'POST',
      url: `/admin/banners/${bannerId}/touch`,
      headers: {
        authorization: `Bearer ${tokenFor(['admin'], 'a-different-secret')}`,
      },
    });

    expect(response.statusCode).toBe(401);
  });

  it('rejects an authenticated user without the required role', async () => {
    ({ app } = await buildTestApp());

    const response = await app.inject({
      method: 'POST',
      url: `/admin/banners/${bannerId}/touch`,
      headers: { authorization: `Bearer ${tokenFor([])}` },
    });

    expect(response.statusCode).toBe(403);
  });

  it('rejects a malformed banner id before any work happens', async () => {
    let repository: FakeRepository;
    ({ app, repository } = await buildTestApp());

    const response = await app.inject({
      method: 'POST',
      url: '/admin/banners/not-a-uuid/touch',
      headers: { authorization: `Bearer ${tokenFor(['marketing_manager'])}` },
    });

    expect(response.statusCode).toBe(400);
    expect(repository.touch).not.toHaveBeenCalled();
  });

  it('commits the write, then publishes the invalidation', async () => {
    let repository: FakeRepository;
    let pubsub: FakePubSub;
    ({ app, repository, pubsub } = await buildTestApp());

    const response = await app.inject({
      method: 'POST',
      url: `/admin/banners/${bannerId}/touch`,
      headers: { authorization: `Bearer ${tokenFor(['marketing_manager'])}` },
    });

    expect(response.statusCode).toBe(200);
    expect(repository.touch).toHaveBeenCalledWith(bannerId);
    expect(pubsub.published).toHaveLength(1);
    expect(pubsub.published[0]?.channel).toBe('banners:changed');
  });

  it('returns 404 without invalidating when the banner does not exist', async () => {
    const repository = new FakeRepository();
    repository.touch.mockResolvedValue(false);
    let pubsub: FakePubSub;
    ({ app, pubsub } = await buildTestApp({ repository }));

    const response = await app.inject({
      method: 'POST',
      url: `/admin/banners/${bannerId}/touch`,
      headers: { authorization: `Bearer ${tokenFor(['marketing_manager'])}` },
    });

    expect(response.statusCode).toBe(404);
    expect(pubsub.published).toHaveLength(0);
  });
});

describe('operational endpoints', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  it('reports liveness without touching any dependency', async () => {
    ({ app } = await buildTestApp());

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it('stays ready when only the cache is down', async () => {
    ({ app } = await buildTestApp({
      readiness: { database: true, cache: false },
    }));

    const response = await app.inject({ method: 'GET', url: '/ready' });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe('ready');
  });

  it('reports 503 when the database is unreachable', async () => {
    ({ app } = await buildTestApp({
      readiness: { database: false, cache: true },
    }));

    const response = await app.inject({ method: 'GET', url: '/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json<{ status: string }>().status).toBe('degraded');
  });

  it('exposes Prometheus metrics including event loop lag', async () => {
    ({ app } = await buildTestApp());

    await app.inject({ method: 'GET', url: '/api/banners' });
    const response = await app.inject({ method: 'GET', url: '/metrics' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('banner_cache_operations_total');
    expect(response.body).toContain('nodejs_eventloop_lag_seconds');
  });

  it('returns a structured 404 for an unknown route', async () => {
    ({ app } = await buildTestApp());

    const response = await app.inject({ method: 'GET', url: '/nope' });

    expect(response.statusCode).toBe(404);
    expect(response.json<{ error: { code: string } }>().error.code).toBe(
      'NOT_FOUND',
    );
  });
});

describe('database pool metrics', () => {
  it('exposes pool gauges sampled at scrape time', async () => {
    const metrics = new PrometheusMetrics();
    metrics.registerPoolCollector({
      totalCount: 7,
      idleCount: 5,
      waitingCount: 2,
    });

    const rendered = await metrics.render();

    expect(rendered).toContain('db_pool_connections{state="total"} 7');
    expect(rendered).toContain('db_pool_connections{state="idle"} 5');
    expect(rendered).toContain('db_pool_connections{state="waiting"} 2');
  });
});
