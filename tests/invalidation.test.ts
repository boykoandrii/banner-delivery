import { InMemoryCache } from '../src/adapters/in-memory-cache';
import { NoopMetrics } from '../src/observability/metrics';
import {
  BANNERS_CACHE_KEY,
  BannerService,
} from '../src/services/banner-service';
import {
  BANNERS_INVALIDATION_CHANNEL,
  BannerInvalidator,
} from '../src/services/banner-invalidator';
import {
  FakeLogger,
  FakePubSub,
  FakeRepository,
  makeBanner,
} from './helpers/fakes';

interface Harness {
  service: BannerService;
  invalidator: BannerInvalidator;
  l1: InMemoryCache;
  l2: InMemoryCache;
  repository: FakeRepository;
  pubsub: FakePubSub;
  logger: FakeLogger;
}

const buildHarness = (): Harness => {
  const repository = new FakeRepository();
  const logger = new FakeLogger();
  const metrics = new NoopMetrics();
  const l1 = new InMemoryCache({ maxEntries: 10 });
  const l2 = new InMemoryCache({ maxEntries: 10 });
  const pubsub = new FakePubSub();

  const service = new BannerService(repository, l1, l2, logger, metrics, {
    l1TtlSeconds: 5,
    l2TtlSeconds: 60,
  });
  const invalidator = new BannerInvalidator(
    l2,
    pubsub,
    service,
    logger,
    metrics,
  );

  return { service, invalidator, l1, l2, repository, pubsub, logger };
};

describe('BannerInvalidator', () => {
  it('deletes the shared key rather than overwriting it', async () => {
    const { service, invalidator, l2 } = buildHarness();
    await service.getActiveBanners();
    expect(await l2.get(BANNERS_CACHE_KEY)).not.toBeNull();

    await invalidator.invalidate('test');

    expect(await l2.get(BANNERS_CACHE_KEY)).toBeNull();
  });

  it('drops this pod L1 immediately, without waiting for its own broadcast', async () => {
    const { service, invalidator, l1 } = buildHarness();
    await service.getActiveBanners();
    expect(l1.peek(BANNERS_CACHE_KEY)).not.toBeNull();

    await invalidator.invalidate('test');

    expect(l1.peek(BANNERS_CACHE_KEY)).toBeNull();
  });

  it('publishes on the invalidation channel', async () => {
    const { invalidator, pubsub } = buildHarness();

    await invalidator.invalidate('admin:update');

    expect(pubsub.published).toEqual([
      {
        channel: BANNERS_INVALIDATION_CHANNEL,
        message: expect.stringContaining('admin:update') as string,
      },
    ]);
  });

  it('clears L1 on every subscribed pod when a broadcast arrives', async () => {
    const { service, invalidator, l1, pubsub } = buildHarness();
    await invalidator.listen();
    await service.getActiveBanners();
    expect(l1.peek(BANNERS_CACHE_KEY)).not.toBeNull();

    pubsub.emit(BANNERS_INVALIDATION_CHANNEL, '{"reason":"remote"}');

    expect(l1.peek(BANNERS_CACHE_KEY)).toBeNull();
  });

  it('forces a fresh read after invalidation', async () => {
    const { service, invalidator, repository } = buildHarness();
    await service.getActiveBanners();
    repository.findActive.mockClear();
    repository.findActive.mockResolvedValue([
      makeBanner({ title: 'Updated Campaign' }),
    ]);

    await invalidator.invalidate('test');
    const result = await service.getActiveBanners();

    expect(repository.findActive).toHaveBeenCalledTimes(1);
    expect(result[0]?.title).toBe('Updated Campaign');
  });

  it('survives a failed publish and leaves the TTL as the safety net', async () => {
    const { invalidator, pubsub, logger, l2, service } = buildHarness();
    await service.getActiveBanners();
    jest
      .spyOn(pubsub, 'publish')
      .mockRejectedValue(new Error('redis unreachable'));

    await expect(invalidator.invalidate('test')).resolves.toBeUndefined();

    expect(await l2.get(BANNERS_CACHE_KEY)).toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });
});
