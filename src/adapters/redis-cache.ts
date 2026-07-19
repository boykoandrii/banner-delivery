import type { Redis } from 'ioredis';
import type { ICacheClient, IPubSub } from '../ports/cache-client';

/** Thin wrapper; failure policy lives in ResilientCache, not here. */
export class RedisCache implements ICacheClient, IPubSub {
  constructor(
    private readonly client: Redis,
    private readonly subscriber?: Redis,
  ) {}

  async get(key: string): Promise<string | null> {
    return await this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    // Ceil so a sub-second TTL never becomes SETEX 0.
    await this.client.set(key, value, 'EX', Math.max(1, Math.ceil(ttlSeconds)));
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async publish(channel: string, message: string): Promise<void> {
    await this.client.publish(channel, message);
  }

  async subscribe(
    channel: string,
    handler: (message: string) => void,
  ): Promise<void> {
    if (this.subscriber === undefined) {
      throw new Error(
        'RedisCache was constructed without a subscriber connection',
      );
    }

    await this.subscriber.subscribe(channel);
    this.subscriber.on('message', (received: string, message: string) => {
      if (received === channel) {
        handler(message);
      }
    });
  }
}
