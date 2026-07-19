import type { Banner } from '../domain/banner';

export interface IBannerRepository {
  /**
   * Banners active at the moment of the call, ordered by
   * `priority DESC, created_at DESC`. The predicate lives in SQL because
   * filtering in Node would mean fetching the whole table on every miss.
   */
  findActive(): Promise<Banner[]>;

  /** Used by the admin path to exercise the invalidation flow. */
  touch(id: string): Promise<boolean>;
}
