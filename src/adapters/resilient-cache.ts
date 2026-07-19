import type { ICacheClient } from '../ports/cache-client';
import type { ILogger } from '../ports/logger';
import type { IMetrics } from '../ports/metrics';
import { CircuitBreaker, CircuitOpenError } from '../services/circuit-breaker';

export interface ResilientCacheOptions {
  readonly name: string;
  readonly failureThreshold: number;
  readonly resetTimeoutMs: number;
  readonly now?: () => number;
}

/**
 * Fail-open decorator: the cache is an optimisation, never a dependency, so
 * every error becomes a miss. Correct for this workload (worst case we hit
 * Postgres) but wrong for a cache used as a lock or a rate limiter, where
 * failing closed is the safe direction.
 */
export class ResilientCache implements ICacheClient {
  private readonly breaker: CircuitBreaker;

  constructor(
    private readonly inner: ICacheClient,
    private readonly logger: ILogger,
    private readonly metrics: IMetrics,
    private readonly options: ResilientCacheOptions,
  ) {
    this.breaker = new CircuitBreaker({
      name: options.name,
      failureThreshold: options.failureThreshold,
      resetTimeoutMs: options.resetTimeoutMs,
      ...(options.now !== undefined ? { now: options.now } : {}),
      onStateChange: (state) => {
        this.metrics.recordCircuitState(options.name, state);
        this.logger.warn(
          { circuit: options.name, state },
          'circuit breaker state changed',
        );
      },
    });

    // Publish CLOSED eagerly: a gauge that only appears on the first
    // transition shows "no data" for a healthy service, which looks exactly
    // like a pod that is not being scraped.
    this.metrics.recordCircuitState(options.name, this.breaker.getState());
  }

  async get(key: string): Promise<string | null> {
    return await this.guard('get', () => this.inner.get(key), null);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.guard(
      'set',
      async () => {
        await this.inner.set(key, value, ttlSeconds);
        return undefined;
      },
      undefined,
    );
  }

  async del(key: string): Promise<void> {
    await this.guard(
      'del',
      async () => {
        await this.inner.del(key);
        return undefined;
      },
      undefined,
    );
  }

  getCircuitState(): ReturnType<CircuitBreaker['getState']> {
    return this.breaker.getState();
  }

  private async guard<T>(
    operation: 'get' | 'set' | 'del',
    action: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    try {
      return await this.breaker.execute(action);
    } catch (error) {
      this.metrics.recordCacheError(operation);

      // An open circuit is expected back-pressure; logging it per request
      // would bury the actual outage in its own noise.
      if (error instanceof CircuitOpenError) {
        this.logger.debug(
          { cache: this.options.name, operation },
          'cache skipped: circuit open',
        );
      } else {
        this.logger.error(
          {
            cache: this.options.name,
            operation,
            err: error instanceof Error ? error.message : String(error),
          },
          'cache operation failed, falling back',
        );
      }

      return fallback;
    }
  }
}
