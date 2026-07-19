import type { ICacheClient, IPubSub } from '../ports/cache-client';
import type { ILogger } from '../ports/logger';
import type { IMetrics } from '../ports/metrics';
import { BANNERS_CACHE_KEY, type BannerService } from './banner-service';

export const BANNERS_INVALIDATION_CHANNEL = 'banners:changed';

export class BannerInvalidator {
  constructor(
    private readonly l2: ICacheClient,
    private readonly pubsub: IPubSub,
    private readonly service: BannerService,
    private readonly logger: ILogger,
    private readonly metrics: IMetrics,
  ) {}

  /**
   * Call only after the write has COMMITted. Invalidating first lets a
   * concurrent reader load the pre-commit snapshot and write it straight back,
   * leaving the cache wrong for a full TTL with no event coming to fix it.
   *
   * DEL rather than SET: two writes racing to SET can land in the opposite
   * order to the order they committed in.
   */
  async invalidate(reason: string): Promise<void> {
    await this.l2.del(BANNERS_CACHE_KEY);
    this.service.dropLocal();

    try {
      await this.pubsub.publish(
        BANNERS_INVALIDATION_CHANNEL,
        JSON.stringify({ reason, at: new Date().toISOString() }),
      );
    } catch (error) {
      // Best effort. Redis Pub/Sub is fire-and-forget, so this buys ~50 ms
      // convergence rather than one TTL — the TTL is the correctness bound.
      this.metrics.recordCacheError('publish');
      this.logger.error(
        {
          channel: BANNERS_INVALIDATION_CHANNEL,
          err: error instanceof Error ? error.message : String(error),
        },
        'failed to publish invalidation, relying on TTL',
      );
    }

    this.logger.info({ reason }, 'banner cache invalidated');
  }

  async listen(): Promise<void> {
    await this.pubsub.subscribe(BANNERS_INVALIDATION_CHANNEL, (message) => {
      this.service.dropLocal();
      this.logger.info({ message }, 'dropped L1 after invalidation broadcast');
    });
  }
}
