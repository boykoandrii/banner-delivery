import type { ICacheClient } from '../ports/cache-client';

interface Entry {
  readonly value: string;
  readonly expiresAt: number;
}

export interface InMemoryCacheOptions {
  readonly maxEntries: number;
  readonly now?: () => number;
}

/**
 * LRU + TTL map, used both as L1 and as the cache double in tests.
 *
 * Insertion-ordered `Map` gives LRU for free: re-inserting on read moves a key
 * to the end, so the first key iteration yields is always the oldest.
 */
export class InMemoryCache implements ICacheClient {
  private readonly entries = new Map<string, Entry>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: InMemoryCacheOptions) {
    this.maxEntries = options.maxEntries;
    this.now = options.now ?? Date.now;
  }

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.peek(key));
  }

  /** Synchronous variant — see the collapsing note in BannerService. */
  peek(key: string): string | null {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return null;
    }

    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }

    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.delete(key);
    this.entries.set(key, {
      value,
      expiresAt: this.now() + ttlSeconds * 1000,
    });
    this.evictIfNeeded();
    return Promise.resolve();
  }

  del(key: string): Promise<void> {
    this.entries.delete(key);
    return Promise.resolve();
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) {
        return;
      }
      this.entries.delete(oldest.value);
    }
  }
}
