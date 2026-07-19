import type { CircuitState } from '../domain/circuit-state';

export type CacheLayer = 'l1' | 'l2';

export interface IMetrics {
  recordCacheHit(layer: CacheLayer): void;
  recordCacheMiss(layer: CacheLayer): void;
  /** A request that attached to an already in-flight database load. */
  recordCollapsedRequest(): void;
  recordDbQuery(): void;
  recordCacheError(operation: 'get' | 'set' | 'del' | 'publish'): void;
  recordCircuitState(name: string, state: CircuitState): void;
}
