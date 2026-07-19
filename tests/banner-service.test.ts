import { InMemoryCache } from '../src/adapters/in-memory-cache';
import { ResilientCache } from '../src/adapters/resilient-cache';
import { NoopMetrics } from '../src/observability/metrics';
import {
  BANNERS_CACHE_KEY,
  BannerService,
} from '../src/services/banner-service';
import type { ICacheClient } from '../src/ports/cache-client';
import {
  BrokenCache,
  FakeLogger,
  FakeRepository,
  makeBanner,
} from './helpers/fakes';

const OPTIONS = { l1TtlSeconds: 5, l2TtlSeconds: 60 };

const buildService = (
  repository: FakeRepository,
  l2: ICacheClient,
  logger = new FakeLogger(),
): { service: BannerService; l1: InMemoryCache; logger: FakeLogger } => {
  const l1 = new InMemoryCache({ maxEntries: 100 });
  const service = new BannerService(
    repository,
    l1,
    l2,
    logger,
    new NoopMetrics(),
    OPTIONS,
  );
  return { service, l1, logger };
};

describe('BannerService', () => {
  describe('request collapsing', () => {
    it('serves 100 concurrent cold-cache requests with a single database query', async () => {
      const repository = new FakeRepository([makeBanner()], 10);
      const l2 = new InMemoryCache({ maxEntries: 10 });
      const { service } = buildService(repository, l2);

      const results = await Promise.all(
        Array.from({ length: 100 }, () => service.getActiveBanners()),
      );

      expect(repository.findActive).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(100);
      for (const result of results) {
        expect(result).toEqual([makeBanner()]);
      }
    });

    it('evicts a rejected load so the next request retries instead of replaying the failure', async () => {
      const repository = new FakeRepository();
      const l2 = new InMemoryCache({ maxEntries: 10 });
      const { service } = buildService(repository, l2);

      repository.findActive.mockRejectedValueOnce(new Error('db is down'));

      await expect(service.getActiveBanners()).rejects.toThrow('db is down');

      const recovered = await service.getActiveBanners();

      expect(recovered).toEqual([makeBanner()]);
      expect(repository.findActive).toHaveBeenCalledTimes(2);
    });

    it('does not collapse requests that arrive after the first one finished', async () => {
      const repository = new FakeRepository();
      const l2 = new InMemoryCache({ maxEntries: 10 });
      const { service, l1 } = buildService(repository, l2);

      await service.getActiveBanners();
      l1.clear();
      await l2.del(BANNERS_CACHE_KEY);
      await service.getActiveBanners();

      expect(repository.findActive).toHaveBeenCalledTimes(2);
    });
  });

  describe('cache-aside', () => {
    it('does not touch the database when L1 is warm', async () => {
      const repository = new FakeRepository();
      const l2 = new InMemoryCache({ maxEntries: 10 });
      const { service } = buildService(repository, l2);

      await service.getActiveBanners();
      repository.findActive.mockClear();

      const second = await service.getActiveBanners();

      expect(repository.findActive).not.toHaveBeenCalled();
      expect(second).toEqual([makeBanner()]);
    });

    it('populates both layers on a miss', async () => {
      const repository = new FakeRepository();
      const l2 = new InMemoryCache({ maxEntries: 10 });
      const { service, l1 } = buildService(repository, l2);

      await service.getActiveBanners();

      expect(repository.findActive).toHaveBeenCalledTimes(1);
      expect(l1.peek(BANNERS_CACHE_KEY)).not.toBeNull();
      expect(await l2.get(BANNERS_CACHE_KEY)).not.toBeNull();
    });

    it('serves from L2 without a query when only L1 is cold', async () => {
      const repository = new FakeRepository();
      const l2 = new InMemoryCache({ maxEntries: 10 });
      const { service, l1 } = buildService(repository, l2);

      await service.getActiveBanners();
      l1.clear();
      repository.findActive.mockClear();

      const result = await service.getActiveBanners();

      expect(repository.findActive).not.toHaveBeenCalled();
      expect(result).toEqual([makeBanner()]);
      expect(l1.peek(BANNERS_CACHE_KEY)).not.toBeNull();
    });

    it('treats a corrupt cache entry as a miss rather than a 500', async () => {
      const repository = new FakeRepository();
      const l2 = new InMemoryCache({ maxEntries: 10 });
      const { service, logger } = buildService(repository, l2);

      await l2.set(BANNERS_CACHE_KEY, 'not json at all', 60);

      const result = await service.getActiveBanners();

      expect(result).toEqual([makeBanner()]);
      expect(repository.findActive).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalled();
    });
  });

  describe('fail-open', () => {
    it('still returns data when every Redis operation throws', async () => {
      const repository = new FakeRepository();
      const logger = new FakeLogger();
      const l2 = new ResilientCache(
        new BrokenCache(),
        logger,
        new NoopMetrics(),
        { name: 'redis', failureThreshold: 5, resetTimeoutMs: 10_000 },
      );
      const { service } = buildService(repository, l2, logger);

      const result = await service.getActiveBanners();

      expect(result).toEqual([makeBanner()]);
      expect(repository.findActive).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalled();
    });

    it('keeps serving from L1 while Redis is down', async () => {
      const repository = new FakeRepository();
      const logger = new FakeLogger();
      const l2 = new ResilientCache(
        new BrokenCache(),
        logger,
        new NoopMetrics(),
        { name: 'redis', failureThreshold: 5, resetTimeoutMs: 10_000 },
      );
      const { service } = buildService(repository, l2, logger);

      await service.getActiveBanners();
      repository.findActive.mockClear();

      await service.getActiveBanners();

      expect(repository.findActive).not.toHaveBeenCalled();
    });
  });

  describe('dropLocal', () => {
    it('clears L1 and detaches the in-flight load', async () => {
      const repository = new FakeRepository([makeBanner()], 20);
      const l2 = new InMemoryCache({ maxEntries: 10 });
      const { service, l1 } = buildService(repository, l2);

      const firstLoad = service.getActiveBanners();
      service.dropLocal();
      const secondLoad = service.getActiveBanners();

      await Promise.all([firstLoad, secondLoad]);

      expect(repository.findActive).toHaveBeenCalledTimes(2);
      expect(l1.peek(BANNERS_CACHE_KEY)).not.toBeNull();
    });
  });
});
