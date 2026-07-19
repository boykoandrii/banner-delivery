import type { Banner } from '../domain/banner';
import type { IBannerRepository } from '../ports/banner-repository';
import type { ICacheClient, ILocalCache } from '../ports/cache-client';
import type { ILogger } from '../ports/logger';
import type { IMetrics } from '../ports/metrics';

/** One key for the whole active set; `?limit=` is applied after the cache. */
export const BANNERS_CACHE_KEY = 'banners:active';

export interface BannerServiceOptions {
  readonly l1TtlSeconds: number;
  readonly l2TtlSeconds: number;
}

export class BannerService {
  private readonly inFlight = new Map<string, Promise<Banner[]>>();

  constructor(
    private readonly repository: IBannerRepository,
    private readonly l1: ILocalCache,
    private readonly l2: ICacheClient,
    private readonly logger: ILogger,
    private readonly metrics: IMetrics,
    private readonly options: BannerServiceOptions,
  ) {}

  async getActiveBanners(): Promise<Banner[]> {
    const key = BANNERS_CACHE_KEY;

    // Synchronous read. Everything from here to `inFlight.set` below runs in
    // one uninterrupted event-loop turn, which is what makes the collapsing
    // check race-free.
    const local = this.l1.peek(key);
    if (local !== null) {
      const parsed = this.deserialize(local, 'l1');
      if (parsed !== null) {
        this.metrics.recordCacheHit('l1');
        return parsed;
      }
    }
    this.metrics.recordCacheMiss('l1');

    const existing = this.inFlight.get(key);
    if (existing !== undefined) {
      this.metrics.recordCollapsedRequest();
      return await existing;
    }

    // `.finally`, not `.then`: cleanup must run for a rejected promise too,
    // otherwise a failed load stays wedged in the map and every later request
    // replays that same error forever.
    const load = this.loadAndPopulate(key).finally(() => {
      this.inFlight.delete(key);
    });

    // Must be registered before any await in this method, or the event loop
    // admits other requests first and there is nothing to collapse onto.
    this.inFlight.set(key, load);

    return await load;
  }

  /**
   * Dropping the in-flight entry matters as much as clearing L1: a load that
   * started before the write committed may hold a pre-commit snapshot, and
   * new arrivals attaching to it would republish stale data immediately.
   */
  dropLocal(): void {
    this.l1.clear();
    this.inFlight.delete(BANNERS_CACHE_KEY);
  }

  private async loadAndPopulate(key: string): Promise<Banner[]> {
    // `l2` is wrapped in ResilientCache, so an outage arrives here as `null`.
    const raw = await this.l2.get(key);
    if (raw !== null) {
      const parsed = this.deserialize(raw, 'l2');
      if (parsed !== null) {
        this.metrics.recordCacheHit('l2');
        await this.l1.set(key, raw, this.options.l1TtlSeconds);
        return parsed;
      }
    }
    this.metrics.recordCacheMiss('l2');

    this.metrics.recordDbQuery();
    const banners = await this.repository.findActive();
    const serialized = JSON.stringify(banners);

    await this.l2.set(key, serialized, this.options.l2TtlSeconds);
    await this.l1.set(key, serialized, this.options.l1TtlSeconds);

    return banners;
  }

  /** A corrupt entry costs one extra query, not a 500 for every caller. */
  private deserialize(raw: string, layer: 'l1' | 'l2'): Banner[] | null {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new TypeError('cached payload is not an array');
      }
      return parsed as Banner[];
    } catch (error) {
      this.logger.warn(
        {
          layer,
          err: error instanceof Error ? error.message : String(error),
        },
        'discarding malformed cache entry',
      );
      return null;
    }
  }
}
