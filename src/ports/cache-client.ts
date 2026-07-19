export interface ICacheClient {
  get(key: string): Promise<string | null>;
  /** TTL is required, not optional — an entry with no expiry is a bug. */
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
}

export interface ILocalCache extends ICacheClient {
  /** Synchronous: keeps the L1-check-then-register sequence atomic. */
  peek(key: string): string | null;
  clear(): void;
}

export interface IPubSub {
  publish(channel: string, message: string): Promise<void>;
  subscribe(channel: string, handler: (message: string) => void): Promise<void>;
}
